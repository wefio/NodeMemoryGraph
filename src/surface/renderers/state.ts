import type { NmgStateResult } from "../../host/daemon/protocol.ts";
import { boardEntryView as boardBodyView } from "../../coordination/board/board-entry-view.ts";
import type { BoardNoticeMetadata } from "../../coordination/board/board-notifications.ts";
import type { AgentWorkStatus } from "../../coordination/board/coordination-events.ts";
import {
  DEFAULT_INFORMATION_OUTPUT_CHARACTERS,
  TEMPORARY_INFORMATION_LABEL,
  type InformationPurpose,
  type PreparedInformationOutput,
} from "../information-view.ts";
import type { SessionActiveGraphSnapshot } from "../../engine/session-active-graph.ts";
import {
  agentStatusRows,
  coordinationDirectoryRows,
  type CoordinationEventSummary,
} from "../../coordination/board/coordination-state.ts";
import { prepareInformationOutput } from "../information-output.ts";
import { textRow } from "../layout-engine.ts";
import type { BoardEntryPayload, SurfaceRow } from "../surface-frame.ts";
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
  return prepareInformationOutput(projectSessionActiveGraphRows(snapshot, options), {
    maxCharacters,
  });
}

export function projectSessionActiveGraphRows(
  snapshot: SessionActiveGraphSnapshot | null,
  options: SessionActiveGraphSurfaceOptions = {},
): SurfaceRow[] {
  const rows = (snapshot?.items ?? [])
    .filter((item) => sessionActiveGraphItemVisible(snapshot!, item, options))
    .map((item) => agItemRow(snapshot!.sessionId, item));
  if (!rows.length && options.emptyText) rows.push(boardText(options.emptyText));
  return rows;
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

function agItemRow(
  sessionId: string,
  item: SessionActiveGraphSnapshot["items"][number],
): SurfaceRow {
  return {
    kind: "ag_item",
    purpose: agInformationPurpose(item),
    source: {
      kind: "ag",
      sessionId,
      taskFrameId: item.taskFrameId,
      itemId: item.id,
    },
    payload: { statement: item.statement, itemKind: item.kind },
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
): InformationPurpose {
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
  return prepareInformationOutput(projectTaskBoardRows(result, options), options);
}

export function projectTaskBoardRows(
  result: TaskBoardSurfaceResult,
  options: TaskBoardSurfaceOptions,
): SurfaceRow[] {
  if (result.action === "discover") return discoveryRows(result.agents ?? []);
  const rows = [
    ...boardDirectoryRows(options.directory ?? []),
    ...coordinationDirectoryRows(result.events ?? []),
    ...boardItemRows(result, options),
  ];
  if (result.nextCursor && ["read", "readPreviews"].includes(result.action)) {
    rows.push({ ...boardText(`nextCursor=${result.nextCursor}`), completePageOnly: true });
  }
  rows.push(boardText("Temporary coordination only."));
  if (options.includeConventions === true) rows.push(boardText(TASK_BOARD_CONVENTIONS));
  return rows;
}

/** Compatibility text interface used by ordinary tools on every host. */
export function renderTaskBoardSurface(
  result: TaskBoardSurfaceResult,
  options: TaskBoardSurfaceOptions,
): string {
  return prepareTaskBoardSurface(result, options).text;
}

function boardText(text: string) {
  return { ...textRow("material", text), implicitPurpose: true as const };
}

function discoveryRows(agents: readonly TaskBoardAgentEntry[]): SurfaceRow[] {
  if (agents.length === 0)
    return [boardText("No online NMG agents match the requested capability.")];
  return [
    boardText("Online NMG agents:"),
    ...agents.flatMap((agent) => [
      boardText(
        `- ${agent.agentName}${agent.description ? ` — ${agent.description}` : ""}${agent.capabilities ? ` capabilities=${agent.capabilities}` : ""} (id=${agent.id ?? agent.agentName}; lastSeen=${agent.lastSeenAt})`,
      ),
      ...(agent.id && agent.activity
        ? agentStatusRows({
            agentId: agent.id,
            activity: agent.activity,
            statusNote: agent.statusNote ?? "",
            tasks: agent.tasks ?? [],
            taskCount: agent.taskCount ?? 0,
            sessions: agent.sessions,
          })
        : []),
    ]),
    boardText("Use nmg_board action=put with to=<agent name> for directed delivery."),
  ];
}

function boardDirectoryRows(directory: readonly TaskBoardDirectoryEntry[]): SurfaceRow[] {
  if (directory.length === 0) return [];
  return [
    boardText("Active named channels (world channel lobby):"),
    ...directory.map((board) =>
      boardText(
        `- ${board.taskId} (${board.entryCount} open · updated ${board.lastUpdatedAt.slice(0, 10)})`,
      ),
    ),
  ];
}

function boardItemRows(
  result: TaskBoardSurfaceResult,
  options: TaskBoardSurfaceOptions,
): SurfaceRow[] {
  const rows: SurfaceRow[] = [];
  if (result.action === "readPreviews") {
    const previews = result.previews ?? [];
    if (previews.length > 0) {
      rows.push(boardText("Compact view (use action=read for bodies / nmg_get for pointers):"));
      rows.push(...previews.map((entry) => boardEntryRow(entry, options.taskId, true)));
      return rows;
    }
  } else {
    if (result.action === "readInbox") rows.push(boardText("Actionable for me:"));
    const entries = result.entries ?? (result.entry ? [result.entry] : []);
    if (entries.length > 0) {
      rows.push(...entries.map((entry) => boardEntryRow(entry, options.taskId, false)));
      return rows;
    }
  }
  rows.push(
    boardText(options.emptyText ?? `Task board ${options.taskId} has no matching entries.`),
  );
  return rows;
}

function boardEntryRow(
  entry: TaskBoardSurfaceEntry & TaskBoardSurfacePreview,
  taskId: string,
  previewOnly: boolean,
): SurfaceRow {
  const original = String(previewOnly ? (entry.preview ?? "") : (entry.content ?? ""));
  const content = boardBodyView(original, previewOnly ? 200 : 500);
  const channel = entry.taskId ?? taskId;
  return {
    kind: "board_entry",
    purpose: "material",
    implicitPurpose: true,
    source: entry.id ? { kind: "board", taskId: channel, entryId: entry.id } : undefined,
    preview: previewOnly || content !== original,
    payload: projectBoardEntry(entry, channel, content),
    channelContext: taskId,
  };
}

function projectBoardEntry(
  entry: TaskBoardSurfaceEntry & TaskBoardSurfacePreview,
  taskId: string,
  content: string,
): BoardEntryPayload {
  return {
    id: entry.id,
    taskId,
    entryKind: entry.kind,
    content,
    status: entry.status,
    agentId: entry.agentId,
    to: entry.to,
    serialState: entry.serialState,
    claimedBy: entry.claimedBy,
    ackedBy: entry.ackedBy,
    ackCount: entry.ackCount,
    deliveredBy: entry.deliveredBy,
    deliverableDigest: entry.deliverableDigest,
    verdict: entry.verdict,
    judgedBy: entry.judgedBy,
    eventId: entry.eventId,
    eventRevision: entry.eventRevision,
    eventNotice: entry.eventNotice,
    notificationSourceId: entry.notificationSourceId,
    notificationChannelId: entry.notificationChannelId,
    notificationOrigin: entry.notificationOrigin,
    invitation: entry.invitation,
  };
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
