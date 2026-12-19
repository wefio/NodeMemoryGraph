import test, { type TestContext } from "node:test";

import {
  LAYERS,
  scenarioCondition,
  validateScenario,
  type LayerExemption,
  type TestLayer,
} from "../../scripts/ci/scenario-layers.ts";
type Step<T> = (input: T, context: TestContext) => void | Promise<void>;
type Steps<T> = Record<TestLayer, Step<T> | LayerExemption>;

/** Direct node --test runs every callback. Layer workers register only their own cases. */
export function scenario<T>(name: string, definition: Steps<T> & { cases: readonly T[] }): void;
export function scenario(name: string, definition: Steps<undefined>): void;
export function scenario<T>(name: string, definition: Steps<T> & { cases?: readonly T[] }) {
  const selected = LAYERS.find((layer) => process.execArgv.includes(scenarioCondition(layer)));
  validateScenario(name, definition);
  if (definition.cases?.length === 0) throw new Error(`Empty scenario: ${name}`);
  for (const layer of LAYERS) {
    const run = definition[layer];
    if (typeof run !== "function" || (selected && layer !== selected)) continue;
    const title = `${name} [${layer}]`;
    if (!definition.cases) test(title, (t) => run(undefined as T, t));
    else
      definition.cases.forEach((input, i) =>
        test(`${title} #${i + 1}`, (t) => run(structuredClone(input), t)),
      );
  }
}
