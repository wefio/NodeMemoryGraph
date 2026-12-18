import test, { type TestContext } from "node:test";

import { LAYERS, scenarioCondition, type TestLayer } from "../../scripts/ci/scenario-layers.ts";
type Step<T> = (input: T, context: TestContext) => void | Promise<void>;
type Steps<T> = Partial<Record<TestLayer, Step<T>>>;

/** Direct node --test runs every declared layer. Layer workers register only their own cases. */
export function scenario<T>(name: string, definition: Steps<T> & { cases: readonly T[] }): void;
export function scenario(name: string, definition: Steps<undefined>): void;
export function scenario<T>(name: string, definition: Steps<T> & { cases?: readonly T[] }) {
  const selected = LAYERS.find((layer) => process.execArgv.includes(scenarioCondition(layer)));
  const declared = LAYERS.filter((layer) => Object.hasOwn(definition, layer));
  if (!declared.length || definition.cases?.length === 0)
    throw new Error(`Empty scenario: ${name}`);
  for (const layer of declared) {
    if (selected && layer !== selected) continue;
    const run = definition[layer];
    if (typeof run !== "function") throw new Error(`Invalid ${layer} callback: ${name}`);
    const title = `${name} [${layer}]`;
    if (!definition.cases) test(title, (t) => run(undefined as T, t));
    else
      definition.cases.forEach((input, i) =>
        test(`${title} #${i + 1}`, (t) => run(structuredClone(input), t)),
      );
  }
}
