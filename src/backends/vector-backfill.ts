import type { EmbeddingClient } from "../providers/embedding-provider.ts";
import { getRuntimeScheduler } from "../compute/runtime/scheduler.ts";
import type { MemoryVectorDocument, MemoryVectorIndex } from "./backend.ts";

/** Validate a complete vector batch before publishing it to the index. */
export async function saveEmbeddedDocuments(
  index: MemoryVectorIndex,
  client: Pick<EmbeddingClient, "indexId" | "embedDocuments" | "embedDocumentsForStorage">,
  documents: readonly MemoryVectorDocument[],
  signal: AbortSignal,
  background = false,
): Promise<void> {
  const texts = [...new Set(documents.map(({ text }) => text))];
  const options = { signal };
  const vectors = await (client.embedDocumentsForStorage?.(texts, options) ??
    client.embedDocuments(texts, options));
  signal.throwIfAborted();
  const save = () => {
    if (vectors.length !== texts.length) throw new Error("Invalid document vector batch");
    const byText = new Map(texts.map((text, i) => [text, vectors[i]!]));
    index.save(
      client.indexId,
      documents,
      documents.map(({ text }) => byText.get(text)!),
    );
  };
  const scheduler = getRuntimeScheduler();
  if (background) {
    await scheduler.runTask(save, {
      priority: "background",
      effect: "write",
      label: "http_vector_backfill_save",
      signal,
    });
  } else {
    scheduler.runCpuSlice(save);
  }
}
