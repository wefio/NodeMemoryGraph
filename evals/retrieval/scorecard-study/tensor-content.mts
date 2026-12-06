import { tokenizeForIncrementalBm25 } from "../../../src/engine/operators/incremental-bm25.ts";
import type { RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";
import { adjacentTurns } from "./neighborhood-input.mts";
import { structuredEventDay } from "./temporal-input.mts";

/** Sparse anonymous corpus features in memory-ID order. Queries never affect the vocabulary. */
export function tensorContent(
  pool: readonly RerankCandidate[],
  questions: readonly { id: string; query: string }[],
) {
  const ordered = [...pool].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
  const vocabulary = new Map<string, number>();
  const frequencies = ordered.map(({ statement }) => {
    const tf = new Map<number, number>();
    for (const term of tokenizeForIncrementalBm25(statement)) {
      const column = vocabulary.get(term) ?? vocabulary.size;
      vocabulary.set(term, column);
      tf.set(column, (tf.get(column) ?? 0) + 1);
    }
    return [...tf];
  });
  return {
    vocabularySize: vocabulary.size,
    frequencies,
    turn: adjacentTurns(ordered),
    ordinal: ordered.map((row) => row.turnOrdinal ?? null),
    statementCharacters: ordered.map(({ statement }) => statement.length),
    session: groupIds(ordered.map((row) => row.sessionId)),
    node: groupIds(ordered.map((row) => row.nodeId)),
    day: ordered.map((row) => structuredEventDay(row.eventTime)?.[0] ?? null),
    queries: questions.map(({ id, query }) => [
      id,
      [...new Set(tokenizeForIncrementalBm25(query))].map((term) => vocabulary.get(term) ?? -1),
    ]),
  };
}

function groupIds(values: readonly (string | null)[]) {
  const registry = new Map<string, number>();
  return values.map((value) => {
    if (!value) return -1;
    const index = registry.get(value) ?? registry.size;
    registry.set(value, index);
    return index;
  });
}
