import { createRequire } from "node:module";

export const LAYERS = ["unit", "integration", "e2e"] as const;
export type TestLayer = (typeof LAYERS)[number];
export const scenarioCondition = (layer: TestLayer) => `--conditions=nmg-test-${layer}`;
export const isScenarioFile = (file: string) => file.endsWith(".scenario.test.ts");

export type LayerExemption = { exempt: string; evidence: string };

export function validateScenario(name: string, steps: Partial<Record<TestLayer, unknown>>) {
  const exemptions = new Map<TestLayer, LayerExemption>();
  for (const layer of LAYERS) {
    const step = steps[layer];
    if (typeof step === "function") continue;
    const { exempt, evidence } = (step ?? {}) as Partial<LayerExemption>;
    if (
      typeof exempt !== "string" ||
      !exempt.trim() ||
      typeof evidence !== "string" ||
      !evidence.trim()
    )
      throw new Error(
        `${name}: ${layer} requires an inline callback or nonempty { exempt, evidence }`,
      );
    exemptions.set(layer, { exempt, evidence });
  }
  if (exemptions.size === LAYERS.length) throw new Error(`${name}: provide at least one callback`);
  return exemptions;
}

type TS = typeof import("typescript");
type Property = import("typescript").ObjectLiteralElementLike;

// A function marker lets the same validator check syntax and live definitions.
function callbackMarker() {}

function inspectStep(ts: TS, property: Property) {
  if (ts.isMethodDeclaration(property)) return callbackMarker;
  if (!ts.isPropertyAssignment(property)) return;
  const value = property.initializer;
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return callbackMarker;
  if (!ts.isObjectLiteralExpression(value) || value.properties.length !== 2) return;
  const notes: Record<string, string> = {};
  for (const field of value.properties) {
    if (
      !ts.isPropertyAssignment(field) ||
      !ts.isIdentifier(field.name) ||
      !ts.isStringLiteralLike(field.initializer)
    )
      return;
    notes[field.name.text] = field.initializer.text;
  }
  return notes;
}

function inspectDefinition(ts: TS, name: string, properties: readonly Property[]) {
  const steps: Partial<Record<TestLayer, unknown>> = {};
  const seen = new Set<string>();
  for (const property of properties) {
    const key = property.name && ts.isIdentifier(property.name) ? property.name.text : "";
    if (!key || seen.has(key)) throw new Error(`${name}: invalid or duplicate key`);
    seen.add(key);
    if (key === "cases") continue;
    const layer = LAYERS.find((layer) => layer === key);
    if (!layer) throw new Error(`${name}: unexpected layer ${key}`);
    steps[layer] = inspectStep(ts, property);
  }
  return validateScenario(name, steps);
}

/** Inspect declarations without importing fixtures or executing test modules. */
export function scenarioLayers(file: string, source: string) {
  const ts = createRequire(import.meta.url)("typescript") as TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const scenarios = new Map<string, Map<TestLayer, LayerExemption>>();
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
    scenarios.set(name.text, inspectDefinition(ts, `${file}: ${name.text}`, definition.properties));
  }
  if (!scenarios.size) throw new Error(`${file}: missing scenario declaration`);
  return scenarios;
}
