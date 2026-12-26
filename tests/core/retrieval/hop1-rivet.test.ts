import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { applyHop1RivetBoost } from "../../../src/engine/operators/hop1-rivet.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

test("applyHop1RivetBoost lifts 2-hop rare-term bridge candidates while keeping anchor rank 1", () => {
  const statements = [
    "Three Body novel author is Cixin Liu",
    "Cixin Liu graduated from North China University",
    "Weather forecast predicts sunny afternoon skies",
    "Weekly grocery list includes apples and bread",
    "Team standup meeting moved to Thursday morning",
    "Office coffee machine needs descaling soon",
    "Backup schedule runs every Sunday midnight",
    "Keyboard shortcut copies selected paragraph text",
  ];
  const base = Float64Array.from([5.0, 0.2, 0.25, 0.22, 0.21, 0.2, 0.19, 0.18]);
  const scores = base.slice();
  applyHop1RivetBoost(scores, (i) => statements[i]!);

  // Restart term keeps anchor A firmly on top.
  assert.ok(scores[0]! > scores[1]!);
  // Candidate B sharing rare bridge tokens ("cixin", "liu") jumps above unrelated distractor C.
  assert.ok(scores[1]! > base[1]!, "expected bridge target score to increase");
  assert.ok(scores[1]! > scores[2]!, "expected bridge target to overtake unrelated distractor");
});

test("applyHop1RivetBoost is an exact no-op for tiny, constant, or disjoint inputs", () => {
  const tiny = Float64Array.from([3, 2, 1, 0, -1]);
  const tinyCopy = tiny.slice();
  applyHop1RivetBoost(tiny, () => "alpha beta gamma");
  assert.deepEqual(tiny, tinyCopy);

  const constant = Float64Array.from([1, 1, 1, 1, 1, 1, 1]);
  const constCopy = constant.slice();
  applyHop1RivetBoost(constant, (i) => `alpha beta term${i}`);
  assert.deepEqual(constant, constCopy);

  const disjoint = Float64Array.from([5, 4, 3, 2, 1, 0]);
  const disjointCopy = disjoint.slice();
  applyHop1RivetBoost(disjoint, (i) => `alpha${i} beta${i} gamma${i}`);
  assert.deepEqual(disjoint, disjointCopy);
});

test("applyHop1RivetBoost handles >1000 rows safely within the local Top-1000 pool", () => {
  const n = 1200;
  const scores = new Float64Array(n);
  for (let i = 0; i < n; i++) scores[i] = i === 0 ? 10 : i === 50 ? 1.0 : -0.001 * i;
  const beforeTail = scores.slice(1000);
  const statementAt = (i: number) =>
    i === 0 || i === 50 || i === 1150
      ? "RareBridgeEntity token alpha"
      : `ordinary filler sentence number ${i}`;
  applyHop1RivetBoost(scores, statementAt);

  // Inside Top-1000 pool: row 50 gets boosted.
  assert.ok(scores[50]! > 1.0);
  // Outside Top-1000 pool: row 1150 stays untouched.
  assert.deepEqual(scores.slice(1000), beforeTail);
});

test("applyHop1RivetBoost caps score boosts to the Top-30 candidates by p1 mass", () => {
  const n = 500;
  const base = new Float64Array(n);
  base[0] = 10;
  base[4] = 1;
  const statements = Array.from({ length: n }, (_, i) => {
    if (i === 0) return "bridgea bridgeb bridgec bridged";
    if (i === 4) return "bridgea bridgeb bridgec weaklink";
    if (i >= 1 && i <= 29) return "bridgea bridgeb bridgec";
    if (i >= 30 && i <= 44) return "bridged";
    if (i >= 45 && i <= 84) return "weaklink";
    return `filler${i} alpha${i} beta${i}`;
  });
  const scores = base.slice();
  applyHop1RivetBoost(scores, (i) => statements[i]!);

  let boostedCount = 0;
  for (let i = 0; i < n; i++) {
    if (scores[i]! > base[i]!) boostedCount += 1;
  }
  assert.equal(boostedCount, 30, `expected exactly 30 boosted rows, got ${boostedCount}`);
  assert.ok(scores[0]! > base[0]!, "expected seed row 0 to be boosted");
  assert.ok(scores[1]! > base[1]!, "expected top bridge row 1 to be boosted");
  assert.ok(scores[29]! > base[29]!, "expected 30th-ranked bridge row 29 to be boosted");
  for (let i = 30; i <= 44; i++) {
    assert.equal(scores[i], base[i], `expected tail row ${i} beyond Top-30 to stay unboosted`);
  }
});

test("applyHop1RivetBoost sharp MoE co-activation lifts candidates matching both bridge and uncovered query intent", () => {
  const n = 60;
  const base = new Float64Array(n);
  base[0] = 3.0;
  base[1] = 2.8;
  base[2] = 0.5;
  base[3] = 0.5;
  base[4] = 0.1;
  const statements = Array.from({ length: n }, (_, i) => {
    if (i === 0) return "three body author cixin";
    if (i === 1) return "runnerup unrelated note alpha";
    if (i === 2) return "cixin relocated laboratory zurich";
    if (i === 3) return "cixin published essay gamma";
    if (i === 4) return "conference hosted zurich delta";
    return `filler${i} omega${i}`;
  });
  const query = "three body author university zurich";

  const withoutQuery = base.slice();
  applyHop1RivetBoost(withoutQuery, (i) => statements[i]!);

  const withQuery = base.slice();
  applyHop1RivetBoost(withQuery, (i) => statements[i]!, query);

  assert.ok(
    withQuery[2]! > withoutQuery[2]!,
    `expected co-activation to lift row 2 (${withQuery[2]} vs ${withoutQuery[2]})`,
  );
  assert.ok(
    withQuery[2]! > withQuery[3]!,
    `expected dual-match row 2 (${withQuery[2]}) to overtake bridge-only row 3 (${withQuery[3]})`,
  );
});

test("applyHop1RivetBoost sharp MoE co-activation stays inert on covered or diffuse (>5 uncovered terms) queries", () => {
  const n = 60;
  const base = new Float64Array(n);
  base[0] = 3.0;
  base[1] = 2.8;
  base[2] = 0.5;
  base[3] = 0.5;
  const statements = Array.from({ length: n }, (_, i) => {
    if (i === 0) return "three body author cixin";
    if (i === 1) return "runnerup unrelated note alpha";
    if (i === 2) return "cixin rareone raretwo";
    if (i === 3) return "cixin rarethree rarefour";
    if (i === 4) return "rareone raretwo rarethree";
    if (i === 5) return "rarefour rarefive raresix";
    if (i === 6) return "rarefive raresix fillerextra";
    return `filler${i} omega${i}`;
  });

  const baseline = base.slice();
  applyHop1RivetBoost(baseline, (i) => statements[i]!);

  const covered = base.slice();
  applyHop1RivetBoost(covered, (i) => statements[i]!, "three body author");
  assert.deepEqual(covered, baseline);

  const diffuse = base.slice();
  applyHop1RivetBoost(
    diffuse,
    (i) => statements[i]!,
    "rareone raretwo rarethree rarefour rarefive raresix",
  );
  assert.deepEqual(diffuse, baseline);
});

test("MemoryEngine.search applies HOP1-R by default in progressive mode to lift bridged memories", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-hop1-e2e-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "hop1-e2e", false, {
    storageMode: "progressive",
    progressiveCoarseK: 100,
    progressiveTotalBits: 8,
  });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const saved = await engine.rememberMany([
    { statement: "Project Orion lead engineer is Dr. Vance Calder", nodeName: "orion" },
    { statement: "Vance Calder relocated laboratory to Zurich campus", nodeName: "vance" },
    { statement: "Cafeteria menu serves mushroom soup on Tuesdays", nodeName: "misc" },
    { statement: "Annual fire drill scheduled for early October", nodeName: "misc" },
    { statement: "Printer paper tray needs refill in room 204", nodeName: "misc" },
    { statement: "Parking permit renewal deadline is next Friday", nodeName: "misc" },
    { statement: "Library checkout extends for fourteen business days", nodeName: "misc" },
    { statement: "Shuttle bus departs downtown station every hour", nodeName: "misc" },
  ]);

  const dims = 384;
  const basis = (axis: number) => {
    const v = new Array<number>(dims).fill(0);
    v[axis] = 1;
    return v;
  };
  const queryVec = basis(0);
  // Anchor leads strongly; bridge target sits strictly below every distractor on raw cosine.
  const vecs = [
    basis(0),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.14 : i === 1 ? 0.99 : 0)),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.16 : i === 2 ? 0.987 : 0)),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.158 : i === 3 ? 0.987 : 0)),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.156 : i === 4 ? 0.988 : 0)),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.154 : i === 5 ? 0.988 : 0)),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.152 : i === 6 ? 0.988 : 0)),
    Array.from({ length: dims }, (_, i) => (i === 0 ? 0.15 : i === 7 ? 0.989 : 0)),
  ];
  backend.vectorIndex.save(
    "hop1-test-384",
    saved.map((x) => ({
      id: x.memory.id,
      statement: x.memory.statement,
      text: x.memory.statement,
    })),
    vecs,
  );

  const res = await engine.search(
    "Project Orion lead engineer",
    { limit: 3 },
    { indexId: "hop1-test-384", mode: "hybrid", vector: queryVec },
  );
  const topIds = res.results.map((r) => r.memory.id);
  assert.equal(topIds[0], saved[0]!.memory.id);
  assert.ok(
    topIds.includes(saved[1]!.memory.id),
    `expected bridged memory in Top-3, got ${JSON.stringify(res.results.map((r) => r.memory.statement))}`,
  );
});

test("applyHop1RivetBoost cache returns bit-identical scores and invalidates on any statement change", () => {
  const statements = [
    "Three Body novel author is Cixin Liu",
    "Cixin Liu graduated from North China University",
    "Weather forecast predicts sunny afternoon skies",
    "Weekly grocery list includes apples and bread",
    "Team standup meeting moved to Thursday morning",
    "Office coffee machine needs descaling soon",
    "Backup schedule runs every Sunday midnight",
    "Keyboard shortcut copies selected paragraph text",
  ];
  const base = Float64Array.from([5.0, 0.2, 0.25, 0.22, 0.21, 0.2, 0.19, 0.18]);
  const first = base.slice();
  const second = base.slice();
  applyHop1RivetBoost(first, (i) => statements[i]!, "Three Body author university");
  applyHop1RivetBoost(second, (i) => statements[i]!, "Three Body author university");
  assert.deepEqual(second, first);

  const mutated = statements.slice();
  mutated[2] = "Cixin Liu also wrote Ball Lightning novel";
  const third = base.slice();
  applyHop1RivetBoost(third, (i) => mutated[i]!, "Three Body author university");
  assert.ok(third[2]! > first[2]!, "expected mutated bridge statement to invalidate cached graph");
});
