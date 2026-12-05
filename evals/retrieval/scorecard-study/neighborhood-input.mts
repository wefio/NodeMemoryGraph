import { tokenizeForIncrementalBm25 } from "../../../src/engine/operators/incremental-bm25.ts";
import type { RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";

type Turn = Pick<RerankCandidate, "sessionId" | "turnOrdinal">;

export function adjacentTurns(pool: readonly Turn[]): number[][] {
  const sessions = new Map<string, Map<number, number[]>>();
  pool.forEach(({ sessionId, turnOrdinal }, index) => {
    if (!sessionId || turnOrdinal == null || !Number.isSafeInteger(turnOrdinal)) return;
    const turns = sessions.get(sessionId) ?? new Map<number, number[]>();
    const occupants = turns.get(turnOrdinal) ?? [];
    occupants.push(index);
    turns.set(turnOrdinal, occupants);
    sessions.set(sessionId, turns);
  });
  return pool.map(({ sessionId, turnOrdinal }) => {
    if (!sessionId || turnOrdinal == null || !Number.isSafeInteger(turnOrdinal)) return [];
    const turns = sessions.get(sessionId);
    return [...(turns?.get(turnOrdinal - 1) ?? []), ...(turns?.get(turnOrdinal + 1) ?? [])];
  });
}

type Statement = { length: number; tf: ReadonlyMap<string, number> };
const statements = new Map<string, Statement>();

function statementTerms(text: string): Statement {
  const cached = statements.get(text);
  if (cached) return cached;
  const words = tokenizeForIncrementalBm25(text);
  const tf = new Map<string, number>();
  for (const word of words) tf.set(word, (tf.get(word) ?? 0) + 1);
  const result = { length: words.length, tf };
  statements.set(text, result);
  return result;
}

export function neighborhoodInput(query: string, pool: readonly RerankCandidate[]) {
  const terms = Array.from(new Set(tokenizeForIncrementalBm25(query)));
  const documents = pool.map(({ statement }) => statementTerms(statement));
  return {
    lengths: documents.map(({ length }) => length),
    frequencies: documents.map(({ tf }) => terms.map((term) => tf.get(term) ?? 0)),
    neighbors: adjacentTurns(pool),
  };
}

/** One dataset-local dictionary of anonymous statement term sets. */
export function createStatementCatalogue() {
  const words = new Map<string, number>();
  const statements = new Map<string, number>();
  const records: number[][] = [];
  return {
    records,
    register(pool: readonly Pick<RerankCandidate, "statement">[]) {
      return pool.map(({ statement }) => {
        const prior = statements.get(statement);
        if (prior !== undefined) return prior;
        const terms = Array.from(statementTerms(statement).tf.keys(), (term) => {
          const id = words.get(term) ?? words.size;
          words.set(term, id);
          return id;
        });
        const index = records.length;
        records.push(terms);
        statements.set(statement, index);
        return index;
      });
    },
  };
}
