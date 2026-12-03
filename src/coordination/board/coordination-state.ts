import type { CoordinationStatePort } from "./coordination-port.ts";
import { parseAgentActivity, type AgentSessionActivity } from "./agent-activity.ts";
import {
  coordinationNames,
  coordinationText,
  parseCoordinationMutation,
} from "./coordination-events.ts";
import type {
  AgentWorkStatus,
  CoordinationEvent,
  CoordinationEventChange,
} from "./coordination-events.ts";
import type {
  InformationPurpose,
  PreparedInformationOutput,
} from "../../surface/information-view.ts";
import { prepareInformationOutput } from "../../surface/information-output.ts";
import { textRow } from "../../surface/layout-engine.ts";
import type { SurfaceRow, SurfaceTextRow } from "../../surface/surface-frame.ts";
import { loadPrompts, renderDisclosure } from "../../surface/prompts/load.ts";

interface DiscussionNotice {
  content: string;
  notificationChannelId?: string;
  notificationSourceId?: string;
  invitation?: boolean;
}

export function projectDiscussionNotice(entry: DiscussionNotice): SurfaceTextRow {
  // Invitation bodies are validated at 3000 chars.
  const maximum = entry.invitation ? 4000 : 1600;
  const preview = entry.content.length > maximum;
  const text = renderDisclosure(loadPrompts().board_discussion_disclosure, {
    content: preview ? entry.content.slice(0, maximum) + "…" : entry.content,
    channelId: entry.notificationChannelId ?? "",
    enrollment: entry.invitation
      ? "Invitation: you and the organizer are subscribed to this channel; you may unsubscribe."
      : "Discussion notice; its direct/channel/event scopes remain independent.",
  });
  return {
    ...textRow("material", text),
    implicitPurpose: true,
    source:
      entry.notificationChannelId && entry.notificationSourceId
        ? {
            kind: "board",
            taskId: entry.notificationChannelId,
            entryId: entry.notificationSourceId,
          }
        : undefined,
    requiredLabels: [
      `[source channel=${entry.notificationChannelId ?? "?"} entry=${entry.notificationSourceId ?? "?"}]`,
      ...(preview ? ["[preview; read the original message for full content]"] : []),
    ],
    preview,
  };
}

export function renderDiscussionNotice(entry: DiscussionNotice): string {
  return prepareInformationOutput([projectDiscussionNotice(entry)]).text;
}

export function projectEventNotice(entry: { content: string; eventId?: string }): SurfaceTextRow {
  return textRow(
    "material",
    renderDisclosure(loadPrompts().board_event_update_disclosure, {
      content: entry.content,
      eventId: entry.eventId ?? "",
    }),
  );
}

export function renderEventNotice(entry: { content: string; eventId?: string }): string {
  return prepareInformationOutput([projectEventNotice(entry)], { maxCharacters: null }).text;
}

export const COORDINATION_READ_OPERATIONS = ["eventRead", "agentStatus", "agentActivity"] as const;
export const COORDINATION_WRITE_OPERATIONS = [
  "eventCreate",
  "eventUpdate",
  "eventSubscribe",
  "eventUnsubscribe",
  "eventDelete",
  "agentStatus",
  "agentActivity",
] as const;
export const COORDINATION_OPERATIONS: ReadonlySet<string> = new Set([
  ...COORDINATION_READ_OPERATIONS,
  ...COORDINATION_WRITE_OPERATIONS,
]);
export interface CoordinationEventSummary {
  id: string;
  title: string;
  status: CoordinationEvent["status"];
  revision: number;
  updatedAt: string;
  channelCount: number;
  activeEffects: number;
  collaboration?: CoordinationEvent["collaboration"];
}
export interface CoordinationStateResult {
  action:
    (typeof COORDINATION_READ_OPERATIONS)[number] | (typeof COORDINATION_WRITE_OPERATIONS)[number];
  event?: CoordinationEvent;
  events?: CoordinationEventSummary[];
  changes?: CoordinationEventChange[];
  historyOnly?: boolean;
  nextRevision?: number;
  nextOffset?: number;
  members?: Array<{ agentId: string; subscribed: boolean; associated: boolean }>;
  channelDetails?: Array<{ channelId: string; available: boolean }>;
  eventId?: string;
  subscribed?: boolean;
  deleted?: boolean;
  agentStatus?: AgentWorkStatus;
  agentActivity?: AgentSessionActivity;
}
export function coordinationSummary(event: CoordinationEvent): CoordinationEventSummary {
  return {
    id: event.id,
    title: event.title,
    status: event.status,
    revision: event.revision,
    updatedAt: event.updatedAt,
    channelCount: event.channels.length,
    activeEffects: event.effects.filter((effect) => effect.state === "active").length,
    ...(event.collaboration ? { collaboration: event.collaboration } : {}),
  };
}
function inputObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("event must be an object");
  return value as Record<string, unknown>;
}
function revision(value: unknown, minimum = 1): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum)
    throw new Error("event expectedRevision/afterRevision must be a safe integer");
  return Number(value);
}

/** One validation/dispatch owner for every native schema and CLI. */
export function executeCoordinationState(
  store: CoordinationStatePort,
  operation: string,
  params: Record<string, unknown>,
): CoordinationStateResult {
  const actor = coordinationText(params.agentId, "agentId", 200),
    data = inputObject(params.event);
  const id = () => coordinationText(params.eventId, "eventId", 200);
  if (operation === "agentActivity") {
    const session = coordinationText(params.sessionId, "sessionId", 200);
    return {
      action: operation,
      agentActivity:
        params.action === "write"
          ? store.reportAgentActivity(actor, session, parseAgentActivity(params.activity))
          : store.readAgentActivity(actor, session),
    };
  }
  if (operation === "agentStatus")
    return {
      action: operation,
      agentStatus:
        params.action === "write"
          ? store.setAgentStatusNote({
              agentId: actor,
              text: coordinationText(params.text, "status note", 500, true),
            })
          : store.getAgentWorkStatus(actor),
    };
  if (operation === "eventCreate")
    return {
      action: operation,
      event: store.createCoordinationEvent({
        agentId: actor,
        title: coordinationText(data.title, "event title", 200),
        summary: coordinationText(data.summary ?? "", "event summary", 3000, true),
        parentId:
          data.parentId === undefined
            ? undefined
            : coordinationText(data.parentId, "parentId", 200),
        participants: coordinationNames(data.participants, "participants"),
        resources: coordinationNames(data.resources, "resources"),
        dependencies: coordinationNames(data.dependencies, "dependencies"),
      }),
    };
  if (operation === "eventRead")
    return params.eventId === undefined
      ? listEvents(store, params, data)
      : {
          action: operation,
          historyOnly: data.historyOnly === true,
          ...store.readCoordinationEvent(id(), {
            afterRevision: data.afterRevision === undefined ? 0 : revision(data.afterRevision, 0),
            limit: typeof params.limit === "number" ? params.limit : undefined,
          }),
        };
  if (operation === "eventUpdate")
    return {
      action: operation,
      event: store.updateCoordinationEvent({
        eventId: id(),
        agentId: actor,
        expectedRevision: revision(data.expectedRevision),
        change: parseCoordinationMutation(data),
      }),
    };
  return subscriptionOrDelete(store, operation, id(), actor, data);
}
function listEvents(
  store: CoordinationStatePort,
  params: Record<string, unknown>,
  data: Record<string, unknown>,
): CoordinationStateResult {
  const offset = data.offset === undefined ? 0 : revision(data.offset, 0);
  const limit = Math.min(params.limit === undefined ? 20 : revision(params.limit), 200);
  const events = store
    .listCoordinationEvents({ includeEnded: params.includeResolved === true, limit, offset })
    .map(coordinationSummary);
  return {
    action: "eventRead",
    events,
    ...(events.length === limit ? { nextOffset: offset + events.length } : {}),
  };
}

function subscriptionOrDelete(
  store: CoordinationStatePort,
  operation: string,
  eventId: string,
  agentId: string,
  data: Record<string, unknown>,
): CoordinationStateResult {
  if (operation === "eventDelete") {
    store.deleteCoordinationEvent({
      eventId,
      agentId,
      expectedRevision: revision(data.expectedRevision),
    });
    return { action: operation, eventId, deleted: true };
  }
  if (operation === "eventSubscribe") store.subscribeCoordinationEvent({ eventId, agentId });
  else if (operation === "eventUnsubscribe")
    store.unsubscribeCoordinationEvent({ eventId, agentId });
  else throw new Error("Unknown coordination operation");
  return { action: operation, eventId, subscribed: operation === "eventSubscribe" };
}

type CoordinationText = Pick<SurfaceRow, "source" | "requiredLabels" | "preview"> & {
  text: string;
  purpose?: InformationPurpose;
};

function coordinationRow({ text, purpose, ...metadata }: CoordinationText): SurfaceRow {
  return {
    ...textRow(purpose ?? "material", text),
    ...metadata,
    implicitPurpose: purpose === undefined ? true : undefined,
  };
}

export function coordinationDirectoryRows(
  events: readonly CoordinationEventSummary[],
): SurfaceRow[] {
  if (!events.length) return [];
  const items: CoordinationText[] = [
    {
      text: "Event records (bounded list; ordinary world messages remain available; expand with state eventRead eventId):",
    },
    ...events.map((event) => ({
      source: {
        kind: "event" as const,
        eventId: event.id,
        revision: event.revision,
        part: "record" as const,
      },
      requiredLabels: [`event=${event.id} r${event.revision} [${event.status}]`],
      text: `${event.title}; channels=${event.channelCount}; activeEffects=${event.activeEffects}${phaseLabel(event.collaboration)}`,
    })),
  ];
  return items.map(coordinationRow);
}
export function agentStatusRows(status: AgentWorkStatus): SurfaceRow[] {
  const items: CoordinationText[] = [
    {
      source: { kind: "agent", agentId: status.agentId },
      requiredLabels: [`agent=${status.agentId} [${status.activity}] tasks=${status.taskCount}`],
      text:
        `${status.statusNote ? `Note: ${status.statusNote}\n` : ""}${status.tasks.map((task) => `${task.taskId} #${task.entryId}${task.eventId ? ` event=${task.eventId}` : ""}: ${task.summary}`).join("\n")}` ||
        "No registered active tasks.",
    },
    ...(status.sessions ?? []).map((session): CoordinationText => ({
      source: { kind: "agent", agentId: status.agentId, sessionId: session.sessionId },
      requiredLabels: [
        `agent=${status.agentId} session=${session.sessionId} processing=${session.state}`,
      ],
      text: JSON.stringify(session),
    })),
  ];
  return items.map(coordinationRow);
}
function eventDetailRows(result: CoordinationStateResult): SurfaceRow[] {
  const event = result.event;
  if (!event || result.historyOnly) return [];
  const items: CoordinationText[] = [
    {
      source: { kind: "event", eventId: event.id, revision: event.revision, part: "record" },
      requiredLabels: [`event=${event.id} r${event.revision} [${event.status}]`],
      text: JSON.stringify(event),
    },
    ...(result.members ?? []).map((member): CoordinationText => ({
      purpose: "state",
      source: { kind: "agent", agentId: member.agentId },
      requiredLabels: [`event=${event.id} agent=${member.agentId}`],
      text: `Historical association=${member.associated}; subscribed=${member.subscribed}. Active work is shown separately by agentStatus/discover.`,
    })),
    ...(result.channelDetails ?? []).map((channel): CoordinationText => ({
      purpose: "diagnostic",
      text: channel.available
        ? `Channel ${channel.channelId} details available through ordinary board reads (TTL applies).`
        : `Channel ${channel.channelId} details unavailable (expired or absent); the coarse event summary remains.`,
    })),
  ];
  return items.map(coordinationRow);
}

export function prepareCoordinationSurface(
  result: CoordinationStateResult,
): PreparedInformationOutput {
  const rows: SurfaceRow[] = [];
  if (result.agentActivity)
    rows.push(
      coordinationRow({
        source: {
          kind: "agent",
          agentId: result.agentActivity.agentId,
          sessionId: result.agentActivity.sessionId,
        },
        requiredLabels: [
          `agent=${result.agentActivity.agentId} session=${result.agentActivity.sessionId} processing=${result.agentActivity.state}`,
        ],
        text: JSON.stringify(result.agentActivity),
      }),
    );
  if (result.events) rows.push(...coordinationDirectoryRows(result.events));
  if (result.agentStatus) rows.push(...agentStatusRows(result.agentStatus));
  if (result.event)
    rows.push(
      coordinationRow({
        source: {
          kind: "event",
          eventId: result.event.id,
          revision: result.event.revision,
          part: "record",
        },
        preview: true,
        requiredLabels: [
          `event=${result.event.id} r${result.event.revision} [${result.event.status}] [current reference] [preview]`,
        ],
        text: `${result.event.title}; outcome=${result.event.outcome ?? "unspecified"}${phaseLabel(result.event.collaboration)}. Use event.historyOnly=true for history without repeating the full snapshot.`,
      }),
    );
  rows.push(...eventDetailRows(result));
  for (const change of result.changes ?? [])
    rows.push(
      coordinationRow({
        source: {
          kind: "event",
          eventId: result.event!.id,
          revision: change.revision,
          part: "change",
        },
        requiredLabels: [
          `event=${result.event!.id} r${change.revision} ${change.kind} by ${change.actorId} at ${change.createdAt}`,
        ],
        text: JSON.stringify(change.payload),
      }),
    );
  if (result.nextOffset !== undefined)
    rows.push(
      coordinationRow({
        text: `nextOffset=${result.nextOffset}; continue eventRead with event.offset (directory pages are live views, not snapshots).`,
      }),
    );
  if (!rows.length) rows.push(coordinationRow({ text: JSON.stringify(result) }));
  rows.push(
    coordinationRow({
      text: "Coordination declarations, not proof of success or resource availability.",
    }),
  );
  if (result.nextRevision !== undefined) {
    rows.push({
      ...coordinationRow({ text: `nextRevision=${result.nextRevision}` }),
      completePageOnly: true,
    });
  }
  return prepareInformationOutput(rows);
}

function phaseLabel(state: CoordinationEvent["collaboration"]): string {
  if (!state) return "";
  return `; phase=${state.phase ?? "unspecified"} phaseRevision=${state.phaseRevision}${state.pending ? ` pending=${state.pending.id}->${state.pending.target}` : ""} [coordination only; execution permits are host-owned]`;
}
