import type { NmgStateResult } from "../../host/daemon/protocol.ts";
import { boardEntryView as boardBodyView } from "../../coordination/board/board-entry-view.ts";
import type { BoardNoticeMetadata } from "../../coordination/board/board-notifications.ts";
import type { AgentWorkStatus } from "../../coordination/board/coordination-events.ts";
import {
  DEFAULT_INFORMATION_OUTPUT_CHARACTERS,
  TEMPORARY_INFORMATION_LABEL,
  type InformationView,
  type PreparedInformationOutput,
} from "../information-view.ts";
import type { SessionActiveGraphSnapshot } from "../../engine/session-active-graph.ts";
import {
  agentStatusViews,
  coordinationDirectoryViews,
  type CoordinationEventSummary,
} from "../../coordination/board/coordination-state.ts";
import { prepareInformationOutput } from "../information-output.ts";
import type { LabCapabilityDescriptor } from "../lab-capabilities.ts";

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

/** Ordinary text is short; the native structured RPC envelope remains intact. */
export function renderLabOutput(result: unknown): string {
  const value = result as {
    action?: string;
    capability?: string;
    output?: unknown;
  } | null;
  if (
    value?.action === "invoke" &&
    value.capability === "working_state" &&
    typeof value.output === "string" &&
    ["updated", "unchanged", "cleared"].includes(value.output)
  )
    return value.output;
  if (value?.action === "list") {
    const catalog = result as { capabilities?: LabCapabilityDescriptor[] };
    return JSON.stringify(
      {
        ...catalog,
        capabilities: catalog.capabilities?.filter((item) => item.id !== "working_state"),
      },
      null,
      2,
    );
  }
  return JSON.stringify(result, null, 2) ?? "";
}

/** No parsing or rewriting old rendered text: prepared domain views and short acks only. */
export function renderStateOutput(result: NmgStateResult): string {
  if (result.information) return result.information.text;
  if (result.space === "ag") return renderLabOutput(result.result);
  return JSON.stringify(result.result, null, 2);
}
