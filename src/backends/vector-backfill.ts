import type { EmbeddingClient } from "../providers/embedding-provider.ts";
import { getRuntimeScheduler } from "../compute/runtime/scheduler.ts";
import type { MemoryVectorDocument, MemoryVectorIndex } from "./backend.ts";

function unitVector(vector: ArrayLike<number>): number[] | undefined {
  let norm2 = 0;
  for (let i = 0; i < vector.length; i++) norm2 += vector[i]! * vector[i]!;
  if (!Number.isFinite(norm2) || norm2 <= 1e-12) return undefined;
  const inv = 1 / Math.sqrt(norm2);
  const out = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! * inv;
  return out;
}

function blendUnitVectors(
  primary: ArrayLike<number>,
  context: ArrayLike<number>,
  weight: number,
): number[] {
  if (primary.length !== context.length || weight <= 0 || weight >= 1) return Array.from(primary);
  const pUnit = unitVector(primary);
  const cUnit = unitVector(context);
  if (!pUnit || !cUnit) return Array.from(primary);
  const mixed = pUnit.map((v, i) => (1 - weight) * v + weight * cUnit[i]!);
  return unitVector(mixed) ?? Array.from(primary);
}

/** Validate a complete vector batch before publishing it to the index. */
export async function saveEmbeddedDocuments(
  index: MemoryVectorIndex,
  client: Pick<EmbeddingClient, "indexId" | "embedDocuments" | "embedDocumentsForStorage">,
  documents: readonly MemoryVectorDocument[],
  signal: AbortSignal,
): Promise<void> {
  const unique = new Set<string>();
  for (const doc of documents) {
    unique.add(doc.text);
    if (doc.contextText) unique.add(doc.contextText);
  }
  const texts = [...unique];
  const options = { signal };
  const vectors = await (client.embedDocumentsForStorage?.(texts, options) ??
    client.embedDocuments(texts, options));
  signal.throwIfAborted();
  getRuntimeScheduler().runCpuSlice(() => {
    if (vectors.length !== texts.length) throw new Error("Invalid document vector batch");
    const byText = new Map(texts.map((text, i) => [text, vectors[i]!]));
    const resolved = documents.map((doc) => {
      const primary = byText.get(doc.text)!;
      if (!doc.contextText || !doc.contextWeight) return primary;
      const context = byText.get(doc.contextText);
      return context ? blendUnitVectors(primary, context, doc.contextWeight) : primary;
    });
    index.save(client.indexId, documents, resolved);
  });
}
