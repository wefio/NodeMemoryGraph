import { serializeScope } from "../engine/scope.ts";
import type { MemoryScope, MemorySearchResult } from "../engine/types.ts";

export const SOURCE_EXCERPT_CHARS = 320;

type EvidenceInput = Pick<MemorySearchResult, "memory" | "evidence"> &
  Partial<Pick<MemorySearchResult, "node" | "evidenceRecords" | "profileEvidence">>;

export interface EvidenceRowPayload {
  memoryId: string;
  statement: string;
  nodeName?: string;
  memoryType: string;
  truthStatus: string;
  eventTime: string | null;
  scope: MemoryScope;
  chainLabel?: string;
  open: boolean;
  withdrawn: boolean;
  external?: { source?: string; retrievedAt?: string };
  sources: readonly string[];
  profileEvidence?: readonly { evidenceId: string; profileMemoryIds: readonly string[] }[];
}

export interface RememberCandidatePreview {
  memoryId: string;
  preview: string;
}

export type RememberAckPayload =
  | { action: "saved"; memoryId?: string }
  | { action: "supersede" | "relate"; candidates: readonly RememberCandidatePreview[] };

/** A source disclosure excerpt is independent of the layout's available space. */
export function displayExcerpt(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}

export function uniformEvidenceScope(results: readonly MemorySearchResult[]): string | undefined {
  const first = results[0];
  if (!first || results.length < 2) return;
  const scope = serializeScope(first.memory.scope);
  if (scope !== "{}" && results.every((row) => serializeScope(row.memory.scope) === scope))
    return scope;
}

export function projectEvidenceRecord(
  result: EvidenceInput,
  options: { chainLabel?: string; fullSources?: boolean } = {},
): EvidenceRowPayload {
  const { memory, node, profileEvidence } = result;
  const withdrawn = memory.markers?.some((marker) => marker.kind === "forget") ?? false;
  const external = memory.markers?.find((marker) => marker.kind === "external_source");
  return {
    memoryId: memory.id,
    statement: withdrawn ? "[forget] (content withdrawn)" : memory.statement,
    nodeName: node?.canonicalName,
    memoryType: memory.memoryType,
    truthStatus: memory.truthStatus,
    eventTime: memory.eventTime,
    scope: memory.scope,
    chainLabel: options.chainLabel,
    open: memory.resolution === "open" || memory.resolution === "reopened",
    withdrawn,
    external: external ? externalEvidence(external.attributes) : undefined,
    sources: withdrawn ? [] : visibleSources(result, options.fullSources),
    profileEvidence: withdrawn
      ? undefined
      : profileEvidence?.map(({ evidenceId, profileMemoryIds }) => ({
          evidenceId,
          profileMemoryIds,
        })),
  };
}

function externalEvidence(attributes?: Record<string, unknown>): EvidenceRowPayload["external"] {
  if (!attributes?.source) return {};
  return {
    source: String(attributes.source),
    retrievedAt: String(attributes.retrievedAt ?? "unknown"),
  };
}

function visibleSources(
  { memory, evidence, evidenceRecords }: EvidenceInput,
  fullSources = false,
): string[] {
  const statement = memory.statement.trim();
  if (!fullSources) {
    return evidence.content.trim() === statement
      ? []
      : [displayExcerpt(evidence.content, SOURCE_EXCERPT_CHARS)];
  }
  const seen = new Set(["", statement]);
  const sources: string[] = [];
  for (const { content } of [evidence, ...(evidenceRecords ?? [])]) {
    const key = content.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(content);
  }
  return sources;
}
