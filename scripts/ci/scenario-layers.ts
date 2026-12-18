import { createRequire } from "node:module";

export const LAYERS = ["unit", "integration", "e2e"] as const;
export type TestLayer = (typeof LAYERS)[number];
export const scenarioCondition = (layer: TestLayer) => `--conditions=nmg-test-${layer}`;
export const isScenarioFile = (file: string) => file.endsWith(".scenario.test.ts");

/** Inspect declarations without importing fixtures or executing test modules. */
export function scenarioLayers(file: string, source: string) {
  const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const scenarios = new Map<string, TestLayer[]>();
  for (const statement of tree.statements) {
    if (!ts.isExpressionStatement(statement)) continue;
    const call = statement.expression;
    if (
      !ts.isCallExpression(call) ||
      !ts.isIdentifier(call.expression) ||
      call.expression.text !== "scenario"
    )
      throw new Error(`${file}: use top-level scenario calls only`);
    const [name, definition] = call.arguments;
    if (
      !name ||
      !ts.isStringLiteral(name) ||
      !name.text ||
      scenarios.has(name.text) ||
      !definition ||
      !ts.isObjectLiteralExpression(definition)
    )
      throw new Error(`${file}: expected a unique literal scenario name and object`);
    const keys = definition.properties.map((p) =>
      p.name && ts.isIdentifier(p.name) ? p.name.text : undefined,
    );
    const declared = LAYERS.filter((layer) => keys.includes(layer));
    if (
      !declared.length ||
      keys.some((key) => key !== "cases" && !declared.some((layer) => layer === key))
    )
      throw new Error(`${file}: specify unit, integration or e2e explicitly in ${name.text}`);
    scenarios.set(name.text, declared);
  }
  if (!scenarios.size) throw new Error(`${file}: missing scenario declaration`);
  return scenarios;
}
