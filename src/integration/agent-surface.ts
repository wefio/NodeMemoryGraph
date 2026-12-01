import type { BoardNoticeMetadata } from "../core/board-notifications.ts";
import type { MemoryContext, RememberResult, UserProfileEntry } from "../core/types.ts";
import type { AgentWorkStatus } from "../core/coordination-events.ts";
import {
  coordinationDirectoryViews,
  agentStatusViews,
  type CoordinationEventSummary,
} from "./coordination-state.ts";
import {
  DEFAULT_INFORMATION_OUTPUT_CHARACTERS,
  TEMPORARY_INFORMATION_LABEL,
  type AutomaticRecallEconomyLimit,
  type InformationView,
  type PreparedInformationOutput,
} from "../core/information-view.ts";
import { boardEntryView as boardBodyView } from "../core/board-entry-view.ts";
import { prepareInformationOutput } from "./information-output.ts";
import type { SessionActiveGraphSnapshot } from "../core/session-active-graph.ts";
import {
  DEFAULT_LOGICAL_CHAIN_MAX_CHARS,
  projectLogicalChains,
  projectTemporalChain,
} from "./chain-projection.ts";
import {
  displayExcerpt,
  evidenceRecordParts,
  isDefaultMemoryType,
  uniformEvidenceScope,
} from "./evidence-rendering.ts";
import { shortActiveGraphId } from "./memory-reference.ts";
import {
  type CompactAssociativeCue,
  compactRetrievalReason,
  compactSearchContext,
  type CompactSearchCandidate,
  type CompactSearchContext,
} from "./search-projection.ts";

export { SOURCE_EXCERPT_CHARS } from "./evidence-rendering.ts";

export interface SearchSurfaceOptions {
  preamble?: string;
  postamble?: string;
  emptyText?: string;
  includeGetHint?: boolean;
  memoryReferences?: Readonly<Record<string, string>>;
}

export interface EvidenceSurfaceOptions {
  preamble?: string;
  postamble?: string;
  emptyText?: string;
  missingMemoryIds?: string[];
  logicalChainMaxChars?: number;
}

export interface RememberSurfaceOptions {
  postamble?: string;
}

/** Explicit memory tools already have domain limits (retrieval, excerpts and
 * follow-up counts). Do not apply a second 8k cutoff to exact evidence or a
 * successful write acknowledgement. Context consumers use their own budget.
 */
function prepareMemorySurface(views: readonly InformationView[]): PreparedInformationOutput {
  return prepareInformationOutput(views, { maxCharacters: Number.MAX_SAFE_INTEGER });
}

export interface TaskBoardDirectoryEntry {
  taskId: string;
  entryCount: number;
  lastUpdatedAt: string;
}

export interface TaskBoardAgentEntry {
  sessions?: AgentWorkStatus["sessions"];
  id?: string;
  agentName: string;
  description?: string | null;
  capabilities?: string | null;
  lastSeenAt: string;
  activity?: AgentWorkStatus["activity"];
  statusNote?: string;
  tasks?: AgentWorkStatus["tasks"];
  taskCount?: number;
}

export interface TaskBoardSurfaceResult {
  action: string;
  entry?: TaskBoardSurfaceEntry;
  entries?: TaskBoardSurfaceEntry[];
  previews?: TaskBoardSurfacePreview[];
  nextCursor?: string | null;
  agents?: TaskBoardAgentEntry[];
  events?: CoordinationEventSummary[];
}

export interface TaskBoardSurfaceEntry extends BoardNoticeMetadata {
  id?: string;
  taskId?: string;
  to?: string | null;
  serialState?: string | null;
  kind?: string;
  status?: string;
  agentId?: string;
  content?: string;
  eventId?: string;
  eventRevision?: number;
  eventNotice?: boolean;
  claimedBy?: string | null;
  ackedBy?: string[];
  deliveredBy?: string | null;
  deliverableDigest?: string | null;
  verdict?: string | null;
  judgedBy?: string | null;
}

export interface TaskBoardSurfacePreview {
  id?: string;
  serialState?: string | null;
  taskId?: string;
  kind?: string;
  status?: string;
  agentId?: string;
  to?: string | null;
  claimedBy?: string | null;
  ackCount?: number;
  deliveredBy?: string | null;
  deliverableDigest?: string | null;
  verdict?: string | null;
  judgedBy?: string | null;
  createdAt?: string;
  resolvedAt?: string | null;
  preview?: string;
}

export interface TaskBoardSurfaceOptions {
  taskId: string;
  directory?: TaskBoardDirectoryEntry[];
  emptyText?: string;
  includeConventions?: boolean;
  maxCharacters?: number;
}

/** Typed preparation is shared by ordinary tools and programmatic consumers.
 * Only the active frame's admitted temporary items belong on this surface.
 */
export interface SessionActiveGraphSurfaceOptions {
  /** Fallback text when explicit reads find no active AG items; omit for automatic prompt injection. */
  emptyText?: string;
  /** Per-turn dedicated state preparation can exclude it from mixed materials. */
  includeWorkingState?: boolean;
  /** Automatic continuity only; explicit reads retain historical observations. */
  contextTurn?: number;
}

export function prepareSessionActiveGraphSurface(
  snapshot: SessionActiveGraphSnapshot | null,
  maxCharacters = DEFAULT_INFORMATION_OUTPUT_CHARACTERS,
  options: SessionActiveGraphSurfaceOptions = {},
): PreparedInformationOutput {
  const views = (snapshot?.items ?? [])
    .filter((item) => sessionActiveGraphItemVisible(snapshot!, item, options))
    .map((item) => agItemView(snapshot!.sessionId, item));
  if (views.length === 0 && options.emptyText) views.push({ body: options.emptyText });
  return prepareInformationOutput(views, { maxCharacters });
}

function sessionActiveGraphItemVisible(
  snapshot: SessionActiveGraphSnapshot,
  item: SessionActiveGraphSnapshot["items"][number],
  options: SessionActiveGraphSurfaceOptions,
): boolean {
  if (!snapshot.temporaryProjectionActive && item.kind !== "working_state") return false;
  if (options.includeWorkingState === false && item.kind === "working_state") return false;
  if (!item.temporary || item.kind === "semantic_memory") return false;
  if (item.taskFrameId !== snapshot.activeTaskFrameId) return false;
  return currentContextObservation(item, options.contextTurn);
}

function agItemView(
  sessionId: string,
  item: SessionActiveGraphSnapshot["items"][number],
): InformationView {
  return {
    purpose: agInformationPurpose(item),
    source: {
      kind: "ag",
      sessionId,
      taskFrameId: item.taskFrameId,
      itemId: item.id,
    },
    body: item.statement,
    requiredLabels:
      item.kind === "reasoning_artifact"
        ? [TEMPORARY_INFORMATION_LABEL, "[hypothesis]"]
        : [TEMPORARY_INFORMATION_LABEL],
  };
}

function currentContextObservation(
  item: SessionActiveGraphSnapshot["items"][number],
  turn: number | undefined,
): boolean {
  if (turn === undefined || !["tool_observation", "board_projection"].includes(item.kind))
    return true;
  return (
    item.observedTurn !== undefined && item.observedTurn <= turn && item.observedTurn >= turn - 1
  );
}

function agInformationPurpose(
  item: SessionActiveGraphSnapshot["items"][number],
): InformationView["purpose"] {
  if (item.kind === "working_state") return "state";
  if (item.kind === "reasoning_artifact") return "reasoning";
  return item.sourceKind === "tool_error" ? "diagnostic" : "material";
}

/** Compatibility text interface; preparing text never commits disclosure. */
export function renderSessionActiveGraphSurface(
  snapshot: SessionActiveGraphSnapshot | null,
  maxCharacters = 8_000,
  options: SessionActiveGraphSurfaceOptions = {},
): string {
  return prepareSessionActiveGraphSurface(snapshot, maxCharacters, options).text;
}

function temporalLabels(candidate: CompactSearchCandidate, inlineEvent: boolean): string[] {
  const day = (value: string | null | undefined): string | null =>
    value ? value.slice(0, 10) : null;
  const labels: string[] = [];
  const event = day(candidate.eventTime);
  if (inlineEvent && event) labels.push(`time=${event}`);
  const expires = day(candidate.expiresAt);
  if (expires) labels.push(`expires=${expires}`);
  return labels;
}

/**
 * Host-neutral default rendering for the progressive search surface. Adapters
 * may supply host prompt copy, but candidate fields, redaction, chain labels,
 * and next-step placement stay identical across hosts.
 */
export function renderSearchSurface(
  context: MemoryContext,
  options: SearchSurfaceOptions = {},
): string {
  return prepareSearchSurface(context, options).text;
}

export function renderUserProfile(entries: readonly UserProfileEntry[]): string {
  if (!entries.length) return "User profile has no current entries.";
  const groups = [
    { title: "Preferences", type: "preference" },
    { title: "Constraints", type: "constraint" },
  ];
  const sections = groups.flatMap(({ title, type }) => {
    const rows = entries
      .filter(({ memoryType }) => memoryType === type)
      .map(({ statement, memoryId }) => `- ${statement}\n  memory=${memoryId}`);
    return rows.length ? [`${title}\n${rows.join("\n")}`] : [];
  });
  return [
    "User profile",
    ...sections,
    "Use get with an entry's memory ID to read its original evidence.",
  ].join("\n\n");
}

export function prepareSearchSurface(
  context: MemoryContext,
  options: SearchSurfaceOptions = {},
): PreparedInformationOutput {
  return prepareCompactSearchSurface(compactSearchContext(context), {
    ...options,
    memoryReferences: context.memoryReferences ?? options.memoryReferences,
  });
}

/** Render only the already-filtered Agent-facing candidate DTO. Storage tiers,
 * scores, QPP internals, timings and token estimates never cross this boundary. */
export function renderCompactSearchSurface(
  context: CompactSearchContext,
  options: SearchSurfaceOptions = {},
): string {
  return prepareCompactSearchSurface(context, options).text;
}

export function prepareCompactSearchSurface(
  context: CompactSearchContext,
  options: SearchSurfaceOptions = {},
): PreparedInformationOutput {
  const retrievalNote = degradedRetrievalNote(context.retrieval);
  const bookmarks = (context.tesserae ?? []).map(bookmarkInformationView);
  const cueViews = prepareAssociativeCueViews(context, options.memoryReferences);
  if (context.candidates.length + bookmarks.length + cueViews.length === 0) {
    return prepareMemorySurface([
      { purpose: "diagnostic", body: retrievalNote },
      {
        purpose: "diagnostic",
        body:
          context.neighborhoodAnchorId && options.emptyText !== ""
            ? "No readable neighbors for this memory."
            : (options.emptyText ?? "No matching NMG memory found."),
      },
    ]);
  }
  const timeline = projectTemporalChain(context.candidates);
  return prepareMemorySurface([
    { purpose: "guidance", body: options.preamble ?? "" },
    {
      purpose: "diagnostic",
      body: context.neighborhoodAnchorId ? `Neighborhood of ${context.neighborhoodAnchorId}` : "",
    },
    { purpose: "diagnostic", body: retrievalNote },
    ...context.candidates.map((candidate) =>
      candidateInformationView(candidate, context.activeGraphId, options.memoryReferences, {
        searchPage: true,
        timeLabel: timeline.labels.get(candidate.id),
      }),
    ),
    { purpose: "material", body: timeline.text },
    ...bookmarks,
    ...cueViews,
    {
      purpose: "guidance",
      body:
        context.logicalChainCount > 0
          ? `logical_chains=${context.logicalChainCount}` +
            (options.includeGetHint === false
              ? ""
              : "; use nmg_get for compact chain structure with exact evidence.")
          : "",
    },
    {
      purpose: "diagnostic",
      body: context.activeGraphId
        ? `activeGraphId=${shortActiveGraphId(context.activeGraphId)}`
        : "",
    },
    { purpose: "guidance", body: options.postamble ?? "" },
  ]);
}

interface CandidatePresentation {
  economical?: boolean;
  searchPage?: boolean;
  timeLabel?: string;
}

function candidateInformationView(
  candidate: CompactSearchCandidate,
  activeGraphId: string | null | undefined,
  references: SearchSurfaceOptions["memoryReferences"],
  presentation: CandidatePresentation,
): InformationView {
  return {
    purpose: "material",
    source: { kind: "memory", memoryId: candidate.id, activeGraphId: activeGraphId ?? undefined },
    body: searchCandidateLine(candidate, activeGraphId ? references : undefined, presentation),
    preview: true,
  };
}

function prepareAssociativeCueViews(
  context: CompactSearchContext,
  references: SearchSurfaceOptions["memoryReferences"],
): InformationView[] {
  const cues = context.associativeCues;
  if (!cues?.length) return [];
  return [
    { purpose: "guidance", body: "Associative cues (on-demand via nmg_get):" },
    ...cues.map((cue) => associativeCueInformationView(cue, context.activeGraphId, references)),
  ];
}

function associativeCueInformationView(
  cue: CompactAssociativeCue,
  activeGraphId: string | null | undefined,
  references: SearchSurfaceOptions["memoryReferences"],
): InformationView {
  const key =
    activeGraphId && references && Object.hasOwn(references, cue.id) ? references[cue.id]! : cue.id;
  return {
    purpose: "material",
    source: { kind: "memory", memoryId: cue.id, activeGraphId: activeGraphId ?? undefined },
    body: `- [assoc:${cue.infoClass}] \`${key}\` ${cue.cue}`,
    preview: true,
  };
}

function bookmarkInformationView(
  tessera: NonNullable<CompactSearchContext["tesserae"]>[number],
): InformationView {
  const position = tessera.stale ? "(stale)" : tessera.line ? `:${tessera.line}` : "";
  return {
    purpose: "material",
    preview: true,
    body: `- tessera=${tessera.path}${position}; label=${tessera.label || "(bookmark)"}`,
  };
}

function searchCandidateLine(
  candidate: CompactSearchCandidate,
  references: SearchSurfaceOptions["memoryReferences"],
  presentation: CandidatePresentation,
): string {
  const key = searchMemoryReference(candidate, references);
  const flags = [
    candidate.userProfile ? "[profile]" : "",
    candidate.associative
      ? "[assoc]"
      : candidate.neighborhood
        ? `[${candidate.neighborhood.replaceAll("_", " ")}]`
        : "",
    presentation.timeLabel ? `[${presentation.timeLabel}]` : "",
    !presentation.searchPage && candidate.external ? "[external]" : "",
    candidate.open ? "[open]" : "",
    !presentation.economical && !isDefaultMemoryType(candidate.type) ? `[${candidate.type}]` : "",
  ].filter(Boolean);
  const meta = [
    ...temporalLabels(candidate, !presentation.searchPage),
    ...(candidate.chains.length > 0 ? [`chains=${candidate.chains.join(",")}`] : []),
  ];
  const prefix = [
    ...flags,
    `\`${key}\``,
    ...(meta.length > 0 ? [`(${meta.join("; ")})`] : []),
  ].join(" ");
  return `- ${prefix} ${candidate.preview}`;
}

/** Independent admitted candidate/bookmark rows for automatic context. Labels
 * and reference scope travel with each row even if neighbouring rows are omitted.
 */
export function searchInformationViews(context: MemoryContext): InformationView[] {
  return compactSearchInformationViews(compactSearchContext(context), context.memoryReferences);
}

export function compactSearchInformationViews(
  compact: CompactSearchContext,
  references?: SearchSurfaceOptions["memoryReferences"],
  economyLimit: AutomaticRecallEconomyLimit = 5,
): InformationView[] {
  const labels = [
    "[candidate preview; not exact evidence]",
    compact.activeGraphId ? `activeGraphId=${shortActiveGraphId(compact.activeGraphId)}` : "",
  ].filter(Boolean);
  const economical = compact.recallDisplayMode !== "full";
  const views: InformationView[] = compact.candidates.map((candidate) => ({
    ...candidateInformationView(
      economical ? { ...candidate, preview: shortenRecallPreview(candidate.preview) } : candidate,
      compact.activeGraphId,
      references,
      { economical },
    ),
    requiredLabels: labels,
    automaticRecall: economical ? economyLimit : "full",
  }));
  for (const tessera of compact.tesserae ?? []) {
    views.push({
      ...bookmarkInformationView(tessera),
      requiredLabels: ["[bookmark; not exact evidence]"],
    });
  }
  for (const cue of compact.associativeCues ?? []) {
    views.push({
      ...associativeCueInformationView(cue, compact.activeGraphId, references),
      requiredLabels: labels,
      automaticRecall: economical ? economyLimit : "full",
    });
  }
  const retrievalNote = degradedRetrievalNote(compact.retrieval);
  if (views.length === 0)
    views.push({ purpose: "diagnostic", body: "No matching NMG memory found." });
  if (retrievalNote) views.unshift({ purpose: "diagnostic", body: retrievalNote });
  return views;
}

function shortenRecallPreview(text: string): string {
  const characters = Array.from(text);
  return characters.length <= 160 ? text : characters.slice(0, 159).join("") + "…";
}

/** One automatic context budget includes host notices and follow-up guidance.
 * Preparation supplies source-bound candidates, never a delivery receipt.
 */
export function prepareAutomaticRecallSurface(
  context: CompactSearchContext,
  options: {
    preamble?: string;
    postamble?: string;
    maxCharacters?: number;
    economyLimit?: AutomaticRecallEconomyLimit;
  } = {},
): PreparedInformationOutput {
  return prepareInformationOutput(
    [
      { purpose: "diagnostic", body: options.preamble ?? "" },
      ...compactSearchInformationViews(context, undefined, options.economyLimit),
      {
        purpose: "guidance",
        body:
          context.logicalChainCount > 0
            ? `logical_chains=${context.logicalChainCount}; use nmg_get for exact evidence.`
            : "",
      },
      { purpose: "guidance", body: options.postamble ?? "" },
    ],
    { format: "context", maxCharacters: options.maxCharacters },
  );
}

function searchMemoryReference(
  candidate: CompactSearchCandidate,
  references: SearchSurfaceOptions["memoryReferences"],
): string {
  return !candidate.forgotten && references && Object.hasOwn(references, candidate.id)
    ? references[candidate.id]!
    : candidate.id;
}

function degradedRetrievalNote(retrieval: CompactSearchContext["retrieval"]): string {
  if (!retrieval?.degraded) return "";
  return `[degraded retrieval: mode=${retrieval.mode}; reason=${compactRetrievalReason(retrieval.reason)}] — results are lexical-only; vector ranking is unavailable.`;
}

/** Exact-evidence surface. Statements are emitted once; logical structure has
 * an independent budget and refers to stable local labels. */
export function renderEvidenceSurface(
  context: MemoryContext,
  options: EvidenceSurfaceOptions = {},
): string {
  return prepareEvidence(context, options, true).text;
}

export function prepareEvidenceSurface(
  context: MemoryContext,
  options: EvidenceSurfaceOptions = {},
): PreparedInformationOutput {
  return prepareEvidence(context, options);
}

function prepareEvidence(
  context: MemoryContext,
  options: EvidenceSurfaceOptions,
  standalonePage = false,
): PreparedInformationOutput {
  const pageScope = standalonePage ? uniformEvidenceScope(context.results) : undefined;
  const chains = projectLogicalChains(
    context,
    options.logicalChainMaxChars ?? DEFAULT_LOGICAL_CHAIN_MAX_CHARS,
  );
  const records = context.results.map((result) => {
    const { memory } = result;
    const { parts, withdrawn } = evidenceRecordParts(result, {
      chainLabel: chains.labels.get(memory.id),
      pageScope,
      fullSources: standalonePage,
    });
    return {
      purpose: "material" as const,
      source: {
        kind: "memory" as const,
        memoryId: memory.id,
        activeGraphId: context.activeGraph?.id,
      },
      body: parts.join(""),
      preview: withdrawn,
    };
  });
  const missing = options.missingMemoryIds?.length
    ? `MISSING: ${options.missingMemoryIds.join(", ")}`
    : "";
  const views: InformationView[] = [
    { purpose: "guidance", body: options.preamble ?? "" },
    { purpose: "guidance", body: pageScope ? `scope=${pageScope}` : "" },
    ...records,
    { purpose: "diagnostic", body: missing },
    { purpose: "material", body: chains.text },
    { purpose: "guidance", body: options.postamble ?? "" },
  ];
  if (!views.some((view) => view.body))
    views.push({ purpose: "diagnostic", body: options.emptyText || "No active memory found." });
  return prepareMemorySurface(views);
}

/** Default follow-up guidance after a durable save. The model remains the
 * semantic judge; NMG only exposes bounded candidates. */
export function renderRememberSurface(
  result: Pick<RememberResult, "memory" | "duplicates" | "supersedeCandidates">,
  options: RememberSurfaceOptions = {},
): string {
  return prepareRememberSurface(result, options).text;
}

/** The write owner has already completed the operation. Its acknowledgement
 * has no memory disclosure source. Each multi-record candidate block keeps its
 * caveat and follow-up together; it cannot acknowledge any one exact record.
 */
export function prepareRememberSurface(
  result: Pick<RememberResult, "memory" | "duplicates" | "supersedeCandidates">,
  options: RememberSurfaceOptions = {},
): PreparedInformationOutput {
  const memoryId = result.memory?.id;
  const views: InformationView[] = [
    { purpose: "diagnostic", body: `Saved${memoryId ? ` ${memoryId}` : " memory"}.` },
  ];
  const supersede = (result.supersedeCandidates ?? []).slice(0, 3);
  if (supersede.length > 0 && memoryId) {
    views.push({
      purpose: "guidance",
      preview: true,
      body: [
        "NMG found possible older values. Similarity is only a candidate signal; decide semantically.",
        ...supersede.map(
          (candidate) => `- ${candidate.memoryId}: ${displayExcerpt(candidate.statement, 180)}`,
        ),
        "If exactly one candidate is genuinely replaced in the same scope, call nmg_remember again with action=supersede, newMemoryId, supersededMemoryId, and a short reason. Otherwise do nothing.",
      ].join("\n"),
    });
  }
  const duplicates = (result.duplicates ?? []).filter(
    (candidate) => candidate.memoryId !== memoryId,
  );
  if (duplicates.length > 0) {
    views.push({
      purpose: "guidance",
      preview: true,
      body: [
        "Possible semantic neighbours were retained as distinct nodes:",
        ...duplicates
          .slice(0, 3)
          .map(
            (candidate) => `- ${candidate.memoryId}: ${displayExcerpt(candidate.statement, 180)}`,
          ),
        "Only if a relationship is useful, call nmg_remember again with action=relate, newMemoryId, relatedMemoryId, and relationJudgement. Similarity alone is not identity; otherwise do nothing.",
      ].join("\n"),
    });
  }
  views.push({ purpose: "diagnostic", body: options.postamble ?? "" });
  return prepareMemorySurface(views);
}

export const TASK_BOARD_CONVENTIONS =
  "Board conventions (on use): entries may carry memory=<id> references to LTG records — readers expand them with nmg_get; open entries can be claimed by one Agent (lease-based, expired claims return to the pool) and released; a claim ends in a deliverable — the holder records it with action=deliver (digest, optional ref/summary) and a *different* agent records the ruling with action=judge (accepted|rejected|undecidable, reason required), because a self-report is not an acceptance; resolve a request once it is answered — a resolved entry is closed and must not be replied to (reopen only with new substance); keep entries concise and temporary; taskId is the only channel boundary (no DMs, mentions, groups, or pinning).";

/** Host-neutral information preparation. Native envelopes remain adapter-owned. */
export function prepareTaskBoardSurface(
  result: TaskBoardSurfaceResult,
  options: TaskBoardSurfaceOptions,
): PreparedInformationOutput {
  if (result.action === "discover") {
    return prepareInformationOutput(discoveryViews(result.agents ?? []), options);
  }
  const views = [
    ...boardDirectoryViews(options.directory ?? []),
    ...coordinationDirectoryViews(result.events ?? []),
    ...boardItemViews(result, options),
  ];
  const cursor =
    (result.action === "read" || result.action === "readPreviews") && result.nextCursor
      ? { body: `nextCursor=${result.nextCursor}` }
      : null;
  if (cursor) views.push(cursor);
  views.push({ body: "Temporary coordination only." });
  if (options.includeConventions === true) views.push({ body: TASK_BOARD_CONVENTIONS });
  const output = prepareInformationOutput(views, options);
  // The transport cursor is not a promise that every fetched entry was shown.
  if (cursor && output.omitted.some((view) => view.requiredLabels?.length)) {
    return prepareInformationOutput(
      views.filter((view) => view !== cursor),
      options,
    );
  }
  return output;
}

/** Compatibility text interface used by ordinary tools on every host. */
export function renderTaskBoardSurface(
  result: TaskBoardSurfaceResult,
  options: TaskBoardSurfaceOptions,
): string {
  return prepareTaskBoardSurface(result, options).text;
}

function discoveryViews(agents: readonly TaskBoardAgentEntry[]): InformationView[] {
  if (agents.length === 0)
    return [{ body: "No online NMG agents match the requested capability." }];
  return [
    { body: "Online NMG agents:" },
    ...agents.flatMap((agent) => [
      {
        body: `- ${agent.agentName}${agent.description ? ` — ${agent.description}` : ""}${agent.capabilities ? ` capabilities=${agent.capabilities}` : ""} (id=${agent.id ?? agent.agentName}; lastSeen=${agent.lastSeenAt})`,
      },
      ...(agent.id && agent.activity
        ? agentStatusViews({
            agentId: agent.id,
            activity: agent.activity,
            statusNote: agent.statusNote ?? "",
            tasks: agent.tasks ?? [],
            taskCount: agent.taskCount ?? 0,
            sessions: agent.sessions,
          })
        : []),
    ]),
    {
      body: "Use nmg_board action=put with to=<agent name> for directed delivery.",
    },
  ];
}

function boardDirectoryViews(directory: readonly TaskBoardDirectoryEntry[]): InformationView[] {
  if (directory.length === 0) return [];
  return [
    { body: "Active named channels (world channel lobby):" },
    ...directory.map((board) => ({
      body: `- ${board.taskId} (${board.entryCount} open · updated ${board.lastUpdatedAt.slice(0, 10)})`,
    })),
  ];
}

function boardItemViews(
  result: TaskBoardSurfaceResult,
  options: TaskBoardSurfaceOptions,
): InformationView[] {
  const views: InformationView[] = [];
  if (result.action === "readPreviews") {
    const previews = result.previews ?? [];
    if (previews.length > 0) {
      views.push({
        body: "Compact view (use action=read for bodies / nmg_get for pointers):",
      });
      views.push(...previews.map((entry) => boardEntryView(entry, options.taskId, true)));
      return views;
    }
  } else {
    if (result.action === "readInbox") views.push({ body: "Actionable for me:" });
    const entries = result.entries ?? (result.entry ? [result.entry] : []);
    if (entries.length > 0) {
      views.push(...entries.map((entry) => boardEntryView(entry, options.taskId, false)));
      return views;
    }
  }
  views.push({
    body: options.emptyText ?? `Task board ${options.taskId} has no matching entries.`,
  });
  return views;
}

function boardEntryView(
  entry: TaskBoardSurfaceEntry & TaskBoardSurfacePreview,
  taskId: string,
  previewOnly: boolean,
): InformationView {
  const channel = entry.taskId ?? taskId;
  const content = String(previewOnly ? (entry.preview ?? "") : (entry.content ?? ""));
  const body = boardBodyView(content, previewOnly ? 200 : 500);
  const preview = previewOnly || body !== content;
  return {
    source: entry.id ? { kind: "board", taskId: channel, entryId: entry.id } : undefined,
    body,
    requiredLabels: [boardEntryLabels(entry, taskId), ...(preview ? ["[preview]"] : [])],
    preview,
  };
}

function boardNotificationLabels(entry: TaskBoardSurfaceEntry): string {
  if (entry.notificationSourceId)
    return ` [${entry.invitation ? "invitation; subscribed" : "discussion"}; source=#${entry.notificationSourceId}; channel=${entry.notificationChannelId}; no claim required]`;
  return entry.notificationOrigin ? " [source; notification routed separately]" : "";
}

function boardEventLabels(entry: TaskBoardSurfaceEntry): string {
  return entry.eventId
    ? ` event=${entry.eventId}${entry.eventRevision ? ` r${entry.eventRevision}` : ""}${entry.eventNotice ? " [update; no claim required]" : ""}`
    : "";
}

function boardEntryLabels(
  entry: TaskBoardSurfaceEntry & TaskBoardSurfacePreview,
  taskId: string,
): string {
  const claim = entry.claimedBy ? ` [claimed by ${entry.claimedBy}]` : "";
  const event = boardEventLabels(entry) + boardNotificationLabels(entry);
  const ack = entry.ackedBy?.length
    ? ` (✅ acked by ${entry.ackedBy.join(", ")})`
    : entry.ackCount
      ? ` (✅ acked ${entry.ackCount})`
      : "";
  const channel = entry.taskId && entry.taskId !== taskId ? ` channel=${entry.taskId}` : "";
  const to = entry.to ? ` to=${entry.to}` : "";
  const serial = entry.serialState ? ` [${entry.serialState}]` : "";
  return `- ${String(entry.id ?? "?")} [${String(entry.kind ?? "entry")}/${String(entry.status ?? "open")}]${channel}${event}${to}${serial}${claim}${ack}${renderJudgement(entry)} ${String(entry.agentId ?? "unknown")}:`;
}

/** Artifact identity and independent verdict remain protected display content. */
function renderJudgement(entry: {
  deliveredBy?: string | null;
  deliverableDigest?: string | null;
  verdict?: string | null;
  judgedBy?: string | null;
}): string {
  const digest = entry.deliverableDigest ? ` ${entry.deliverableDigest}` : "";
  const delivered = entry.deliveredBy ? ` [delivered by ${entry.deliveredBy}${digest}]` : "";
  const judged = entry.verdict ? ` [verdict ${entry.verdict} by ${entry.judgedBy ?? "?"}]` : "";
  return `${delivered}${judged}`;
}
