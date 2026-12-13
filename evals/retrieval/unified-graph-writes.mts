import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { CONVERGED_RERANK_GRAPH } from "../../src/engine/operators/converged-rerank.ts";
import { feedbackGraph } from "../../src/engine/operators/evidence-feedback.ts";
import { PACKED_SMOOTH_KSENSITIVE_RERANK_GRAPH } from "../../src/engine/operators/smooth-ksensitive-rerank.ts";
import { createChannelTopologyGraph } from "../../src/engine/operators/channel-topology.ts";
import { createMatchStudyGraph } from "../../src/engine/operators/match-response.ts";
import {
  createUnifiedSearchGraph,
  DEFAULT_ENGINE_SEARCH_GRAPH,
} from "../../src/engine/search-compute-graph.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { sourceHttpMessageId } from "../../src/host/http/memory-http-protocol.ts";
import type { EmbeddingClient } from "../../src/providers/embedding-provider.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";

const embed = async (entries: string[]) =>
  entries.map((entry) => Array.from({ length: 384 }, (_, i) => Math.sin(i * 0.027 + entry.length)));
const embeddings: EmbeddingClient = {
  indexId: "write-fixture-384",
  model: "write-fixture",
  profile: "default",
  embed,
  embedDocuments: embed,
  embedQueries: embed,
};

const batches = Array.from({ length: 40 }, (_, batch) =>
  Array.from({ length: 4 }, (_, offset) => ({
    role: "user" as const,
    source_message_id: sourceHttpMessageId("write-run", batch * 4 + offset),
    content: "Espresso grinder inspection report. Unit " + (batch * 4 + offset),
  })),
);
const payloadBytes = batches
  .flat()
  .reduce((sum, message) => sum + Buffer.byteLength(message.content), 0);

function indexFootprint(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(
        `
      SELECT coalesce(sum(CASE WHEN name GLOB 'nmg_memory*fts*' THEN pgsize ELSE 0 END), 0) AS text,
        coalesce(sum(CASE WHEN name GLOB 'nmg_vec_idx_*' THEN pgsize ELSE 0 END), 0) AS vector
      FROM dbstat
    `,
      )
      .get();
  } finally {
    db.close();
  }
}

function truncateWal(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

async function measure(
  searchGraph: typeof DEFAULT_ENGINE_SEARCH_GRAPH,
  rerankGraph?: typeof DEFAULT_ENGINE_SEARCH_GRAPH,
) {
  const directory = mkdtempSync(join(tmpdir(), "nmg-retrieval-write-"));
  const path = join(directory, "store.sqlite");
  try {
    const backend = new SqliteMemoryBackend(path, LOCAL_MEMORY_NAMESPACE, true);
    try {
      backend.activateSnapshot();
      truncateWal(path);
      const baseBytes = statSync(path).size;
      const engine = new MemoryEngine(backend, () => "2026-01-01T00:00:00.000Z", {
        searchGraph,
        rerankGraph,
      });
      const service = new HttpMemoryService(engine, embeddings);
      const durations: number[] = [];
      // Keep the WAL from recycling frames during measurement.
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM nmg_memories").get();
        for (const [i, messages] of batches.entries()) {
          const start = performance.now();
          await service.rememberBatch("benchmark", "session", "write-" + i, messages);
          durations.push(performance.now() - start);
        }
      } finally {
        reader.close();
      }
      const walBytes = statSync(path + "-wal").size;
      truncateWal(path);
      return {
        graph: searchGraph.id,
        ...(rerankGraph ? { rerankGraph: rerankGraph.id } : {}),
        rows: batches.flat().length,
        payloadBytes,
        walBytes,
        databaseGrowthBytes: statSync(path).size - baseBytes,
        indexFootprintBytes: indexFootprint(path),
        walPerPayloadByte: walBytes / payloadBytes,
        p50Ms: percentileNearestRank(durations, 0.5),
        p95Ms: percentileNearestRank(durations, 0.95),
        p99Ms: percentileNearestRank(durations, 0.99),
      };
    } finally {
      await backend.close();
    }
  } finally {
    removeTempDirectory(directory);
  }
}

const output = process.argv[2];
if (!output) throw new Error("Expected an output JSON path");
const arms = [];
if (process.argv.includes("--feedback")) {
  const graph = createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: true });
  for (const recipe of [
    CONVERGED_RERANK_GRAPH,
    feedbackGraph(CONVERGED_RERANK_GRAPH, "evidence-feedback-v1"),
    feedbackGraph(CONVERGED_RERANK_GRAPH, "evidence-raw-v1", 0.5, false),
  ])
    arms.push(await measure(graph, recipe));
} else if (process.argv.includes("--converged")) {
  arms.push(
    await measure(createUnifiedSearchGraph("snapshot"), PACKED_SMOOTH_KSENSITIVE_RERANK_GRAPH),
  );
  arms.push(
    await measure(
      createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: true }),
      CONVERGED_RERANK_GRAPH,
    ),
  );
} else if (process.argv.includes("--standalone-match")) {
  const baseline = createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: true });
  const indexed = createUnifiedSearchGraph("snapshot", undefined, {
    channels: "match",
    termPostings: true,
    deferredNodes: true,
  });
  arms.push(await measure(baseline, createChannelTopologyGraph("b", "b")));
  arms.push(
    await measure(
      indexed,
      createMatchStudyGraph("index-turn", {
        standalone: true,
        matcher: "indexed",
        address: "turn",
      }),
    ),
  );
} else if (process.argv.includes("--match-study")) {
  const graph = createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: true });
  arms.push(await measure(graph, createChannelTopologyGraph("b", "b")));
  arms.push(
    await measure(
      graph,
      createMatchStudyGraph("saturation-turn", { transform: "saturated", address: "turn" }),
    ),
  );
  arms.push(
    await measure(
      graph,
      createMatchStudyGraph("literal-turn", { matcher: "literal", address: "turn" }),
    ),
  );
} else if (process.argv.includes("--channel-b-study")) {
  const graph = createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: true });
  arms.push(await measure(graph, createChannelTopologyGraph("b", "b")));
  arms.push(
    await measure(graph, createChannelTopologyGraph("b-no-rank", "b", { useRankNorm: false })),
  );
  arms.push(
    await measure(graph, createChannelTopologyGraph("b-properties", "b", { propertyMask: 3 })),
  );
} else {
  for (const graph of [
    DEFAULT_ENGINE_SEARCH_GRAPH,
    createUnifiedSearchGraph("shortlist"),
    createUnifiedSearchGraph("snapshot"),
  ]) {
    arms.push(await measure(graph));
  }
}
writeJsonAtomic(output, {
  scope:
    "HTTP service write path, 40 batches of four messages, deterministic embeddings and a pinned read snapshot. WAL-to-statement ratio excludes physical filesystem writes.",
  arms,
});
