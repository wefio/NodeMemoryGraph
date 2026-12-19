import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelevanceModel, readRelevanceModel } from "../../src/lab/relevance-model.ts";
import { RELEVANCE_FEATURE_COUNT } from "../../src/scheduler/orchestration/relevance-features.ts";
import { scenario } from "../helpers/scenario.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const invalidColumns = [
  { columns: [0, 0], reason: /unique/u },
  { columns: [RELEVANCE_FEATURE_COUNT], reason: /out of range/u },
  { columns: [], reason: /at least one column/u },
];

scenario("relevance model loading rejects malformed columns before prediction", {
  unit() {
    const state = new RelevanceModel({ hidden: 4 }).toJSON();
    for (const { columns, reason } of invalidColumns)
      assert.throws(() => RelevanceModel.fromJSON({ ...state, columns }), reason);
  },
  integration(_, t) {
    const directory = mkdtempSync(join(tmpdir(), "relevance-model-"));
    t.after(() => removeTempDirectory(directory));
    const file = join(directory, "model.json");
    assert.equal(readRelevanceModel(file), null);
    writeFileSync(file, "{");
    assert.equal(readRelevanceModel(file), null);
    const state = new RelevanceModel({ hidden: 4 }).toJSON();
    writeFileSync(file, JSON.stringify(state));
    assert.ok(readRelevanceModel(file));
    for (const { columns } of invalidColumns) {
      writeFileSync(file, JSON.stringify({ ...state, columns }));
      assert.equal(readRelevanceModel(file), null);
    }
  },
  e2e: {
    exempt: "The loader handles invalid model files before the caller can make predictions.",
    evidence:
      "Unit checks each rejection reason. Integration checks the file loader returns null and accepts a valid control.",
  },
});
