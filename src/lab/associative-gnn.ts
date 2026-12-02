import { Tensor, gradientStep } from "../compute/autodiff.ts";
import {
  ASSOCIATIVE_EDGE_FEAT_DIM,
  ASSOCIATIVE_HASH_DIM,
  ASSOCIATIVE_NODE_FEAT_DIM,
  type AssociativePlasticityOverlay,
  type AssociativeScorerLike,
  type AssociativeScorerResult,
  type AssociativeSessionState,
  type AssociativeSubgraph,
} from "../engine/operators/associative-activation.ts";

export const ASSOCIATIVE_NODE_INPUT_DIM = ASSOCIATIVE_NODE_FEAT_DIM + ASSOCIATIVE_HASH_DIM;

export interface AssociativeGnnLayerState {
  readonly msgW: number[];
  readonly selfW: number[];
  readonly attnSrc: number[];
  readonly attnDst: number[];
  readonly attnQuery: number[];
  readonly edgeAttnW: number[];
  readonly edgeGateW: number[];
  readonly regInhibitW: number[];
  readonly updateMixLogit: number;
}

export interface AssociativeGnnState {
  readonly version: 1;
  readonly hiddenDim: number;
  readonly numLayers: number;
  readonly useEdgeFeatures: boolean;
  readonly useRegulatoryGate: boolean;
  readonly useQueryConditionedAttention: boolean;
  readonly trainingSteps: number;
  readonly nodeEncoderW: number[];
  readonly nodeEncoderB: number[];
  readonly queryEncoderW: number[];
  readonly queryEncoderB: number[];
  readonly layers: readonly AssociativeGnnLayerState[];
  readonly readoutW: number[];
  readonly condFlowWeight: number;
  readonly seedSkipWeight: number;
  readonly inhibitScale: number;
  readonly readoutBias: number;
}

export interface AssociativeGraphNetworkOptions {
  readonly id?: string;
  readonly hiddenDim?: number;
  readonly numLayers?: 1 | 2 | 3;
  readonly seed?: number;
  readonly useEdgeFeatures?: boolean;
  readonly useRegulatoryGate?: boolean;
  readonly useQueryConditionedAttention?: boolean;
}

export interface AssociativeTrainingSample {
  readonly subgraph: AssociativeSubgraph;
  readonly utilityByMemoryId: ReadonlyMap<string, number>;
  readonly plasticity?: AssociativePlasticityOverlay;
  readonly sessionState?: AssociativeSessionState;
}

export interface AssociativeTrainOptions {
  readonly learningRate?: number;
  readonly rankWeight?: number;
  readonly marginTau?: number;
  readonly l2Decay?: number;
  /** Train on explicit candidate targets in [0, 1], leaving omitted nodes unsupervised. */
  readonly valueTargets?: boolean;
}

interface LayerParams {
  readonly msgW: Tensor;
  readonly selfW: Tensor;
  readonly attnSrc: Tensor;
  readonly attnDst: Tensor;
  readonly attnQuery: Tensor;
  readonly edgeAttnW: Tensor;
  readonly edgeGateW: Tensor;
  readonly regInhibitW: Tensor;
  readonly updateMixLogit: Tensor;
}

interface PreparedEdgeMatrices {
  readonly sourceIncidence: Tensor;
  readonly targetIncidence: Tensor;
  readonly targetTranspose: Tensor;
  readonly edgeFeats: Tensor;
  readonly condMask: Tensor;
  readonly regMask: Tensor;
  readonly plasticBias: Tensor;
  readonly onesRowE: Tensor;
}

function deterministicInit(length: number, scale: number, seedObj: { value: number }): number[] {
  const out = new Array<number>(length);
  for (let i = 0; i < length; i += 1) {
    seedObj.value = (seedObj.value * 1664525 + 1013904223) >>> 0;
    out[i] = ((seedObj.value / 0xffffffff) * 2 - 1) * scale;
  }
  return out;
}

function silu(x: Tensor): Tensor {
  return x.multiply(x.sigmoid());
}

function clampFinite(value: number, limit: number): number {
  return Number.isFinite(value) ? Math.max(-limit, Math.min(limit, value)) : 0;
}

function paramMatrix(
  saved: readonly number[] | undefined,
  rows: number,
  cols: number,
  scale: number,
  seed: { value: number },
): Tensor {
  return Tensor.matrix(saved ?? deterministicInit(rows * cols, scale, seed), rows, cols, true);
}

function createLayerParams(
  h: number,
  seed: { value: number },
  ls?: AssociativeGnnLayerState,
): LayerParams {
  return {
    msgW: paramMatrix(ls?.msgW, h, h, 0.22, seed),
    selfW: paramMatrix(ls?.selfW, h, h, 0.22, seed),
    attnSrc: paramMatrix(ls?.attnSrc, 1, h, 0.25, seed),
    attnDst: paramMatrix(ls?.attnDst, 1, h, 0.25, seed),
    attnQuery: paramMatrix(ls?.attnQuery, 1, h, 0.25, seed),
    edgeAttnW: paramMatrix(ls?.edgeAttnW, 1, ASSOCIATIVE_EDGE_FEAT_DIM, 0.25, seed),
    edgeGateW: paramMatrix(ls?.edgeGateW, 1, ASSOCIATIVE_EDGE_FEAT_DIM, 0.25, seed),
    regInhibitW: paramMatrix(ls?.regInhibitW, 1, ASSOCIATIVE_EDGE_FEAT_DIM, 0.25, seed),
    updateMixLogit: Tensor.scalar(ls?.updateMixLogit ?? 0.2, true),
  };
}

interface InitializedModelState {
  readonly id: string;
  readonly hiddenDim: number;
  readonly numLayers: 1 | 2 | 3;
  readonly useEdgeFeatures: boolean;
  readonly useRegulatoryGate: boolean;
  readonly useQueryConditionedAttention: boolean;
  readonly trainingSteps: number;
  readonly nodeEncoderW: Tensor;
  readonly nodeEncoderB: Tensor;
  readonly queryEncoderW: Tensor;
  readonly queryEncoderB: Tensor;
  readonly layers: LayerParams[];
  readonly readoutW: Tensor;
  readonly condFlowWeight: Tensor;
  readonly seedSkipWeight: Tensor;
  readonly inhibitScale: Tensor;
  readonly readoutBias: Tensor;
}

function pickFlag(
  primary: boolean | undefined,
  fallback: boolean | undefined,
  def: boolean,
): boolean {
  if (primary !== undefined) return primary;
  return fallback !== undefined ? fallback : def;
}

function resolveModelConfig(options: AssociativeGraphNetworkOptions, state?: AssociativeGnnState) {
  const s = state;
  return {
    id: options.id ?? "associative-gat-v1",
    hiddenDim: s ? s.hiddenDim : (options.hiddenDim ?? 16),
    numLayers: resolveLayerCount(s ? s.numLayers : (options.numLayers ?? 2)),
    useEdgeFeatures: pickFlag(s?.useEdgeFeatures, options.useEdgeFeatures, true),
    useRegulatoryGate: pickFlag(s?.useRegulatoryGate, options.useRegulatoryGate, true),
    useQueryConditionedAttention: pickFlag(
      s?.useQueryConditionedAttention,
      options.useQueryConditionedAttention,
      true,
    ),
    trainingSteps: s ? s.trainingSteps : 0,
  };
}

function initReadoutParams(h: number, seed: { value: number }, s?: AssociativeGnnState) {
  return {
    readoutW: paramMatrix(s?.readoutW, 1, h, 0.25, seed),
    condFlowWeight: Tensor.scalar(s ? s.condFlowWeight : 0.85, true),
    seedSkipWeight: Tensor.scalar(s ? s.seedSkipWeight : 1.4, true),
    inhibitScale: Tensor.scalar(s ? s.inhibitScale : 1.2, true),
    readoutBias: Tensor.scalar(s ? s.readoutBias : -0.8, true),
  };
}

function initEncoderParams(h: number, seed: { value: number }, s?: AssociativeGnnState) {
  return {
    nodeEncoderW: paramMatrix(s?.nodeEncoderW, h, ASSOCIATIVE_NODE_INPUT_DIM, 0.2, seed),
    nodeEncoderB: Tensor.vector(s ? s.nodeEncoderB : new Array<number>(h).fill(0), true),
    queryEncoderW: paramMatrix(s?.queryEncoderW, h, ASSOCIATIVE_HASH_DIM, 0.25, seed),
    queryEncoderB: Tensor.vector(s ? s.queryEncoderB : new Array<number>(h).fill(0), true),
  };
}

function buildInitialModelState(
  options: AssociativeGraphNetworkOptions,
  state?: AssociativeGnnState,
): InitializedModelState {
  const cfg = resolveModelConfig(options, state);
  const seed = { value: options.seed ?? 20261127 };
  const savedLayers = state?.layers ?? [];
  return {
    ...cfg,
    ...initEncoderParams(cfg.hiddenDim, seed, state),
    layers: Array.from({ length: cfg.numLayers }, (_, l) =>
      createLayerParams(cfg.hiddenDim, seed, savedLayers[l]),
    ),
    ...initReadoutParams(cfg.hiddenDim, seed, state),
  };
}

function buildNodeMatrices(subgraph: AssociativeSubgraph): {
  nodeInputs: Tensor;
  seedRow: Tensor;
  onesRowN: Tensor;
} {
  const n = subgraph.nodes.length;
  const featData = new Float32Array(ASSOCIATIVE_NODE_INPUT_DIM * n);
  const seedData = new Float32Array(n);
  const onesData = new Float32Array(n).fill(1);
  for (let col = 0; col < n; col += 1) {
    const item = subgraph.nodes[col]!;
    seedData[col] = item.seedScore;
    for (let r = 0; r < ASSOCIATIVE_NODE_FEAT_DIM; r += 1)
      featData[r * n + col] = item.nodeFeatures[r]!;
    for (let d = 0; d < ASSOCIATIVE_HASH_DIM; d += 1) {
      featData[(ASSOCIATIVE_NODE_FEAT_DIM + d) * n + col] = item.hashVector[d]!;
    }
  }
  return {
    nodeInputs: Tensor.fromBuffer(featData, ASSOCIATIVE_NODE_INPUT_DIM, n),
    seedRow: Tensor.fromBuffer(seedData, 1, n),
    onesRowN: Tensor.fromBuffer(onesData, 1, n),
  };
}

function buildEdgeMatrices(
  subgraph: AssociativeSubgraph,
  plasticity?: AssociativePlasticityOverlay,
): PreparedEdgeMatrices | null {
  const eCount = subgraph.edges.length;
  const n = subgraph.nodes.length;
  if (eCount === 0 || n === 0) return null;

  const srcData = new Float32Array(n * eCount);
  const tgtData = new Float32Array(n * eCount);
  const tgtTData = new Float32Array(eCount * n);
  const featData = new Float32Array(ASSOCIATIVE_EDGE_FEAT_DIM * eCount);
  const condMask = new Float32Array(eCount);
  const regMask = new Float32Array(eCount);
  const plasticBias = new Float32Array(eCount);

  for (let e = 0; e < eCount; e += 1) {
    const edge = subgraph.edges[e]!;
    const sIdx = subgraph.nodeIndexById.get(edge.sourceMemoryId);
    const tIdx = subgraph.nodeIndexById.get(edge.targetMemoryId);
    if (sIdx !== undefined && tIdx !== undefined) {
      srcData[sIdx * eCount + e] = 1;
      tgtData[tIdx * eCount + e] = 1;
      tgtTData[e * n + tIdx] = 1;
    }
    for (let f = 0; f < ASSOCIATIVE_EDGE_FEAT_DIM; f += 1)
      featData[f * eCount + e] = edge.edgeFeatures[f]!;
    condMask[e] = edge.channel === "conductive" ? 1 : 0;
    regMask[e] = edge.channel === "regulatory" ? 1 : 0;
    const pEntry = plasticity?.edges.get(`${edge.sourceMemoryId}->${edge.targetMemoryId}`);
    if (pEntry) {
      plasticBias[e] = clampFinite(pEntry.deltaWeight, 0.8);
      featData[7 * eCount + e] = 1;
    }
  }
  return {
    sourceIncidence: Tensor.fromBuffer(srcData, n, eCount),
    targetIncidence: Tensor.fromBuffer(tgtData, n, eCount),
    targetTranspose: Tensor.fromBuffer(tgtTData, eCount, n),
    edgeFeats: Tensor.fromBuffer(featData, ASSOCIATIVE_EDGE_FEAT_DIM, eCount),
    condMask: Tensor.fromBuffer(condMask, 1, eCount),
    regMask: Tensor.fromBuffer(regMask, 1, eCount),
    plasticBias: Tensor.fromBuffer(plasticBias, 1, eCount),
    onesRowE: Tensor.fromBuffer(new Float32Array(eCount).fill(1), 1, eCount),
  };
}

function collectSampleIndices(
  subgraph: AssociativeSubgraph,
  utilityByMemoryId: ReadonlyMap<string, number>,
): { posIndices: number[]; negIndices: number[] } {
  const posIndices: number[] = [];
  const negIndices: number[] = [];
  for (let i = 0; i < subgraph.nodes.length; i += 1) {
    const u = utilityByMemoryId.get(subgraph.nodes[i]!.memory.id) ?? 0;
    if (u >= 0.5) posIndices.push(i);
    else negIndices.push(i);
  }
  return { posIndices, negIndices };
}

function buildWeightedBceLoss(
  probs: Tensor,
  targets: Float32Array,
  weights: Float32Array,
  eps: Tensor,
): Tensor {
  const n = targets.length;
  const ones = Tensor.fromBuffer(new Float32Array(n).fill(1), 1, n);
  const yVec = Tensor.fromBuffer(targets, 1, n);
  const wVec = Tensor.fromBuffer(weights, 1, n);
  return yVec
    .multiply(probs.add(eps).log())
    .add(ones.subtract(yVec).multiply(ones.subtract(probs).add(eps).log()))
    .negate()
    .multiply(wVec)
    .mean();
}

function supervisedTargets(sample: AssociativeTrainingSample, useValues: boolean) {
  const { subgraph, utilityByMemoryId } = sample;
  const targets = new Float32Array(subgraph.nodes.length);
  const weights = new Float32Array(targets.length);
  const posIndices: number[] = [];
  const negIndices: number[] = [];
  if (useValues) {
    for (const [index, { memory }] of subgraph.nodes.entries()) {
      const target = utilityByMemoryId.get(memory.id);
      if (target === undefined) continue;
      if (!Number.isFinite(target) || target < 0 || target > 1) {
        throw new Error(`Invalid associative candidate target for ${memory.id}: ${target}`);
      }
      targets[index] = target;
      (target > 0.5 ? posIndices : negIndices).push(index);
    }
    const labeled = posIndices.length + negIndices.length;
    if (labeled === 0) return null;
    for (const index of [...posIndices, ...negIndices]) weights[index] = targets.length / labeled;
  } else {
    const binary = collectSampleIndices(subgraph, utilityByMemoryId);
    if (binary.posIndices.length === 0 || binary.negIndices.length === 0) return null;
    posIndices.push(...binary.posIndices);
    negIndices.push(...binary.negIndices);
    const posWeight = Math.min(4, Math.max(1, negIndices.length / posIndices.length));
    for (const index of posIndices) {
      targets[index] = 1;
      weights[index] = posWeight;
    }
    for (const index of negIndices) weights[index] = 1;
  }
  return { targets, weights, posIndices, negIndices };
}

function buildHardNegativeRankLoss(
  logits: Tensor,
  predSnapshot: Float32Array,
  posIndices: readonly number[],
  negIndices: readonly number[],
  marginTau: number,
  eps: Tensor,
): Tensor | null {
  const hardNegs = [...negIndices]
    .sort((a, b) => (predSnapshot[b] ?? 0) - (predSnapshot[a] ?? 0))
    .slice(0, Math.min(4, negIndices.length));
  const pairLosses: Tensor[] = [];
  const invTau = Tensor.scalar(1 / marginTau);
  for (const pIdx of posIndices.slice(0, 4)) {
    const pLogit = logits.at(pIdx);
    for (const nIdx of hardNegs) {
      pairLosses.push(
        pLogit.subtract(logits.at(nIdx)).multiply(invTau).sigmoid().add(eps).log().negate(),
      );
    }
  }
  if (pairLosses.length === 0) return null;
  return pairLosses.length === 1
    ? pairLosses[0]!
    : Tensor.sumN(pairLosses).multiply(Tensor.scalar(1 / pairLosses.length));
}

function resolveLayerCount(raw: number): 1 | 2 | 3 {
  return (raw <= 1 ? 1 : raw >= 3 ? 3 : 2) as 1 | 2 | 3;
}

/**
 * Query-conditioned, edge-aware Graph Attention Network over NMG associative subgraphs.
 * Built strictly from Tensor ops supported by autodiff's flat-tape compiler.
 */
export class AssociativeGraphNetwork implements AssociativeScorerLike {
  readonly id: string;
  readonly hiddenDim: number;
  readonly numLayers: 1 | 2 | 3;
  readonly useEdgeFeatures: boolean;
  readonly useRegulatoryGate: boolean;
  readonly useQueryConditionedAttention: boolean;

  #trainingSteps: number;
  readonly #nodeEncoderW: Tensor;
  readonly #nodeEncoderB: Tensor;
  readonly #queryEncoderW: Tensor;
  readonly #queryEncoderB: Tensor;
  readonly #layers: LayerParams[];
  readonly #readoutW: Tensor;
  readonly #condFlowWeight: Tensor;
  readonly #seedSkipWeight: Tensor;
  readonly #inhibitScale: Tensor;
  readonly #readoutBias: Tensor;

  constructor(options: AssociativeGraphNetworkOptions = {}, state?: AssociativeGnnState) {
    const init = buildInitialModelState(options, state);
    this.id = init.id;
    this.hiddenDim = init.hiddenDim;
    this.numLayers = init.numLayers;
    this.useEdgeFeatures = init.useEdgeFeatures;
    this.useRegulatoryGate = init.useRegulatoryGate;
    this.useQueryConditionedAttention = init.useQueryConditionedAttention;
    this.#trainingSteps = init.trainingSteps;
    this.#nodeEncoderW = init.nodeEncoderW;
    this.#nodeEncoderB = init.nodeEncoderB;
    this.#queryEncoderW = init.queryEncoderW;
    this.#queryEncoderB = init.queryEncoderB;
    this.#layers = init.layers;
    this.#readoutW = init.readoutW;
    this.#condFlowWeight = init.condFlowWeight;
    this.#seedSkipWeight = init.seedSkipWeight;
    this.#inhibitScale = init.inhibitScale;
    this.#readoutBias = init.readoutBias;
  }

  get trainingSteps(): number {
    return this.#trainingSteps;
  }

  parameters(): Tensor[] {
    const out: Tensor[] = [
      this.#nodeEncoderW,
      this.#nodeEncoderB,
      this.#queryEncoderW,
      this.#queryEncoderB,
    ];
    for (const l of this.#layers) {
      out.push(
        l.msgW,
        l.selfW,
        l.attnSrc,
        l.attnDst,
        l.attnQuery,
        l.edgeAttnW,
        l.edgeGateW,
        l.regInhibitW,
        l.updateMixLogit,
      );
    }
    return [
      ...out,
      this.#readoutW,
      this.#condFlowWeight,
      this.#seedSkipWeight,
      this.#inhibitScale,
      this.#readoutBias,
    ];
  }

  #computeLayerAttention(
    layer: LayerParams,
    h: Tensor,
    qEmb: Tensor,
    edgeMats: PreparedEdgeMatrices,
  ): Tensor {
    const logitTerms: Tensor[] = [
      layer.attnSrc.matmul(h).matmul(edgeMats.sourceIncidence),
      layer.attnDst.matmul(h).matmul(edgeMats.targetIncidence),
      edgeMats.plasticBias,
    ];
    if (this.useQueryConditionedAttention) {
      logitTerms.push(qEmb.transpose().matmul(h).matmul(edgeMats.sourceIncidence));
      logitTerms.push(
        layer.attnQuery.matmul(qEmb).multiply(Tensor.scalar(0.25)).matmul(edgeMats.onesRowE),
      );
    }
    if (this.useEdgeFeatures) logitTerms.push(layer.edgeAttnW.matmul(edgeMats.edgeFeats));
    const boundedExp = Tensor.sumN(logitTerms)
      .sigmoid()
      .multiply(Tensor.scalar(5))
      .exp()
      .multiply(edgeMats.condMask);
    const targetDenom = boundedExp.matmul(edgeMats.targetTranspose).add(Tensor.scalar(1e-4));
    return boundedExp.divide(targetDenom.matmul(edgeMats.targetIncidence));
  }

  #stepLayer(
    layer: LayerParams,
    h: Tensor,
    qEmb: Tensor,
    seedRow: Tensor,
    onesRowH: Tensor,
    edgeMats: PreparedEdgeMatrices,
    condFlowAccum: Tensor,
    regAccum: Tensor,
  ): { nextH: Tensor; condFlowAccum: Tensor; regAccum: Tensor; normAttn: Tensor } {
    const normAttn = this.#computeLayerAttention(layer, h, qEmb, edgeMats);
    const srcAct = seedRow.add(condFlowAccum.sigmoid()).matmul(edgeMats.sourceIncidence);
    const edgeGate = (
      this.useEdgeFeatures
        ? Tensor.sumN([srcAct, layer.edgeGateW.matmul(edgeMats.edgeFeats)])
        : srcAct
    ).sigmoid();
    const gatedWeight = normAttn.multiply(edgeGate).multiply(edgeMats.condMask);
    const nextCondFlow = condFlowAccum.add(
      edgeGate.multiply(edgeMats.condMask).multiply(srcAct).matmul(edgeMats.targetTranspose),
    );
    const aggMsg = layer.msgW
      .matmul(h)
      .matmul(edgeMats.sourceIncidence)
      .multiply(onesRowH.matmul(gatedWeight))
      .matmul(edgeMats.targetTranspose);

    let nextRegAccum = regAccum;
    if (this.useRegulatoryGate) {
      const rawReg = this.useEdgeFeatures
        ? layer.regInhibitW.matmul(edgeMats.edgeFeats)
        : Tensor.scalar(0.5).multiply(edgeMats.regMask);
      nextRegAccum = regAccum.add(
        rawReg
          .sigmoid()
          .multiply(edgeMats.regMask)
          .multiply(srcAct)
          .matmul(edgeMats.targetTranspose),
      );
    }
    const eta = layer.updateMixLogit.sigmoid();
    const hCand = silu(aggMsg.add(layer.selfW.matmul(h)));
    const nextH = h.multiply(Tensor.scalar(1).subtract(eta)).add(hCand.multiply(eta));
    return { nextH, condFlowAccum: nextCondFlow, regAccum: nextRegAccum, normAttn };
  }

  #buildForwardDag(
    subgraph: AssociativeSubgraph,
    plasticity?: AssociativePlasticityOverlay,
  ): { logits: Tensor; probs: Tensor; lastEdgeAttn: Tensor | null } {
    const n = subgraph.nodes.length;
    const { nodeInputs, seedRow, onesRowN } = buildNodeMatrices(subgraph);
    const qVec = Tensor.fromBuffer(subgraph.queryHashVector, ASSOCIATIVE_HASH_DIM, 1);
    let h = silu(this.#nodeEncoderW.matmul(nodeInputs).add(this.#nodeEncoderB.matmul(onesRowN)));
    const qEmb = silu(this.#queryEncoderW.matmul(qVec).add(this.#queryEncoderB));
    const edgeMats = buildEdgeMatrices(subgraph, plasticity);
    const onesRowH = Tensor.fromBuffer(new Float32Array(this.hiddenDim).fill(1), this.hiddenDim, 1);

    let condFlowAccum = Tensor.fromBuffer(new Float32Array(n), 1, n);
    let regAccum = Tensor.fromBuffer(new Float32Array(n), 1, n);
    let lastEdgeAttn: Tensor | null = null;
    if (edgeMats) {
      for (const layer of this.#layers) {
        const stepped = this.#stepLayer(
          layer,
          h,
          qEmb,
          seedRow,
          onesRowH,
          edgeMats,
          condFlowAccum,
          regAccum,
        );
        h = stepped.nextH;
        condFlowAccum = stepped.condFlowAccum;
        regAccum = stepped.regAccum;
        lastEdgeAttn = stepped.normAttn;
      }
    }
    const condBoost = condFlowAccum.sigmoid().multiply(this.#condFlowWeight);
    const seedSkip = seedRow.multiply(this.#seedSkipWeight);
    const regPenalty = regAccum.multiply(
      this.#inhibitScale.sigmoid().multiply(Tensor.scalar(this.useRegulatoryGate ? 3 : 0)),
    );
    const logits = this.#readoutW
      .matmul(h)
      .add(condBoost)
      .add(seedSkip)
      .subtract(regPenalty)
      .add(this.#readoutBias.matmul(onesRowN));
    return { logits, probs: logits.sigmoid(), lastEdgeAttn };
  }

  scoreSubgraph(
    subgraph: AssociativeSubgraph,
    plasticity?: AssociativePlasticityOverlay,
  ): AssociativeScorerResult {
    if (subgraph.nodes.length === 0) return { activations: new Float32Array(0), rounds: 0 };
    const { probs, lastEdgeAttn } = this.#buildForwardDag(subgraph, plasticity);
    const activations = Float32Array.from(probs.data);
    let edgeAttentions: Map<string, number> | undefined;
    if (lastEdgeAttn && subgraph.edges.length > 0) {
      const weights = lastEdgeAttn.data;
      edgeAttentions = new Map(subgraph.edges.map((e, idx) => [e.id, weights[idx] ?? 0]));
    }
    return { activations, edgeAttentions, rounds: this.numLayers };
  }

  #buildLossTensor(
    sample: AssociativeTrainingSample,
    options: AssociativeTrainOptions = {},
  ): Tensor | null {
    if (sample.subgraph.nodes.length === 0) {
      throw new Error("AssociativeGnn training sample must have at least one node");
    }
    const supervised = supervisedTargets(sample, options.valueTargets ?? false);
    if (!supervised) return null;
    const { targets, weights, posIndices, negIndices } = supervised;

    const { logits, probs } = this.#buildForwardDag(sample.subgraph, sample.plasticity);
    const eps = Tensor.scalar(1e-6);
    let loss = buildWeightedBceLoss(probs, targets, weights, eps);
    const rankWeight = options.rankWeight ?? 0.6;
    const rankLoss =
      rankWeight > 0
        ? buildHardNegativeRankLoss(
            logits,
            probs.data,
            posIndices,
            negIndices,
            Math.max(0.05, options.marginTau ?? 0.35),
            eps,
          )
        : null;
    if (rankLoss) loss = loss.add(rankLoss.multiply(Tensor.scalar(rankWeight)));

    const l2Decay = options.l2Decay ?? 1e-4;
    if (l2Decay > 0) {
      loss = loss.add(
        Tensor.sumN(
          this.parameters().map((p) => p.multiply(p).sum().multiply(Tensor.scalar(l2Decay))),
        ),
      );
    }
    return loss;
  }

  /** Evaluate loss and populate parameter gradients without applying an optimizer step. */
  computeSampleGradients(
    sample: AssociativeTrainingSample,
    options: AssociativeTrainOptions = {},
  ): number {
    const loss = this.#buildLossTensor(sample, options);
    if (!loss) return 0;
    this.parameters().forEach((p) => p.zeroGrad());
    const lossVal = loss.scalarValue;
    loss.backward();
    return lossVal;
  }

  /** Compute BCE + pairwise ranking loss over verified external task-utility labels and step weights. */
  trainSample(sample: AssociativeTrainingSample, options: AssociativeTrainOptions = {}): number {
    const lossVal = this.computeSampleGradients(sample, options);
    if (lossVal === 0) return 0;
    gradientStep(this.parameters(), options.learningRate ?? 0.03);
    this.#trainingSteps += 1;
    return lossVal;
  }

  trainEpoch(
    samples: readonly AssociativeTrainingSample[],
    options: AssociativeTrainOptions = {},
  ): { readonly meanLoss: number; readonly steps: number } {
    if (samples.length === 0) throw new Error("AssociativeGnn epoch requires non-empty samples");
    let total = 0;
    for (const sample of samples) total += this.trainSample(sample, options);
    return { meanLoss: total / samples.length, steps: samples.length };
  }

  toJSON(): AssociativeGnnState {
    return {
      version: 1,
      hiddenDim: this.hiddenDim,
      numLayers: this.numLayers,
      useEdgeFeatures: this.useEdgeFeatures,
      useRegulatoryGate: this.useRegulatoryGate,
      useQueryConditionedAttention: this.useQueryConditionedAttention,
      trainingSteps: this.#trainingSteps,
      nodeEncoderW: Array.from(this.#nodeEncoderW.data),
      nodeEncoderB: Array.from(this.#nodeEncoderB.data),
      queryEncoderW: Array.from(this.#queryEncoderW.data),
      queryEncoderB: Array.from(this.#queryEncoderB.data),
      layers: this.#layers.map((layer) => ({
        msgW: Array.from(layer.msgW.data),
        selfW: Array.from(layer.selfW.data),
        attnSrc: Array.from(layer.attnSrc.data),
        attnDst: Array.from(layer.attnDst.data),
        attnQuery: Array.from(layer.attnQuery.data),
        edgeAttnW: Array.from(layer.edgeAttnW.data),
        edgeGateW: Array.from(layer.edgeGateW.data),
        regInhibitW: Array.from(layer.regInhibitW.data),
        updateMixLogit: layer.updateMixLogit.scalarValue,
      })),
      readoutW: Array.from(this.#readoutW.data),
      condFlowWeight: this.#condFlowWeight.scalarValue,
      seedSkipWeight: this.#seedSkipWeight.scalarValue,
      inhibitScale: this.#inhibitScale.scalarValue,
      readoutBias: this.#readoutBias.scalarValue,
    };
  }

  static fromJSON(state: AssociativeGnnState, id?: string): AssociativeGraphNetwork {
    return new AssociativeGraphNetwork(
      {
        id,
        hiddenDim: state.hiddenDim,
        numLayers: resolveLayerCount(state.numLayers),
        useEdgeFeatures: state.useEdgeFeatures,
        useRegulatoryGate: state.useRegulatoryGate,
        useQueryConditionedAttention: state.useQueryConditionedAttention,
      },
      state,
    );
  }
}
