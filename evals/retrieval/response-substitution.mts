/** Replay readout-only counterfactuals. No propagated columns are recomputed. */
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { CONVERGED_FEATURE_NAMES } from "../../src/engine/operators/converged-features.ts";
import { scoreConvergedCandidates } from "../../src/engine/operators/converged-scorer.ts";

const [file, ...edits] = process.argv.slice(2);
assert(file, "Supply a response bank followed by target=source pairs");
const width = CONVERGED_FEATURE_NAMES.length;
const totals = new Map<
  string,
  { scoresChanged: number; orderChanged: number; setChanged: number; displaced: number }
>();
function top(scores: Float64Array) {
  return Array.from(scores.keys())
    .sort((a, b) => scores[b]! - scores[a]!)
    .slice(0, 20);
}
function compare(label: string, reference: number[], scores: Float64Array, full: Float64Array) {
  const t = totals.get(label) ?? { scoresChanged: 0, orderChanged: 0, setChanged: 0, displaced: 0 };
  t.scoresChanged += Number(scores.some((v, i) => v !== full[i]));
  const rows = top(scores);
  const lost = rows.filter((i) => !reference.includes(i)).length;
  t.orderChanged += Number(rows.some((v, i) => reference[i] !== v));
  t.setChanged += Number(lost > 0);
  t.displaced += lost;
  totals.set(label, t);
}
let queries = 0,
  candidates = 0;
for await (const line of createInterface({ input: createReadStream(file) })) {
  const { names, rows } = JSON.parse(line) as { names: string[]; rows: number[][] };
  assert.deepEqual(names, [...CONVERGED_FEATURE_NAMES, "anchor", "mlpResidual", "full"]);
  assert(rows.length && rows.every((r) => r.length === names.length && r.every(Number.isFinite)));
  const data = Float64Array.from(rows.flatMap((r) => r.slice(0, width)));
  const matrix = {
    data,
    numCandidates: rows.length,
    numFeatures: width,
    featureNames: CONVERGED_FEATURE_NAMES,
  };
  const full = scoreConvergedCandidates(matrix);
  assert(
    full.every((v, i) => v === rows[i]![width + 2]),
    "scorer differs from bank",
  );
  const reference = top(full);
  compare("anchor", reference, scoreConvergedCandidates(matrix, 0), full);
  for (const edit of new Set(edits)) {
    const parts = edit.split("=");
    const [a, b] = parts.map((k) => CONVERGED_FEATURE_NAMES.indexOf(k));
    assert(parts.length === 2 && a !== undefined && b !== undefined && a >= 0 && b >= 0, edit);
    const modified = data.slice();
    for (let i = 0; i < rows.length; i++) modified[i * width + a] = data[i * width + b]!;
    compare(edit, reference, scoreConvergedCandidates({ ...matrix, data: modified }), full);
  }
  queries++;
  candidates += rows.length;
}
assert(queries > 0);
process.stdout.write(
  JSON.stringify({ queries, candidates, edits: Object.fromEntries(totals) }, null, 2) + "\n",
);
