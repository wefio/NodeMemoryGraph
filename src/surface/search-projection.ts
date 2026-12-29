import { focusedPreview, previewLimit } from "./search-preview.ts";
import { createHash } from "node:crypto";

import type {
  AssociativeInfoClass,
  TesseraHit,
  MemoryContext,
  MemorySearchResult,
} from "../engine/types.ts";
import type { SessionDisclosureLevel } from "../engine/session-active-graph.ts";
import { logicalChainCount, logicalChainNames } from "./chain-projection.ts";
import { projectEvidenceRecord } from "./evidence-projection.ts";
import { formatEvidenceParts } from "./emitters/text/evidence.ts";
import { isUserProfileRecord } from "../engine/user-profile.ts";

export const SEARCH_PREVIEW_CHARS = 320;

export function searchPreview(
  memory: MemorySearchResult["memory"],
  codePoints?: number,
  matchOrQuery?: readonly [number, number] | string,
): string {
  if ((memory.markers ?? []).some((marker) => marker.kind === "forget")) {
    return "[forget] (content withdrawn)";
  }
  const normalized = memory.statement.replace(/\s+/gu, " ").trim();
  if (codePoints === 0) return normalized;
  if (codePoints !== undefined) {
    return focusedPreview(normalized, codePoints, matchOrQuery);
  }
  if (normalized.length <= SEARCH_PREVIEW_CHARS) return normalized;
  return matchOrQuery
    ? focusedPreview(normalized, SEARCH_PREVIEW_CHARS, matchOrQuery)
    : `${normalized.slice(0, SEARCH_PREVIEW_CHARS - 1)}…`;
}

export interface CompactSearchCandidate {
  id: string;
  node: string;
  type: string;
  open: boolean;
  external: boolean;
  forgotten: boolean;
  preview: string;
  relativeScore?: number;
  actor?: MemorySearchResult["memory"]["sourceActor"];
  sessionId?: string;
  eventTime: string | null;
  writeSequence?: number;
  expiresAt: string | null;
  chains: string[];
  neighborhood?: MemorySearchResult["neighborhood"];
  followUp?: { hits: number; trials: number };
  associative?: true;
  previewComplete?: true;
  userProfile?: true;
}

export interface CompactAssociativeCue {
  id: string;
  node: string;
  infoClass: AssociativeInfoClass;
  hop: number;
  cue: string;
  previewComplete?: true;
}

export interface CompactSearchContext {
  query?: string;
  userProfile?: MemoryContext["userProfile"];
  neighborhoodAnchorId?: string;
  recallDisplayMode?: MemoryContext["recallDisplayMode"];
  candidates: CompactSearchCandidate[];
  associativeCues?: CompactAssociativeCue[];
  logicalChainCount: number;
  activeGraphId: string | null;
  deferredMemoryIds: string[];
  /** Tessera (bookmark) hits — file locations attached to memories, resolved to
   *  lines (or marked stale) by the service layer. */
  tesserae?: TesseraHit[];
  /** Retrieval health: present and `degraded: true` when results came back
   *  lexically despite a configured provider (cooldown, missing key, index
   *  not ready). Absent for callers that predate the field. */
  retrieval?: MemoryContext["retrieval"];
}

function isAssociativeCandidate(result: MemorySearchResult): boolean {
  return result.recallReason === "learned_route" && Boolean(result.path?.length);
}

function isPreviewComplete(
  memory: MemorySearchResult["memory"],
  preview: string,
  chains: readonly string[],
): boolean {
  if ((memory.markers ?? []).some((marker) => marker.kind === "forget") || chains.length > 0) {
    return false;
  }
  return preview === memory.statement.replace(/\s+/gu, " ").trim();
}

function compactContextFields(context: MemoryContext) {
  return {
    ...(context.query ? { query: context.query } : {}),
    ...(context.userProfile ? { userProfile: context.userProfile } : {}),
    ...(context.neighborhoodAnchorId ? { neighborhoodAnchorId: context.neighborhoodAnchorId } : {}),
    ...(context.recallDisplayMode ? { recallDisplayMode: context.recallDisplayMode } : {}),
    ...(context.tesserae && context.tesserae.length > 0 ? { tesserae: context.tesserae } : {}),
    // Degraded retrieval must survive projection — a silently healthy-looking
    // lexical surface is how a dead provider went unnoticed for weeks.
    ...(context.retrieval?.degraded
      ? {
          retrieval: {
            ...context.retrieval,
            reason: compactRetrievalReason(context.retrieval.reason),
          },
        }
      : {}),
  };
}

function candidateRelativeScore(score: number, maxScore: number): number | undefined {
  if (!(maxScore > 0) || !Number.isFinite(score) || score < 0) return undefined;
  return Number(Math.min(1, score / maxScore).toFixed(2));
}

function candidateActor(result: MemorySearchResult) {
  const actor = result.memory.sourceActor;
  return actor && actor !== "user" ? actor : undefined;
}

function candidateSessionId(result: MemorySearchResult): string | undefined {
  return (
    result.memory.sourceSessionId ||
    result.memory.sessionId ||
    result.evidence?.sessionId ||
    undefined
  );
}

function optionalCandidateAnnotations(
  result: MemorySearchResult,
  associative: boolean,
  previewComplete: boolean,
  userProfile: boolean,
) {
  return {
    ...(result.neighborhood ? { neighborhood: result.neighborhood } : {}),
    ...(result.followUp
      ? { followUp: { hits: result.followUp.hits, trials: result.followUp.trials } }
      : {}),
    ...(associative ? { associative: true as const } : {}),
    ...(previewComplete ? { previewComplete: true as const } : {}),
    ...(userProfile ? { userProfile: true as const } : {}),
  };
}

function compactSearchCandidate(
  context: MemoryContext,
  result: MemorySearchResult,
  mode: "projection" | "page" | "defer",
  maxScore: number,
): CompactSearchCandidate {
  const { memory } = result;
  const userProfile = isUserProfileRecord(memory);
  const preview =
    mode === "defer"
      ? searchPreview(memory, 0)
      : compactMemoryPreview(context, memory, userProfile, mode === "page");
  const chains = logicalChainNames(result);
  const associative = isAssociativeCandidate(result);
  const previewComplete = associative && isPreviewComplete(memory, preview, chains);
  const relativeScore = candidateRelativeScore(result.combinedScore, maxScore);
  const actor = candidateActor(result);
  const sessionId = candidateSessionId(result);
  const writeSequence = result.evidence?.writeSequence;
  const markers = memory.markers ?? [];
  return {
    id: memory.id,
    node: result.node.canonicalName,
    type: memory.memoryType,
    open: memory.resolution === "open" || memory.resolution === "reopened",
    external: markers.some((marker) => marker.kind === "external_source"),
    forgotten: markers.some((marker) => marker.kind === "forget"),
    preview,
    ...(relativeScore !== undefined ? { relativeScore } : {}),
    ...(actor ? { actor } : {}),
    ...(sessionId ? { sessionId } : {}),
    eventTime: memory.eventTime,
    ...(writeSequence !== undefined ? { writeSequence } : {}),
    expiresAt: memory.expiresAt ?? memory.validUntil,
    chains,
    ...optionalCandidateAnnotations(result, associative, previewComplete, userProfile),
  };
}

/** Agent-facing search projection. Exact records and evidence remain behind `nmg get`. */
export function compactSearchContext(
  context: MemoryContext,
  mode: "projection" | "page" | "defer" = "projection",
): CompactSearchContext {
  const maxScore = context.results.reduce(
    (maximum, { combinedScore }) =>
      Number.isFinite(combinedScore) ? Math.max(maximum, combinedScore) : maximum,
    0,
  );
  return {
    ...compactContextFields(context),
    candidates: context.results.map((result) =>
      compactSearchCandidate(context, result, mode, maxScore),
    ),
    ...(context.associativeCues?.length
      ? {
          associativeCues: context.associativeCues.map((item) => ({
            id: item.memoryId,
            node: item.nodeName,
            infoClass: item.infoClass,
            hop: item.hop,
            cue: item.cue,
            ...(item.previewComplete ? { previewComplete: true as const } : {}),
          })),
        }
      : {}),
    logicalChainCount: logicalChainCount(context),
    activeGraphId: context.activeGraph?.id ?? null,
    deferredMemoryIds: context.progressiveDisclosure?.deferredMemoryIds ?? [],
  };
}

function compactMemoryPreview(
  context: MemoryContext,
  memory: MemorySearchResult["memory"],
  userProfile: boolean,
  applyDensity: boolean,
): string {
  if (
    !userProfile &&
    context.recallDisplayMode === "full" &&
    !memory.markers.some(({ kind }) => kind === "forget")
  )
    return memory.statement.replace(/\s+/gu, " ").trim();
  const limit = context.searchPreviewCodePoints;
  const compact = applyDensity && context.searchPage?.compactMemoryIds.includes(memory.id);
  return searchPreview(
    memory,
    previewLimit(compact ? "compact" : "full", limit, userProfile),
    context.query,
  );
}

/** Admit cause codes, not arbitrary provider bodies, into model-facing metadata.
 * The original MemoryContext and daemon health retain the full diagnostic.
 */
export function compactRetrievalReason(reason?: string): string {
  if (reason === "automatic_recall_embedding_deadline") return reason;
  if (
    reason &&
    /^embedding_(?:unavailable|index_not_ready|index_missing_targets|http_[45]\d\d)$/u.test(reason)
  )
    return reason;
  const status = /^embedding server returned ([45]\d\d)(?::|$)/u.exec(reason ?? "");
  return status ? `embedding_http_${status[1]}` : "unknown";
}

/** Stable hash of the content that a particular disclosure depth will expose.
 * It lets the daemon own duplicate folding without owning host rendering. */
export function memoryDisclosureEntries(
  context: MemoryContext,
  disclosure: SessionDisclosureLevel,
): Array<{ memoryId: string; contentHash: string }> {
  return context.results.map((result) => {
    const visible =
      disclosure === "header"
        ? headerContent({
            node: result.node.canonicalName,
            type: result.memory.memoryType,
            preview: searchPreview(result.memory),
            eventTime: result.memory.eventTime,
            expiresAt: result.memory.expiresAt ?? result.memory.validUntil,
          })
        : disclosure === "exact"
          ? result.memory.statement
          : formatEvidenceParts(projectEvidenceRecord(result, { fullSources: true })).join("");
    return {
      memoryId: result.memory.id,
      contentHash: createHash("sha256").update(visible).digest("base64url"),
    };
  });
}

function headerContent(
  candidate: Pick<CompactSearchCandidate, "node" | "type" | "preview" | "eventTime" | "expiresAt">,
): string {
  return JSON.stringify([
    candidate.node,
    candidate.type,
    candidate.preview,
    candidate.eventTime,
    candidate.expiresAt,
  ]);
}

export function compactDisclosureEntries(
  context: CompactSearchContext,
): Array<{ memoryId: string; contentHash: string }> {
  return context.candidates.map((candidate) => ({
    memoryId: candidate.id,
    contentHash: createHash("sha256").update(headerContent(candidate)).digest("base64url"),
  }));
}
