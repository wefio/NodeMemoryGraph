import test, { type TestContext } from "node:test";

import {
  LAYERS,
  scenarioCondition,
  validateScenario,
  type LayerExemption,
  type TestLayer,
} from "../../scripts/ci/scenario-layers.ts";
type Step<T> = (input: T, context: TestContext) => void | Promise<void>;
type Selector<T> = (inputs: readonly T[]) => readonly T[];
type Layer<T, Select = Selector<T>> = Step<T> | { run: Step<T>; cases?: Select } | LayerExemption;
type Steps<T, Select = Selector<T>> = Record<TestLayer, Layer<T, Select>>;

/** A callback is shorthand for { run }. Only scenarios with shared inputs can filter them. */
export function scenario<T>(name: string, definition: Steps<T> & { cases: readonly T[] }): void;
export function scenario(name: string, definition: Steps<undefined, never>): void;
export function scenario<T>(name: string, definition: Steps<T> & { cases?: readonly T[] }) {
  const selected = LAYERS.find((layer) => process.execArgv.includes(scenarioCondition(layer)));
  const { cases } = definition;
  validateScenario(name, definition, !!cases);
  if (cases?.length === 0) throw new Error(`Empty scenario: ${name}`);
  for (const layer of LAYERS) {
    if (selected && layer !== selected) continue;
    const step = definition[layer];
    const declaration = typeof step === "function" ? { run: step } : step;
    if ("exempt" in declaration) continue;
    const { run, cases: select } = declaration;
    const title = `${name} [${layer}]`;
    if (!cases) test(title, (t) => run(undefined as T, t));
    else registerCases(title, select ? selectCases(title, cases, select) : cases, run);
  }
}

function selectCases<T>(title: string, cases: readonly T[], select: Selector<T>) {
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
