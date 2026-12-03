import type { PreparedInformationOutput } from "../information-view.ts";
import type { MemoryContext, RememberResult } from "../../engine/types.ts";
import { DEFAULT_LOGICAL_CHAIN_MAX_CHARS, projectLogicalChains } from "../chain-projection.ts";
import {
  displayExcerpt,
  projectEvidenceRecord,
  uniformEvidenceScope,
  type RememberAckPayload,
} from "../evidence-projection.ts";
import { prepareInformationOutput } from "../information-output.ts";
import { composeFrame, textRow } from "../layout-engine.ts";
import { emitText } from "../emitters/text/index.ts";
import type { SurfaceRow } from "../surface-frame.ts";

export { SOURCE_EXCERPT_CHARS } from "../evidence-projection.ts";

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

type RememberSurfaceResult = Pick<RememberResult, "memory" | "duplicates" | "supersedeCandidates">;

export function renderEvidenceSurface(
  context: MemoryContext,
  options: EvidenceSurfaceOptions = {},
): string {
  return emitText(
    composeFrame(projectEvidenceRows(context, options, true), { maxCharacters: null }),
  );
}

export function prepareEvidenceSurface(
  context: MemoryContext,
  options: EvidenceSurfaceOptions = {},
): PreparedInformationOutput {
  return prepareInformationOutput(projectEvidenceRows(context, options), { maxCharacters: null });
}

/** Exact evidence owns its source visibility. The frame owns row admission. */
export function projectEvidenceRows(
  context: MemoryContext,
  options: EvidenceSurfaceOptions = {},
  standalonePage = false,
): SurfaceRow[] {
  const pageScope = standalonePage ? uniformEvidenceScope(context.results) : undefined;
  const chains = projectLogicalChains(
    context,
    options.logicalChainMaxChars ?? DEFAULT_LOGICAL_CHAIN_MAX_CHARS,
  );
  const records = context.results.map((result): SurfaceRow => {
    const payload = projectEvidenceRecord(result, {
      chainLabel: chains.labels.get(result.memory.id),
      fullSources: standalonePage,
    });
    return {
      kind: "evidence_record",
      purpose: "material",
      source: {
        kind: "memory",
        memoryId: payload.memoryId,
        activeGraphId: context.activeGraph?.id,
      },
      preview: payload.withdrawn,
      sharedScope: pageScope !== undefined,
      payload,
    };
  });
  const missing = options.missingMemoryIds?.length
    ? `MISSING: ${options.missingMemoryIds.join(", ")}`
    : "";
  const rows = [
    textRow("guidance", options.preamble ?? ""),
    textRow("guidance", pageScope ? `scope=${pageScope}` : ""),
    ...records,
    textRow("diagnostic", missing),
    textRow("material", chains.text),
    textRow("guidance", options.postamble ?? ""),
  ];
  if (!records.length && !options.preamble && !options.postamble && !missing) {
    rows.push(textRow("diagnostic", options.emptyText || "No active memory found."));
  }
  return rows;
}

export function renderRememberSurface(
  result: RememberSurfaceResult,
  options: RememberSurfaceOptions = {},
): string {
  return emitText(composeFrame(projectRememberRows(result, options), { maxCharacters: null }));
}

export function prepareRememberSurface(
  result: RememberSurfaceResult,
  options: RememberSurfaceOptions = {},
): PreparedInformationOutput {
  return prepareInformationOutput(projectRememberRows(result, options), { maxCharacters: null });
}

/** Each candidate group has its own caveat and carries no exact disclosure source. */
export function projectRememberRows(
  result: RememberSurfaceResult,
  options: RememberSurfaceOptions = {},
): SurfaceRow[] {
  const memoryId = result.memory?.id;
  const rows: SurfaceRow[] = [
    { kind: "remember_ack", purpose: "diagnostic", payload: { action: "saved", memoryId } },
  ];
  const supersede = result.supersedeCandidates ?? [];
  const duplicates = (result.duplicates ?? []).filter(
    (candidate) => candidate.memoryId !== memoryId,
  );
  if (memoryId && supersede.length) rows.push(rememberFollowUp("supersede", supersede));
  if (duplicates.length) rows.push(rememberFollowUp("relate", duplicates));
  rows.push(textRow("diagnostic", options.postamble ?? ""));
  return rows;
}

function rememberFollowUp(
  action: "supersede" | "relate",
  candidates: readonly { memoryId: string; statement: string }[],
): SurfaceRow {
  const payload: RememberAckPayload = {
    action,
    candidates: candidates.slice(0, 3).map(({ memoryId, statement }) => ({
      memoryId,
      preview: displayExcerpt(statement, 180),
    })),
  };
  return { kind: "remember_ack", purpose: "guidance", preview: true, payload };
}
