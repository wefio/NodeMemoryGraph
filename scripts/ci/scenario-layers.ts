import { createRequire } from "node:module";

export const LAYERS = ["unit", "integration", "e2e"] as const;
export type TestLayer = (typeof LAYERS)[number];
export const scenarioCondition = (layer: TestLayer) => `--conditions=nmg-test-${layer}`;
export const isScenarioFile = (file: string) => file.endsWith(".scenario.test.ts");

export type LayerExemption = { exempt: string; evidence: string };

function isRunnable(step: unknown, hasCases: boolean) {
  if (typeof step === "function") return true;
  if (!step || typeof step !== "object" || !("run" in step) || typeof step.run !== "function")
    return false;
  const size = Object.keys(step).length;
  return "cases" in step ? size === 2 && hasCases && typeof step.cases === "function" : size === 1;
}

export function validateScenario(
  name: string,
  steps: Partial<Record<TestLayer, unknown>>,
  hasCases: boolean,
) {
  const exemptions = new Map<TestLayer, LayerExemption>();
  for (const layer of LAYERS) {
    const step = steps[layer];
    if (isRunnable(step, hasCases)) continue;
    const { exempt, evidence } = (step ?? {}) as Partial<LayerExemption>;
    if (
      Object.keys(step ?? {}).length !== 2 ||
      typeof exempt !== "string" ||
      !exempt.trim() ||
      typeof evidence !== "string" ||
      !evidence.trim()
    )
      throw new Error(
        `${name}: ${layer} requires an inline callback, { run } with an optional selector over shared inputs, or nonempty { exempt, evidence }`,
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

function inspectField(ts: TS, field: Property) {
  if (ts.isMethodDeclaration(field)) return callbackMarker;
  if (!ts.isPropertyAssignment(field)) return;
  const value = field.initializer;
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return callbackMarker;
  if (ts.isStringLiteralLike(value)) return value.text;
}

function inspectStep(ts: TS, property: Property) {
  if (!ts.isPropertyAssignment(property) || !ts.isObjectLiteralExpression(property.initializer))
    return inspectField(ts, property);
  const fields = property.initializer.properties;
  if (fields.length > 2) return;
  const step: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    if (!field.name || !ts.isIdentifier(field.name) || field.name.text in step) return;
    step[field.name.text] = inspectField(ts, field);
  }
  return step;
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
  return validateScenario(name, steps, seen.has("cases"));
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
