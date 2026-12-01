import type { InformationView, PreparedInformationOutput } from "../../core/information-view.ts";
import type { MemoryContext, RememberResult } from "../../core/types.ts";
import { DEFAULT_LOGICAL_CHAIN_MAX_CHARS, projectLogicalChains } from "../chain-projection.ts";
import {
  displayExcerpt,
  evidenceRecordParts,
  uniformEvidenceScope,
} from "../evidence-rendering.ts";
import { prepareMemorySurface } from "./shared.ts";

export { SOURCE_EXCERPT_CHARS } from "../evidence-rendering.ts";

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
