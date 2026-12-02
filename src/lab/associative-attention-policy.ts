import { Tensor, gradientStep } from "../compute/autodiff.ts";
import {
  ATTENTION_ACTION_TYPES,
  ATTENTION_CAND_FEAT_DIM,
  ATTENTION_OBS_DIM,
  type AttentionStepAction,
  type LearnedAttentionPolicyLike,
} from "../engine/operators/associative-attention.ts";

export interface AttentionStepTrainingExample {
  readonly obsVector: readonly number[];
  readonly legalActions: readonly AttentionStepAction[];
  /** Counterfactual net task utility delta relative to immediate stop: U(action) - U(stop). */
  readonly counterfactualAdvantage: Readonly<Record<AttentionStepAction, number>>;
}

export interface AttentionCandidateTrainingExample {
  readonly features: readonly number[];
  readonly utilityLabel: number;
}

export interface LearnedAttentionControllerState {
  readonly version: 1;
  readonly hiddenDim: number;
  readonly policyW1: number[];
  readonly policyB1: number[];
  readonly policyW2: number[];
  readonly policyB2: number[];
  readonly candW1: number[];
  readonly candB1: number[];
  readonly candW2: number[];
  readonly candB2: number;
}

function deterministicInit(length: number, scale: number, seed: { value: number }): number[] {
  const out = new Array<number>(length);
  for (let i = 0; i < length; i += 1) {
    seed.value = (seed.value * 1664525 + 1013904223) >>> 0;
    out[i] = ((seed.value / 0xffffffff) * 2 - 1) * scale;
  }
  return out;
}

function tanhApprox(x: Tensor): Tensor {
  const pos = x.multiplyScalar(2).sigmoid();
  return pos.multiplyScalar(2).subtract(Tensor.scalar(1));
}

function clampFinite(v: number, limit: number): number {
  return Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0;
}

function scoreCandForward(
  feats: readonly number[],
  w1: Tensor,
  b1: Tensor,
  w2: Tensor,
  b2: Tensor,
): Tensor {
  const x = Tensor.vector(feats);
  const h = tanhApprox(w1.matmul(x).add(b1));
  return w2.matmul(h).add(b2).sigmoid();
}

function scorePolicyForward(
  obs: readonly number[],
  w1: Tensor,
  b1: Tensor,
  w2: Tensor,
  b2: Tensor,
): Tensor {
  const x = Tensor.vector(obs);
  const h = tanhApprox(w1.matmul(x).add(b1));
  return w2.matmul(h).add(b2);
}

function initControllerTensors(
  h: number,
  seedVal: number,
  saved?: LearnedAttentionControllerState,
) {
  const seed = { value: seedVal };
  const actions = ATTENTION_ACTION_TYPES.length;
  const pick = (v: number[] | undefined, len: number, scale: number) =>
    v ?? deterministicInit(len, scale, seed);
  return {
    policyW1: Tensor.matrix(
      pick(saved?.policyW1, h * ATTENTION_OBS_DIM, 0.25),
      h,
      ATTENTION_OBS_DIM,
      true,
    ),
    policyB1: Tensor.vector(pick(saved?.policyB1, h, 0.05), true),
    policyW2: Tensor.matrix(pick(saved?.policyW2, actions * h, 0.2), actions, h, true),
    policyB2: Tensor.vector(saved?.policyB2 ?? new Array(actions).fill(0), true),
    candW1: Tensor.matrix(
      pick(saved?.candW1, h * ATTENTION_CAND_FEAT_DIM, 0.25),
      h,
      ATTENTION_CAND_FEAT_DIM,
      true,
    ),
    candB1: Tensor.vector(pick(saved?.candB1, h, 0.05), true),
    candW2: Tensor.matrix(pick(saved?.candW2, h, 0.25), 1, h, true),
    candB2: Tensor.scalar(saved?.candB2 ?? 0, true),
  };
}

/** Counterfactual value-trained MLP controller for associative candidate selection and stopping. */
export class LearnedAttentionController implements LearnedAttentionPolicyLike {
  readonly id: string;
  readonly #hiddenDim: number;
  #policyW1: Tensor;
  #policyB1: Tensor;
  #policyW2: Tensor;
  #policyB2: Tensor;
  #candW1: Tensor;
  #candB1: Tensor;
  #candW2: Tensor;
  #candB2: Tensor;

  constructor(
    options: { readonly id?: string; readonly hiddenDim?: number; readonly seed?: number } = {},
    saved?: LearnedAttentionControllerState,
  ) {
    this.id = options.id ?? "learned_attention_controller_v1";
    this.#hiddenDim = saved?.hiddenDim ?? options.hiddenDim ?? 12;
    const t = initControllerTensors(this.#hiddenDim, options.seed ?? 20261128, saved);
    this.#policyW1 = t.policyW1;
    this.#policyB1 = t.policyB1;
    this.#policyW2 = t.policyW2;
    this.#policyB2 = t.policyB2;
    this.#candW1 = t.candW1;
    this.#candB1 = t.candB1;
    this.#candW2 = t.candW2;
    this.#candB2 = t.candB2;
  }

  scoreCandidate(features: readonly number[]): number {
    const out = scoreCandForward(features, this.#candW1, this.#candB1, this.#candW2, this.#candB2);
    return clampFinite(out.scalarValue, 1);
  }

  predictStepValues(obsVector: readonly number[]): Record<AttentionStepAction, number> {
    const raw = scorePolicyForward(
      obsVector,
      this.#policyW1,
      this.#policyB1,
      this.#policyW2,
      this.#policyB2,
    ).data;
    return {
      stop: 0,
      disclose_local: clampFinite(raw[1] ?? 0, 5),
      propagate_topology: clampFinite(raw[2] ?? 0, 5),
      expand_post_read: clampFinite(raw[3] ?? 0, 5),
    };
  }

  /** Train candidate utility scorer against counterfactual task utility labels in [0, 1]. */
  trainCandidates(
    examples: readonly AttentionCandidateTrainingExample[],
    options: { readonly epochs?: number; readonly learningRate?: number } = {},
  ): number[] {
    const epochs = Math.max(1, options.epochs ?? 16);
    const lr = options.learningRate ?? 0.04;
    const candParams = [this.#candW1, this.#candB1, this.#candW2, this.#candB2];
    const posCount = examples.filter((e) => e.utilityLabel >= 0.5).length;
    const negCount = Math.max(1, examples.length - posCount);
    const posScale = posCount > 0 ? Math.min(5, negCount / posCount) : 1;
    const losses: number[] = [];
    for (let ep = 0; ep < epochs; ep += 1) {
      let total = 0;
      for (const ex of examples) {
        for (const p of candParams) p.zeroGrad();
        const pred = scoreCandForward(
          ex.features,
          this.#candW1,
          this.#candB1,
          this.#candW2,
          this.#candB2,
        );
        const target = Math.max(1e-4, Math.min(1 - 1e-4, ex.utilityLabel));
        const eps = 1e-4;
        const clamped = pred.multiplyScalar(1 - 2 * eps).add(Tensor.scalar(eps));
        const bce = clamped
          .log()
          .multiplyScalar(-target)
          .add(
            Tensor.scalar(1)
              .subtract(clamped)
              .log()
              .multiplyScalar(-(1 - target)),
          );
        const weight = ex.utilityLabel >= 0.5 ? posScale : 1;
        const loss = bce.multiplyScalar(weight);
        const val = loss.scalarValue;
        loss.backward();
        gradientStep(candParams, lr);
        total += val;
      }
      losses.push(examples.length > 0 ? total / examples.length : 0);
    }
    return losses;
  }

  private stepExampleLoss(
    ex: AttentionStepTrainingExample,
    polParams: Tensor[],
    lr: number,
    posScale: number,
  ): number {
    for (const p of polParams) p.zeroGrad();
    const pred = scorePolicyForward(
      ex.obsVector,
      this.#policyW1,
      this.#policyB1,
      this.#policyW2,
      this.#policyB2,
    );
    const terms: Tensor[] = [];
    let hasPositive = false;
    for (let idx = 1; idx < ATTENTION_ACTION_TYPES.length; idx += 1) {
      const action = ATTENTION_ACTION_TYPES[idx]!;
      if (!ex.legalActions.includes(action)) continue;
      const targetAdv = ex.counterfactualAdvantage[action] ?? 0;
      if (targetAdv > 0) hasPositive = true;
      const diff = pred.at(idx).subtract(Tensor.scalar(targetAdv));
      terms.push(diff.multiply(diff));
    }
    if (terms.length === 0) return 0;
    const l2 = this.#policyW1
      .dot(this.#policyW1)
      .add(this.#policyW2.dot(this.#policyW2))
      .multiplyScalar(1e-3);
    const scale = hasPositive ? posScale : 1;
    const mse =
      terms.length === 1 ? terms[0]! : Tensor.sumN(terms).multiplyScalar(1 / terms.length);
    const loss = mse.multiplyScalar(scale).add(l2);
    const val = loss.scalarValue;
    loss.backward();
    gradientStep(polParams, lr);
    return val;
  }

  /** Train stopping & expansion gate via counterfactual net utility advantage U(a) - U(stop). */
  trainStepPolicy(
    examples: readonly AttentionStepTrainingExample[],
    options: { readonly epochs?: number; readonly learningRate?: number } = {},
  ): number[] {
    const epochs = Math.max(1, options.epochs ?? 18);
    const lr = options.learningRate ?? 0.035;
    const polParams = [this.#policyW1, this.#policyB1, this.#policyW2, this.#policyB2];
    const posRows = examples.filter((ex) =>
      ex.legalActions.some((a) => a !== "stop" && (ex.counterfactualAdvantage[a] ?? 0) > 0),
    ).length;
    const negRows = Math.max(1, examples.length - posRows);
    const posScale = posRows > 0 ? Math.min(4, negRows / posRows) : 1;
    const losses: number[] = [];
    for (let ep = 0; ep < epochs; ep += 1) {
      let total = 0;
      for (const ex of examples) total += this.stepExampleLoss(ex, polParams, lr, posScale);
      losses.push(examples.length > 0 ? total / examples.length : 0);
    }
    return losses;
  }

  exportState(): LearnedAttentionControllerState {
    return {
      version: 1,
      hiddenDim: this.#hiddenDim,
      policyW1: [...this.#policyW1.data],
      policyB1: [...this.#policyB1.data],
      policyW2: [...this.#policyW2.data],
      policyB2: [...this.#policyB2.data],
      candW1: [...this.#candW1.data],
      candB1: [...this.#candB1.data],
      candW2: [...this.#candW2.data],
      candB2: this.#candB2.scalarValue,
    };
  }
}
