import test, { type TestContext } from "node:test";

import {
  LAYERS,
  scenarioCondition,
  validateScenario,
  type LayerExemption,
  type TestLayer,
} from "../../scripts/ci/scenario-layers.ts";
type Step<T> = (input: T, context: TestContext) => void | Promise<void>;
type Selection<T> = { cases: (inputs: readonly T[]) => readonly T[]; run: Step<T> };
type Steps<T, Extra = never> = Record<TestLayer, Step<T> | LayerExemption | Extra>;

/** Direct node --test runs every callback. Layer workers register only their own cases. */
export function scenario<T>(
  name: string,
  definition: Steps<T, Selection<T>> & { cases: readonly T[] },
): void;
export function scenario(name: string, definition: Steps<undefined>): void;
export function scenario<T>(
  name: string,
  definition: Steps<T, Selection<T>> & { cases?: readonly T[] },
) {
  const selected = LAYERS.find((layer) => process.execArgv.includes(scenarioCondition(layer)));
  const { cases } = definition;
  validateScenario(name, definition, !!cases);
  if (cases?.length === 0) throw new Error(`Empty scenario: ${name}`);
  for (const layer of LAYERS) {
    const step = definition[layer];
    if (selected && layer !== selected) continue;
    const title = `${name} [${layer}]`;
    if (typeof step === "function") {
      if (!cases) test(title, (t) => step(undefined as T, t));
      else registerCases(title, cases, step);
    } else if ("run" in step && cases) {
      registerCases(title, selectCases(title, cases, step.cases), step.run);
    }
  }
}

function selectCases<T>(title: string, cases: readonly T[], select: Selection<T>["cases"]) {
  const inputs = structuredClone(cases);
  const allowed = new Set(inputs);
  const subset = select(inputs);
  if (
    !Array.isArray(subset) ||
    !subset.length ||
    !Array.from(subset).every((input) => allowed.delete(input))
  )
    throw new Error(`${title}: select a nonempty subset of shared cases without duplicates`);
  return subset;
}

function registerCases<T>(title: string, inputs: readonly T[], run: Step<T>) {
  for (const [i, input] of inputs.entries()) {
    const label =
      input && typeof input === "object" && "label" in input && "value" in input
        ? ` ${input.label}=${input.value}`
        : "";
    test(`${title} #${i + 1}${label}`, (t) => run(structuredClone(input), t));
  }
}
