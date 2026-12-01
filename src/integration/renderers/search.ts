import {
  type AutomaticRecallEconomyLimit,
  type InformationView,
  type PreparedInformationOutput,
} from "../../core/information-view.ts";
import type { MemoryContext, UserProfileEntry } from "../../core/types.ts";
import { projectTemporalChain } from "../chain-projection.ts";
import { isDefaultMemoryType } from "../evidence-rendering.ts";
import { prepareInformationOutput } from "../information-output.ts";
import { shortActiveGraphId } from "../memory-reference.ts";
import {
  type CompactAssociativeCue,
  compactRetrievalReason,
  compactSearchContext,
  type CompactSearchCandidate,
  type CompactSearchContext,
} from "../search-projection.ts";
import { prepareMemorySurface } from "./shared.ts";

export interface SearchSurfaceOptions {
  preamble?: string;
  postamble?: string;
  emptyText?: string;
  includeGetHint?: boolean;
  memoryReferences?: Readonly<Record<string, string>>;
}

interface CandidatePresentation {
  economical?: boolean;
  searchPage?: boolean;
  timeLabel?: string;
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

/** Render the Agent-facing candidate DTO. Raw retriever scores, storage tiers,
 * QPP internals, timings and token estimates stay internal; batch-normalized `rel`
 * summarizes relative match strength within this batch. */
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
    ...(candidate.relativeScore !== undefined ? [`rel=${candidate.relativeScore.toFixed(2)}`] : []),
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
