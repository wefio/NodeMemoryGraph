import { serializeScope } from "../../../engine/scope.ts";
import type { EvidenceRowPayload } from "../../evidence-projection.ts";
import type { SurfaceRow } from "../../surface-frame.ts";

export function isDefaultMemoryType(type: string): boolean {
  return type === "fact" || type === "conversation_evidence";
}

export function evidenceRecordText({
  payload,
  sharedScope,
}: Extract<SurfaceRow, { kind: "evidence_record" }>): string {
  return formatEvidenceParts(payload, sharedScope).join("");
}

/** Token estimation, disclosure fingerprints and text output use these same parts. */
export function formatEvidenceParts(payload: EvidenceRowPayload, sharedScope = false): string[] {
  const { chainLabel, profileEvidence, external, open } = payload;
  const flags = [
    chainLabel ? `[${chainLabel}]` : "",
    profileEvidence?.length ? "[profile evidence]" : "",
    external ? `[external, ${payload.truthStatus}]` : "",
    open ? "[open]" : "",
  ].filter(Boolean);
  return [
    flags.length ? `- ${flags.join(" ")} ` : "- ",
    payload.statement,
    "\n  ",
    evidenceDetails(payload, sharedScope),
    external?.source
      ? `\n  EXTERNAL_SOURCE=${external.source}; retrievedAt=${external.retrievedAt}`
      : "",
    ...payload.sources.flatMap((source) => ["\n  SOURCE=", source]),
    ...(profileEvidence ?? []).map(
      ({ evidenceId, profileMemoryIds }) =>
        `\n  PROFILE_SUPPORT source=${evidenceId} profileMemories=${profileMemoryIds.join(", ")}`,
    ),
  ];
}

function evidenceDetails(payload: EvidenceRowPayload, sharedScope: boolean): string {
  const { memoryId, nodeName, memoryType, external, truthStatus, eventTime } = payload;
  const scope = sharedScope ? undefined : serializeScope(payload.scope);
  const details = [`memory=${memoryId}`];
  if (nodeName) details.push(`node=${nodeName}`);
  if (!isDefaultMemoryType(memoryType)) details.push(`type=${memoryType}`);
  if (!external && truthStatus !== "asserted") details.push(`truth=${truthStatus}`);
  if (scope && scope !== "{}") details.push(`scope=${scope}`);
  if (eventTime) details.push(`time=${eventTime}`);
  return details.join("; ");
}

const FOLLOW_UP = {
  supersede: [
    "NMG found possible older values. Similarity is only a candidate signal; decide semantically.",
    "If exactly one candidate is genuinely replaced in the same scope, call nmg_remember again with action=supersede, newMemoryId, supersededMemoryId, and a short reason. Otherwise do nothing.",
  ],
  relate: [
    "Possible semantic neighbours were retained as distinct nodes:",
    "Only if a relationship is useful, call nmg_remember again with action=relate, newMemoryId, relatedMemoryId, and relationJudgement. Similarity alone is not identity; otherwise do nothing.",
  ],
};

export function rememberAckText({
  payload,
}: Extract<SurfaceRow, { kind: "remember_ack" }>): string {
  if (payload.action === "saved") return `Saved ${payload.memoryId || "memory"}.`;
  const [heading, guidance] = FOLLOW_UP[payload.action];
  return [
    heading,
    ...payload.candidates.map(({ memoryId, preview }) => `- ${memoryId}: ${preview}`),
    guidance,
  ].join("\n");
}
