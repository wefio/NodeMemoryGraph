import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { ftsExpressionTerms } from "../../../src/engine/operators/search-ranking.ts";
import { lexical, namespace, shadow, tenantToken } from "./multitenant-fts5-fixture.mjs";

// Expose the private production pass in this process only. Give the same
// function body lexical bindings for two alternatives, without changing any
// source file or rebinding functions in the production namespace.
async function loadPass() {
  const url = new URL("../../../src/backends/sqlite/sqlite-backend.ts", import.meta.url).href;
  const hook = registerHooks({
    load(id, context, next) {
      const result = next(id, context);
      if (id !== url) return result;
      const source = String(result.source);
      const finish = source.indexOf("function finalizeSinglePassTopIds(");
      const afterFinish = source.indexOf("const PROGRESSIVE_FTS_PRUNE_MIN_ROWS", finish);
      const start = source.indexOf("function readProgressiveLexicalSinglePass(");
      const end = source.indexOf("function scoreShortlistSupplementaryBm25(", start);
      assert.ok(
        finish >= 0 && finish < afterFinish && afterFinish < start && end > start,
        "review the production single-pass boundary",
      );
      const wrapper = `
        export { readProgressiveLexicalSinglePass, openSinglePassLexicalCursor };
        export function bindFinish(mapFtsRowidsToIds) {
          ${source.slice(finish, afterFinish)}
          return finalizeSinglePassTopIds;
        }
        const sqlFinish = finalizeSinglePassTopIds;
        export function bindPass(openSinglePassLexicalCursor, pruneHighDfFtsExpression, finalizeSinglePassTopIds = sqlFinish) {
          ${source.slice(start, end)}
          return readProgressiveLexicalSinglePass;
        }`;
      return { ...result, source: source + wrapper };
    },
  });
  try {
    return await import(url);
  } finally {
    hook.deregister();
  }
}

const {
  readProgressiveLexicalSinglePass: original,
  openSinglePassLexicalCursor: joinCursor,
  pruneHighDfFtsExpression: globalDf,
  bindFinish,
  bindPass,
} = await loadPass();
const cap = 500;
export const arms = ["base", "map", "df", "A", "B", "C", "C+", "Cdf"];
const hasRange = (arm) => ["C", "C+", "Cdf"].includes(arm);
export const queries = {
  mixed: [
    "assistant deploy",
    "user routes",
    "助手 预算",
    "assistant updates",
    "user project42",
    "assistant ticket17",
  ],
  role: ["assistant", "assistant user"],
  control: ["shared backlog", "project42 ticket17", "deploy route", "foreignonly"],
  missing: ["assistant foreignonly"],
};

function select(db, sql, ...args) {
  const stmt = db.prepare(sql);
  stmt.setReturnArrays(true);
  return stmt.iterate(...args);
}

const range = "rowid BETWEEN ? AND ?";
function maskFilter({ lo, hi, mask, map }) {
  if (hi - lo + 1 === map.size) return { where: range, args: [lo, hi] };
  return {
    where: `${range} AND substr(?,rowid-?+1,1)=x'01'`,
    args: [lo, hi, mask, lo],
  };
}

function tagged(expr) {
  return `tenant:"${tenantToken(namespace)}" AND {text triggers dates}:(${expr})`;
}

function matches(db, expr, method, projection) {
  const columns = "SELECT rowid, -rank";
  if (method === "B") {
    return select(db, `${columns} FROM ${shadow} WHERE ${shadow} MATCH ?`, tagged(expr));
  }
  const sql = `${columns} FROM ${lexical} WHERE ${lexical} MATCH ?`;
  if (hasRange(method)) {
    const { where, args } = maskFilter(projection);
    return select(db, `${sql} AND ${where}`, expr, ...args);
  }
  // For A and its map-only control SQLite has already scored every MATCH.
  return select(db, sql, expr).filter((row) => projection.map.has(row[0]));
}

function projectedCursor(method, projection) {
  return (db, ns, table, expr, vectorIds) => {
    assert.equal(ns, namespace);
    assert.equal(table, lexical);
    const extras = new Set(vectorIds);
    return {
      iter: matches(db, expr, method, projection),
      recordExtra(_row, rowid, score, scores) {
        const id = projection.map.get(rowid);
        if (id === undefined) throw new Error(`foreign rowid ${rowid}`);
        if (extras.has(id)) scores.set(id, score);
      },
    };
  };
}

function aboveHalf(db, term, projection, method) {
  const threshold = Math.floor(projection.map.size / 2);
  if (method === "Cdf") {
    const { where, args } = maskFilter(projection);
    const sql = `SELECT 1 FROM ${lexical} WHERE ${lexical} MATCH ? AND ${where} LIMIT 1 OFFSET ?`;
    return db.prepare(sql).get(term, ...args, threshold) !== undefined;
  }
  let n = 0;
  for (const [rowid] of select(db, `SELECT rowid FROM ${lexical} WHERE ${lexical} MATCH ?`, term)) {
    if (projection.map.has(rowid) && ++n > threshold) return true;
  }
  return false;
}

// Each instance belongs to one immutable projection and one arm. A fresh
// connection in the cold experiment gets a new cache, including for local DF.
function localDf(method, projection) {
  const cache = new Map();
  return (db, text) => {
    const terms = ftsExpressionTerms(text);
    if (terms.length < 2 || projection.map.size < 5000) return terms.join(" OR ");
    const keep = terms.filter((term) => {
      if (!cache.has(term)) {
        if (cache.size >= 4096) cache.clear();
        cache.set(term, aboveHalf(db, term, projection, method));
      }
      return !cache.get(term);
    });
    return (keep.length ? keep : terms).join(" OR ");
  };
}

export function strategy(method, projection) {
  assert.ok(arms.includes(method));
  const local = ["A", "df", "Cdf"].includes(method);
  const prune = local ? localDf(method, projection) : globalDf;
  const open = ["base", "df"].includes(method) ? joinCursor : projectedCursor(method, projection);
  const finish = method === "C+" ? bindFinish(() => projection.map) : undefined;
  const pass = method === "base" ? original : bindPass(open, prune, finish);
  const args = (db, text) => [db, namespace, text, cap, projection.vectorIds];
  return { open, prune, run: (db, text) => pass(...args(db, text)) };
}

// Count rows delivered by the virtual table, before the mapping join or
// membership test. Do not interpret this as internal posting-list visits.
function scanRows(db, expr, arm, { lo, hi }) {
  if (arm === "B")
    return db.prepare(`SELECT count(*) n FROM ${shadow} WHERE ${shadow} MATCH ?`).get(tagged(expr))
      .n;
  const sql = `SELECT count(*) n FROM ${lexical} WHERE ${lexical} MATCH ?`;
  if (hasRange(arm)) return db.prepare(`${sql} AND ${range}`).get(expr, lo, hi).n;
  return db.prepare(sql).get(expr).n;
}

function reference(db, expr) {
  // Only this append-only fixture assigns consecutive rowids in lockstep.
  // The setup checks this invariant before using the relational rows as oracle.
  const rows = db
    .prepare(
      `SELECT f.rowid, -f.rank AS score, m.id
    FROM ${lexical} f CROSS JOIN nmg_memories m ON m.rowid=f.rowid
    WHERE ${lexical} MATCH ? AND m.namespace=? ORDER BY f.rowid`,
    )
    .all(expr, namespace);
  return new Map(rows.map((row) => [row.rowid, row]));
}

function verifyRows(db, arm, open, expr, expected, projection) {
  const { iter } = open(db, namespace, lexical, expr, projection.vectorIds);
  const seen = new Set();
  let delta = 0;
  for (const [rowid, score, id] of iter) {
    const ref = expected.get(rowid);
    assert.ok(ref && !seen.has(rowid), `${arm}: foreign, extra or duplicate row ${rowid}`);
    assert.equal(ref.id, id ?? projection.map.get(rowid));
    assert.ok(Number.isFinite(score) && score > 0);
    delta = Math.max(delta, Math.abs(ref.score - score));
    seen.add(rowid);
  }
  assert.equal(seen.size, expected.size);
  if (arm !== "B") assert.equal(delta, 0);
  return { matches: seen.size, maxSameExpressionScoreDelta: delta };
}

function comparison(baseline, result) {
  const ids = new Set(result.topIds);
  const retained = baseline.topIds.filter((id) => ids.has(id)).length;
  const sameOrder =
    baseline.topIds.length === ids.size &&
    baseline.topIds.every((id, i) => id === result.topIds[i]);
  const scoresLost = [...baseline.scores.keys()].filter((id) => !result.scores.has(id)).length;
  return {
    top: ids.size,
    first: result.topIds[0],
    retained,
    sameOrder,
    scoresLost,
    moments: result.globalLexicalMoments ?? null,
  };
}

function inspectQuery(db, text, policies, projection) {
  const byExpression = new Map();
  const controls = {};
  const baseline = original(db, namespace, text, cap, projection.vectorIds);
  const result = {};
  for (const [arm, policy] of policies) {
    const expr = policy.prune(db, text);
    if (!byExpression.has(expr)) byExpression.set(expr, reference(db, expr));
    const checked = verifyRows(db, arm, policy.open, expr, byExpression.get(expr), projection);
    const output = policy.run(db, text);
    assert.equal(output.topIds.length, Math.min(cap, checked.matches));
    if (checked.matches > cap) assert.equal(output.globalLexicalMoments.count, checked.matches);
    if (arm === "df") controls.df = output;
    if (["map", "C", "C+", "base"].includes(arm)) assert.deepEqual(output, baseline);
    if (["A", "Cdf"].includes(arm)) assert.deepEqual(output, controls.df);
    const scan = scanRows(db, expr, arm, projection);
    assert.ok(scan >= checked.matches);
    result[arm] = { expr, scan, ...checked, ...comparison(baseline, output) };
  }
  return result;
}

function documentFrequencies(db) {
  const terms = new Set(Object.values(queries).flat().flatMap(ftsExpressionTerms));
  const df = {};
  for (const term of terms) {
    const all = db
      .prepare(`SELECT count(*) n FROM ${lexical} WHERE ${lexical} MATCH ?`)
      .get(term).n;
    const local = db
      .prepare(
        `SELECT count(*) n FROM ${lexical} f CROSS JOIN nmg_memory_fts_rows r
      ON f.rowid=r.fts_rowid WHERE r.namespace=? AND r.key GLOB 'memory:*' AND ${lexical} MATCH ?`,
      )
      .get(namespace, term).n;
    df[term] = { all, local };
  }
  return df;
}

// Capture the actual statements selected by the production and experimental
// cursors. EXPLAIN and all row-count replays stay outside the timed phase.
function plans(db, policies, projection) {
  const plans = {};
  for (const [arm, { open }] of policies) {
    const statements = [];
    const explain = {
      prepare(sql) {
        const details = db
          .prepare("EXPLAIN QUERY PLAN " + sql)
          .all()
          .map((row) => row.detail);
        statements.push({ sql, details });
        return db.prepare(sql);
      },
    };
    const { iter } = open(explain, namespace, lexical, '"assistant"', projection.vectorIds);
    iter.return();
    plans[arm] = statements;
  }
  return plans;
}

export function validate(db, projection) {
  const { mismatches } = db
    .prepare(
      `SELECT count(*) mismatches FROM nmg_memories m
    LEFT JOIN nmg_memory_fts_rows r ON r.namespace=m.namespace AND r.key='memory:'||m.id
    WHERE m.rowid IS NOT r.fts_rowid`,
    )
    .get();
  assert.equal(mismatches, 0);
  const policies = arms.map((arm) => [arm, strategy(arm, projection)]);
  const df = documentFrequencies(db);
  const checks = {};
  for (const text of Object.values(queries).flat()) {
    const row = inspectQuery(db, text, policies, projection);
    const terms = ftsExpressionTerms(text);
    const keep = terms.filter((term) => df[term].local <= projection.map.size / 2);
    assert.equal(row.A.expr, (keep.length ? keep : terms).join(" OR "));
    checks[text] = row;
  }
  assert.equal(checks.foreignonly.base.matches, 0);
  assert.ok(checks["assistant foreignonly"].base.matches > 0);
  assert.equal(checks["assistant foreignonly"].A.matches, 0);
  return { df, checks, plans: plans(db, policies, projection) };
}
