import type { BoardEntryPayload } from "../../surface-frame.ts";

function boardNotificationLabels(entry: BoardEntryPayload): string {
  if (entry.notificationSourceId)
    return ` [${entry.invitation ? "invitation; subscribed" : "discussion"}; source=#${entry.notificationSourceId}; channel=${entry.notificationChannelId}; no claim required]`;
  return entry.notificationOrigin ? " [source; notification routed separately]" : "";
}

function boardEventLabels(entry: BoardEntryPayload): string {
  return entry.eventId
    ? ` event=${entry.eventId}${entry.eventRevision ? ` r${entry.eventRevision}` : ""}${entry.eventNotice ? " [update; no claim required]" : ""}`
    : "";
}

export function boardEntryLabels(entry: BoardEntryPayload, channelContext?: string): string {
  const claim = entry.claimedBy ? ` [claimed by ${entry.claimedBy}]` : "";
  const event = boardEventLabels(entry) + boardNotificationLabels(entry);
  const ack = entry.ackedBy?.length
    ? ` (✅ acked by ${entry.ackedBy.join(", ")})`
    : entry.ackCount
      ? ` (✅ acked ${entry.ackCount})`
      : "";
  const channel =
    channelContext !== undefined && entry.taskId !== channelContext
      ? ` channel=${entry.taskId}`
      : "";
  const to = entry.to ? ` to=${entry.to}` : "";
  const serial = entry.serialState ? ` [${entry.serialState}]` : "";
  return `- ${String(entry.id ?? "?")} [${String(entry.entryKind ?? "entry")}/${String(entry.status ?? "open")}]${channel}${event}${to}${serial}${claim}${ack}${renderJudgement(entry)} ${String(entry.agentId ?? "unknown")}:`;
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
