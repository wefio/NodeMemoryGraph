import type { DatabaseSync } from "node:sqlite";
import {
  allowedOsaDistance,
  expandQueryTermsAgainstVocab,
  extractQueryTokensWithSingleChar,
} from "../../engine/operators/lexical-query-expansion.ts";
import { ftsExpression, surfaceTrigramTerms } from "../../engine/operators/search-ranking.ts";

const FALLBACK_VOCAB_DOC_LIMIT = 5000;
const FALLBACK_SINGLE_CHAR_WEIGHT = 0.6;
const FALLBACK_SUBSTRING_WEIGHT = 0.55;
const FALLBACK_SURFACE_TRIGRAM_WEIGHT = 0.35;
const VOCAB_WORD_RE = /[a-z0-9_]{3,}/gu;

function escapeSqlLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

type EligibleIds = { has(id: string): boolean };

function addScore(
  out: Map<string, number>,
  id: string,
  score: number,
  eligible?: EligibleIds,
): void {
  if (eligible && !eligible.has(id)) return;
  if (!(score > 0)) return;
  out.set(id, (out.get(id) ?? 0) + score);
}

function collectSingleCharFallback(
  db: DatabaseSync,
  namespace: string,
  singleChars: readonly string[],
  out: Map<string, number>,
  eligible: EligibleIds | undefined,
  limit: number,
): void {
  if (!singleChars.length) return;
  const stmt = db.prepare(
    `SELECT id FROM nmg_memories
     WHERE namespace = ? AND status <> 'deleted' AND storage_state = '' AND has_forget = 0
       AND (statement LIKE ? ESCAPE '\\' OR normalized_name LIKE ? ESCAPE '\\')
     ORDER BY created_at DESC, id ASC
     LIMIT ?`,
  );
  for (const ch of singleChars) {
    const pattern = `%${escapeSqlLike(ch)}%`;
    for (const row of stmt.iterate(namespace, pattern, pattern, limit)) {
      addScore(out, String(row.id), FALLBACK_SINGLE_CHAR_WEIGHT, eligible);
    }
  }
}

function collectTrigramSubstringFallback(
  db: DatabaseSync,
  namespace: string,
  regularTerms: readonly string[],
  existingSurface: ReadonlySet<string>,
  out: Map<string, number>,
  eligible: EligibleIds | undefined,
): void {
  const missing = regularTerms.filter((t) => t.length >= 3 && !existingSurface.has(t));
  if (!missing.length) return;
  const stmt = db.prepare(
    `SELECT substr(r.key, 8) AS id, -s.rank AS score
     FROM nmg_memory_surface_fts s
     CROSS JOIN nmg_memory_fts_rows r
       ON r.namespace = ? AND r.fts_rowid = s.rowid AND r.key GLOB 'memory:*'
     WHERE nmg_memory_surface_fts MATCH ?`,
  );
  const expr = missing.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
  const weight = FALLBACK_SUBSTRING_WEIGHT * FALLBACK_SURFACE_TRIGRAM_WEIGHT;
  for (const row of stmt.iterate(namespace, expr)) {
    addScore(out, String(row.id), Number(row.score) * weight, eligible);
  }
}

function loadRecentVocab(db: DatabaseSync, namespace: string): Set<string> {
  const vocab = new Set<string>();
  const rows = db
    .prepare(
      `SELECT statement FROM nmg_memories
       WHERE namespace = ? AND status <> 'deleted' AND storage_state = '' AND has_forget = 0
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(namespace, FALLBACK_VOCAB_DOC_LIMIT) as Array<{ statement: string }>;
  for (const row of rows) {
    const norm = String(row.statement).normalize("NFKC").toLowerCase();
    for (const token of norm.match(VOCAB_WORD_RE) ?? []) vocab.add(token);
  }
  return vocab;
}

function collectFuzzyOovFallback(
  db: DatabaseSync,
  namespace: string,
  regularTerms: readonly string[],
  out: Map<string, number>,
  eligible: EligibleIds | undefined,
): void {
  const fuzzyTargets = regularTerms.filter((t) => allowedOsaDistance(t) > 0);
  if (!fuzzyTargets.length) return;
  const vocab = loadRecentVocab(db, namespace);
  if (!vocab.size) return;
  const expanded = expandQueryTermsAgainstVocab(fuzzyTargets, vocab, {
    prefix: false,
    substring: false,
    fuzzy: true,
    maxExpansionsPerTerm: 4,
  }).filter((item) => item.kind === "fuzzy");
  if (!expanded.length) return;
  const stmt = db.prepare(
    `SELECT substr(r.key, 8) AS id, -f.rank AS score
     FROM nmg_memory_fts f
     CROSS JOIN nmg_memory_fts_rows r
       ON r.namespace = ? AND r.fts_rowid = f.rowid AND r.key GLOB 'memory:*'
     WHERE nmg_memory_fts MATCH ?`,
  );
  for (const item of expanded) {
    const expr = `"${item.matchedTerm.replaceAll('"', '""')}"`;
    for (const row of stmt.iterate(namespace, expr)) {
      addScore(out, String(row.id), Number(row.score) * item.weight, eligible);
    }
  }
}

/**
 * Fallback lexical recall when primary FTS5 produces zero rows:
 * 1) Single-char CJK / Latin lookup (when ftsExpression is empty),
 * 2) Trigram substring lookup for 3+ char non-anchor terms,
 * 3) Bounded-vocabulary OOV OSA edit-distance rescue for misspellings.
 */
export function fallbackLexicalMemoryScores(
  db: DatabaseSync,
  namespace: string,
  text: string,
  eligibleIds?: EligibleIds,
  limit = 64,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!text.trim()) return out;
  const { regular, singleChars } = extractQueryTokensWithSingleChar(text);
  const hasPrimaryFts = Boolean(ftsExpression(text));

  if (!hasPrimaryFts && singleChars.length) {
    collectSingleCharFallback(db, namespace, singleChars, out, eligibleIds, limit);
    if (out.size) return out;
  }

  const existingSurface = new Set(surfaceTrigramTerms(text));
  collectTrigramSubstringFallback(db, namespace, regular, existingSurface, out, eligibleIds);
  if (out.size) return out;

  collectFuzzyOovFallback(db, namespace, regular, out, eligibleIds);
  return out;
}
