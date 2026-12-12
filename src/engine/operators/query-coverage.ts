import type { ComputeOperator } from "../../compute/compute-graph.ts";
import { normalize } from "../memory-normalization.ts";
import {
  compareScored,
  getRerankCandidateIndex,
  inputScored,
  numParam,
  type RerankContext,
} from "./rerank-types.ts";

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "you",
  "your",
  "are",
  "was",
  "were",
  "have",
  "had",
  "has",
  "not",
  "but",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "how",
  "why",
  "from",
  "about",
  "into",
  "their",
  "there",
  "they",
  "them",
  "been",
  "being",
  "will",
  "would",
  "could",
  "should",
  "can",
  "did",
  "does",
  "just",
  "than",
  "then",
  "also",
  "more",
  "some",
  "any",
  "all",
  "out",
  "over",
  "after",
  "before",
  "only",
  "our",
  "very",
  "such",
]);

function extractTermsFromNormalized(normalized: string): string[] {
  const cleaned = normalized.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (!cleaned) return [];
  return cleaned.split(" ").filter((token) => token.length >= 2);
}

function queryTermSet(queryText: string): Set<string> {
  const terms = new Set<string>();
  for (const token of extractTermsFromNormalized(normalize(queryText))) {
    if (!STOP_WORDS.has(token)) terms.add(token);
  }
  return terms;
}

function measureCoverageAndProximity(
  normalizedStatement: string,
  qTerms: ReadonlySet<string>,
): { coverage: number; proximity: number } {
  const docTokens = extractTermsFromNormalized(normalizedStatement);
  const lastPos = new Map<string, number>();
  const matched = new Set<string>();
  let minSpan = Number.POSITIVE_INFINITY;

  for (let pos = 0; pos < docTokens.length; pos += 1) {
    const token = docTokens[pos]!;
    if (!qTerms.has(token)) continue;
    matched.add(token);
    for (const [prevToken, prevPos] of lastPos) {
      if (prevToken !== token) {
        minSpan = Math.min(minSpan, pos - prevPos);
      }
    }
    lastPos.set(token, pos);
  }

  const coverage = matched.size / qTerms.size;
  const proximity = matched.size >= 2 && Number.isFinite(minSpan) ? 1 / (1 + minSpan / 12) : 0;
  return { coverage, proximity };
}

export type QueryNeeds = ReturnType<typeof matchQueryNeeds>;

/** Sparse query-need incidences over the same matching vocabulary as coverage. */
export function matchQueryNeeds(
  statements: readonly string[],
  query: string,
): {
  readonly needs: readonly number[][];
  readonly count: number;
} {
  const indices = new Map([...queryTermSet(query)].map((term, i) => [term, i]));
  const needs = statements.map((statement) => {
    const hits = new Set<number>();
    for (const term of extractTermsFromNormalized(normalize(statement))) {
      const index = indices.get(term);
      if (index !== undefined) hits.add(index);
    }
    return [...hits];
  });
  return { needs, count: indices.size };
}

/**
 * Compute per-candidate query coverage and term proximity features in one pass over candidates.
 */
export function computeQueryCoverageFeatures(
  candidates: readonly import("./rerank-types.ts").RerankCandidate[],
  queryText: string,
): { coverage: Float64Array; proximity: Float64Array } {
  const coverage = new Float64Array(candidates.length);
  const proximity = new Float64Array(candidates.length);
  const qTerms = queryTermSet(queryText);
  if (!qTerms.size) return { coverage, proximity };
  const statements = getRerankCandidateIndex(candidates).normalizedStatements();
  for (let i = 0; i < candidates.length; i += 1) {
    const measured = measureCoverageAndProximity(statements[i]!, qTerms);
    coverage[i] = measured.coverage;
    proximity[i] = measured.proximity;
  }
  return { coverage, proximity };
}

/**
 * Reward candidates that cover more distinct non-stopword query terms and keep them close together.
 */
export const queryCoverageScoreOperator: ComputeOperator<RerankContext> = (
  inputs,
  context,
  params,
) => {
  const base = inputScored(inputs, context.candidates);
  if (context.candidates.length < 2) return base;
  const qTerms = queryTermSet(context.queryText);
  if (!qTerms.size) return base;

  const coverageWeight = numParam(params, "coverageWeight", 0.4);
  const proximityWeight = numParam(params, "proximityWeight", 0.1);
  if (coverageWeight === 0 && proximityWeight === 0) return base;

  const statements = getRerankCandidateIndex(context.candidates).normalizedStatements();
  const idxById = new Map(context.candidates.map((candidate, idx) => [candidate.id, idx]));
  return base
    .map((entry) => {
      const idx = idxById.get(entry.id);
      const statement = idx === undefined ? "" : statements[idx]!;
      const { coverage, proximity } = measureCoverageAndProximity(statement, qTerms);
      const boost = coverageWeight * coverage + proximityWeight * proximity;
      return boost > 0 ? { id: entry.id, score: entry.score + boost } : entry;
    })
    .sort(compareScored);
};
