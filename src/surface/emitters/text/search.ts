import { isDefaultMemoryType } from "./evidence.ts";
import { eventTimeLabel } from "../../chain-projection.ts";
import type { SearchCandidateRow, SurfaceRow } from "../../surface-frame.ts";

function candidateFlags(row: SearchCandidateRow): string[] {
  const { payload, economy } = row;
  const { timeLabel, external, open, type } = payload;
  return [
    payload.userProfile ? "[profile]" : "",
    payload.actor ? `[${payload.actor}]` : "",
    routeFlag(payload),
    payload.followUp ? `[follow-up ${payload.followUp.hits}/${payload.followUp.trials} sess]` : "",
    timeLabel ? `[${timeLabel}]` : "",
    economy !== undefined && external ? "[external]" : "",
    open ? "[open]" : "",
    !economy && !isDefaultMemoryType(type) ? `[${type}]` : "",
  ].filter(Boolean);
}

export function searchCandidateText(row: SearchCandidateRow): string {
  const { payload, economy, inlineEvent, includeRelativeScore, includeReferenceKey = true } = row;
  const flags = candidateFlags(row);
  const meta = candidateMetadata(payload, inlineEvent, economy !== undefined, includeRelativeScore);
  const key = includeReferenceKey ? `\`${payload.refKey ?? payload.id}\`` : "";
  const prefix = [
    ...flags,
    ...(key ? [key] : []),
    ...(meta.length ? [`(${meta.join("; ")})`] : []),
  ].join(" ");
  return prefix ? `- ${prefix} ${payload.preview}` : `- ${payload.preview}`;
}

function routeFlag({ associative, neighborhood }: SearchCandidateRow["payload"]): string {
  if (associative) return "[assoc]";
  return neighborhood ? `[${neighborhood.replaceAll("_", " ")}]` : "";
}

function candidateMetadata(
  payload: SearchCandidateRow["payload"],
  inlineEvent: boolean | undefined,
  automatic: boolean,
  includeRelativeScore?: boolean,
): string[] {
  const { eventTime, writeSequence, expiresAt, relativeScore, chains } = payload;
  const time =
    inlineEvent && eventTime
      ? automatic
        ? eventTime.slice(0, 10)
        : eventTimeLabel(eventTime).time
      : "";
  const seq = !eventTime && writeSequence !== undefined ? `#${writeSequence}` : "";
  return [
    includeRelativeScore && relativeScore !== undefined ? `rel=${relativeScore.toFixed(2)}` : "",
    time ? `time=${time}` : seq,
    expiresAt ? `expires=${expiresAt.slice(0, 10)}` : "",
    chains.length ? `chains=${chains.join(",")}` : "",
  ].filter(Boolean);
}

export function associativeCueText({
  payload,
}: Extract<SurfaceRow, { kind: "associative_cue" }>): string {
  return `- [assoc:${payload.infoClass}] \`${payload.refKey ?? payload.id}\` ${payload.cue}`;
}

export function tesseraText({ payload }: Extract<SurfaceRow, { kind: "tessera" }>): string {
  const position = payload.stale ? "(stale)" : payload.line ? `:${payload.line}` : "";
  return `- tessera=${payload.path}${position}; label=${payload.label || "(bookmark)"}`;
}

export function userProfileText({
  payload,
}: Extract<SurfaceRow, { kind: "user_profile" }>): string {
  return `- ${payload.statement}\n  memory=${payload.memoryId}`;
}
