import type { MemoryRecord } from "../engine/types.ts";
import { searchPreview } from "./search-projection.ts";
import { renderTemporalEvidence } from "./temporal-evidence.ts";
import { contentText, type ContentPart } from "../providers/multimodal-content.ts";

export interface HttpMemoryRow {
  id: string;
  content: string;
  score: number;
  event_time: string | null;
  /** The HTTP API uses this alias for historical time. Storage time is separate. */
  created_at?: string;
  /** Actual storage creation; never used to invent historical context. */
  stored_at: string;
  raw_content: string;
}

export type HttpMultimodalMemoryRow = Omit<HttpMemoryRow, "content"> & {
  content: string | ContentPart[];
};

/** Map a retrieved record only: no ranking, embedding or persistence changes. */
export function projectHttpMemory(
  memory: MemoryRecord,
  query: string,
  score: number,
): HttpMemoryRow {
  const withdrawn = (memory.markers ?? []).some((marker) => marker.kind === "forget");
  const content = withdrawn ? searchPreview(memory) : memory.statement;
  return {
    id: memory.id,
    content: renderTemporalEvidence(content, memory.eventTime, query),
    score,
    event_time: memory.eventTime,
    ...(memory.eventTime ? { created_at: memory.eventTime } : {}),
    stored_at: memory.createdAt,
    raw_content: content,
  };
}

/** Return original media evidence, not the model-derived text used for retrieval. */
export function projectHttpMultimodalMemory(
  memory: MemoryRecord,
  query: string,
  score: number,
  parts: ContentPart[],
): HttpMultimodalMemoryRow {
  const base = projectHttpMemory(memory, query, score);
  if ((memory.markers ?? []).some((marker) => marker.kind === "forget")) return base;
  const text = contentText(parts);
  const rendered = renderTemporalEvidence(text, memory.eventTime, query);
  const prefix = rendered.slice(0, rendered.length - text.length).trimEnd();
  const content = structuredClone(parts);
  if (prefix) content.unshift({ type: "text", text: prefix });
  // raw_content stays the audit-original evidence; content carries the
  // presentation-time temporal prefix only.
  return { ...base, content, raw_content: JSON.stringify(parts) };
}
