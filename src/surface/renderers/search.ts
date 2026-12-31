import type { MemoryContext, UserProfileEntry } from "../../engine/types.ts";
import { projectTemporalChain } from "../chain-projection.ts";
import { emitText } from "../emitters/text/index.ts";
import { emitJson } from "../emitters/json.ts";
import {
  informationView,
  prepareContextSurface,
  prepareInformationOutput,
  type PreparedSurfaceOutput,
} from "../information-output.ts";
import type {
  AutomaticRecallEconomyLimit,
  InformationView,
  PreparedInformationOutput,
} from "../information-view.ts";
import { composeFrame, textRow } from "../layout-engine.ts";
import { shortActiveGraphId } from "../memory-reference.ts";
import { focusedPreview, formatQueryHeader } from "../search-preview.ts";
import {
  type CompactAssociativeCue,
  compactRetrievalReason,
  compactSearchContext,
  type CompactSearchCandidate,
  type CompactSearchContext,
} from "../search-projection.ts";
import type {
  ComposedFrame,
  LayoutBudget,
  SearchCandidateRow,
  SurfaceRow,
} from "../surface-frame.ts";

export const AUTOMATIC_RECALL_PREVIEW_CODE_POINTS = 160;

export interface SearchSurfaceOptions {
  preamble?: string;
  postamble?: string;
  emptyText?: string;
  includeGetHint?: boolean;
  includeRelativeScore?: boolean;
  includeReferenceKey?: boolean;
  memoryReferences?: Readonly<Record<string, string>>;
  groupBySession?: boolean;
}

export function renderSearchSurface(
  context: MemoryContext,
  options: SearchSurfaceOptions = {},
): string {
  return emitText(composeSearchSurface(context, options));
}

export function composeSearchSurface(
  context: MemoryContext,
  options: SearchSurfaceOptions = {},
  budget?: LayoutBudget,
  selectionRanks?: ReadonlyMap<string, number>,
): ComposedFrame {
  return composeFrame(
    searchRows(context, options, budget, selectionRanks),
    budget ? { query: context.query, ...budget } : { maxCharacters: null, query: context.query },
  );
}

export function prepareSearchSurface(
  context: MemoryContext,
  options: SearchSurfaceOptions = {},
): PreparedInformationOutput {
  return prepareInformationOutput(searchRows(context, options), { maxCharacters: null });
}

function searchRows(
  context: MemoryContext,
  options: SearchSurfaceOptions,
  budget?: LayoutBudget,
  selectionRanks?: ReadonlyMap<string, number>,
  compact = compactSearchContext(context, budget ? "defer" : "page"),
): SurfaceRow[] {
  const rows = compactSearchRows(
    compact,
    {
      ...options,
      memoryReferences: context.memoryReferences ?? options.memoryReferences,
    },
    Boolean(budget || context.searchPage),
    selectionRanks,
  );
  if (!budget && context.searchPage?.omissionNotice) {
    rows.push(textRow("diagnostic", context.searchPage.omissionNotice));
  }
  return rows;
}

/** The CLI's compact envelope retains its field names and the frame's admitted previews. */
export function compactSearchOutput(context: MemoryContext): CompactSearchContext {
  const compact = compactSearchContext(context, "page");
  const profile = compact.userProfile;
  if (profile) {
    const rows = emitJson(composeUserProfile(profile));
    return {
      ...compact,
      userProfile: rows
        .filter((row) => row.kind === "user_profile")
        .map(({ memoryId, memoryType, statement, evidenceIds }) => ({
          memoryId,
          memoryType,
          statement,
          evidenceIds,
        })),
    };
  }
  const rows = emitJson(
    composeFrame(searchRows(context, {}, undefined, undefined, compact), { maxCharacters: null }),
  );
  return {
    ...compact,
    candidates: rows.filter((row) => row.kind === "search_candidate"),
    ...(compact.associativeCues
      ? { associativeCues: rows.filter((row) => row.kind === "associative_cue") }
      : {}),
    ...(compact.tesserae ? { tesserae: rows.filter((row) => row.kind === "tessera") } : {}),
  };
}

export function renderUserProfile(
  entries: readonly UserProfileEntry[],
  budget?: LayoutBudget,
): string {
  return emitText(composeUserProfile(entries, budget));
}

export function composeUserProfile(
  entries: readonly UserProfileEntry[],
  budget?: LayoutBudget,
): ComposedFrame {
  const rows = [
    ...profileRows(entries, "preference", "Preferences"),
    ...profileRows(entries, "constraint", "Constraints"),
  ];
  if (!rows.length)
    return composeFrame([textRow("diagnostic", "User profile has no current entries.")], budget);
  return composeFrame(
    [
      textRow("guidance", "User profile", "chrome"),
      ...rows,
      textRow("guidance", "\nUse get with an entry's memory ID to read its original evidence."),
    ],
    { adaptiveDowngrade: true, ...budget },
  );
}

function profileRows(
  entries: readonly UserProfileEntry[],
  memoryType: UserProfileEntry["memoryType"],
  title: string,
): SurfaceRow[] {
  return entries
    .filter((entry) => entry.memoryType === memoryType)
    .map((entry) => ({
      kind: "user_profile",
      purpose: "material",
      source: { kind: "memory", memoryId: entry.memoryId },
      dedupKey: entry.memoryId,
      section: `\n${title}`,
      preview: true,
      payload: {
        memoryId: entry.memoryId,
        memoryType: entry.memoryType,
        statement: entry.statement,
        evidenceIds: entry.evidenceIds,
      },
    }));
}

export function renderCompactSearchSurface(
  context: CompactSearchContext,
  options: SearchSurfaceOptions = {},
): string {
  return emitText(composeFrame(compactSearchRows(context, options), { maxCharacters: null }));
}

export function prepareCompactSearchSurface(
  context: CompactSearchContext,
  options: SearchSurfaceOptions = {},
): PreparedInformationOutput {
  return prepareInformationOutput(compactSearchRows(context, options), { maxCharacters: null });
}

function hasMultipleCandidateSessions(candidates: readonly CompactSearchCandidate[]): boolean {
  let first: string | undefined;
  for (const { sessionId } of candidates) {
    if (!sessionId) continue;
    if (first !== undefined && sessionId !== first) return true;
    first = sessionId;
  }
  return false;
}

function sessionSection(sessionId: string | undefined, enabled: boolean): string | undefined {
  if (!enabled || !sessionId) return undefined;
  const label = sessionId.length <= 24 ? sessionId : sessionId.slice(0, 24);
  return `Session ${label}:`;
}

function compactSearchRows(
  context: CompactSearchContext,
  options: SearchSurfaceOptions,
  inlineEvent = false,
  selectionRanks?: ReadonlyMap<string, number>,
): SurfaceRow[] {
  const retrievalNote = degradedRetrievalNote(context.retrieval);
  const bookmarks = (context.tesserae ?? []).map(bookmarkRow);
  const cues = (context.associativeCues ?? []).map((cue) => ({
    ...cueRow(cue, context.activeGraphId, options.memoryReferences),
    section: "Associative cues (on-demand via nmg_get):",
  }));
  if (context.candidates.length + bookmarks.length + cues.length === 0) {
    return emptySearchRows(context, options, retrievalNote);
  }
  const timeline = inlineEvent ? undefined : projectTemporalChain(context.candidates);
  const queryHeader = context.neighborhoodAnchorId ? "" : formatQueryHeader(context.query);
  const sessionGrouping = Boolean(
    options.groupBySession && hasMultipleCandidateSessions(context.candidates),
  );
  return [
    textRow("guidance", options.preamble ?? "", "chrome"),
    textRow("diagnostic", queryHeader, "chrome"),
    textRow(
      "diagnostic",
      context.neighborhoodAnchorId ? `Neighborhood of ${context.neighborhoodAnchorId}` : "",
      "chrome",
    ),
    textRow("diagnostic", retrievalNote, "chrome"),
    ...context.candidates.map((candidate) => {
      const section = sessionSection(candidate.sessionId, sessionGrouping);
      return {
        ...candidateRow(candidate, context.activeGraphId, options.memoryReferences, {
          timeLabel: timeline?.labels.get(candidate.id),
          inlineEvent,
          includeRelativeScore: options.includeRelativeScore === true,
          includeReferenceKey: options.includeReferenceKey !== false,
        }),
        ...(section ? { section } : {}),
        selectionRank: selectionRanks?.get(candidate.id),
      };
    }),
    textRow("material", timeline?.text ?? ""),
    ...bookmarks,
    ...cues,
    textRow(
      "guidance",
      searchChainHint(context.logicalChainCount, options.includeGetHint),
      "chrome",
    ),
    textRow(
      "diagnostic",
      context.activeGraphId ? `activeGraphId=${shortActiveGraphId(context.activeGraphId)}` : "",
      "chrome",
    ),
    textRow("guidance", options.postamble ?? "", "chrome"),
  ];
}

function emptySearchRows(
  context: CompactSearchContext,
  options: SearchSurfaceOptions,
  retrievalNote: string,
): SurfaceRow[] {
  const empty =
    context.neighborhoodAnchorId && options.emptyText !== ""
      ? "No readable neighbors for this memory."
      : (options.emptyText ?? "No matching NMG memory found.");
  return [
    textRow("diagnostic", retrievalNote),
    textRow("diagnostic", empty),
    textRow("guidance", options.postamble ?? ""),
  ];
}

function searchChainHint(count: number, includeGetHint = true): string {
  if (!count) return "";
  return (
    `logical_chains=${count}` +
    (includeGetHint ? "; use nmg_get for compact chain structure with exact evidence." : "")
  );
}

function referenceKey(
  id: string,
  references: SearchSurfaceOptions["memoryReferences"],
): string | undefined {
  return references && Object.hasOwn(references, id) ? references[id] : undefined;
}

function candidateRow(
  candidate: CompactSearchCandidate,
  activeGraphId: string | null,
  references: SearchSurfaceOptions["memoryReferences"],
  {
    timeLabel,
    inlineEvent,
    includeRelativeScore,
    includeReferenceKey = true,
  }: {
    timeLabel?: string;
    inlineEvent?: boolean;
    includeRelativeScore?: boolean;
    includeReferenceKey?: boolean;
  } = {},
): SearchCandidateRow {
  return {
    kind: "search_candidate",
    purpose: "material",
    tier: candidate.neighborhood ? "neighbor" : "primary",
    source: { kind: "memory", memoryId: candidate.id, activeGraphId: activeGraphId ?? undefined },
    dedupKey: candidate.id,
    preview: true,
    inlineEvent,
    ...(includeRelativeScore ? { includeRelativeScore: true } : {}),
    ...(includeReferenceKey ? {} : { includeReferenceKey: false }),
    payload: {
      ...candidate,
      timeLabel,
      refKey: referenceKey(candidate.id, candidate.forgotten ? undefined : references),
    },
  };
}

function cueRow(
  cue: CompactAssociativeCue,
  activeGraphId: string | null,
  references: SearchSurfaceOptions["memoryReferences"],
): Extract<SurfaceRow, { kind: "associative_cue" }> {
  return {
    kind: "associative_cue",
    purpose: "material",
    tier: "cue",
    source: { kind: "memory", memoryId: cue.id, activeGraphId: activeGraphId ?? undefined },
    dedupKey: cue.id,
    preview: true,
    payload: { ...cue, refKey: referenceKey(cue.id, references) },
  };
}

function bookmarkRow(tessera: NonNullable<CompactSearchContext["tesserae"]>[number]): SurfaceRow {
  const { id, path, line, label, stale } = tessera;
  return {
    kind: "tessera",
    purpose: "material",
    tier: "bookmark",
    preview: true,
    payload: { id, path, line, label, stale },
  };
}

export function searchInformationViews(context: MemoryContext): InformationView[] {
  return projectAutomaticSearchRows(context).map((row) => informationView(row));
}

export function projectAutomaticSearchRows(context: MemoryContext): SurfaceRow[] {
  return automaticSearchRows(
    compactSearchContext(context, context.recallDisplayMode === "full" ? "projection" : "defer"),
    context.memoryReferences,
  );
}

function automaticSearchRows(
  compact: CompactSearchContext,
  references?: SearchSurfaceOptions["memoryReferences"],
  economyLimit: AutomaticRecallEconomyLimit = 5,
): SurfaceRow[] {
  const labels = [
    "[candidate preview; not exact evidence]",
    compact.activeGraphId ? `activeGraphId=${shortActiveGraphId(compact.activeGraphId)}` : "",
  ].filter(Boolean);
  const economy = compact.recallDisplayMode !== "full";
  const automaticRecall = economy ? economyLimit : "full";
  const rows: SurfaceRow[] = compact.candidates.map((candidate) => ({
    ...candidateRow(
      economy
        ? {
            ...candidate,
            preview: focusedPreview(
              candidate.preview,
              AUTOMATIC_RECALL_PREVIEW_CODE_POINTS,
              compact.query,
            ),
          }
        : candidate,
      compact.activeGraphId,
      references,
      { inlineEvent: true },
    ),
    // The recall ladder owns candidate order and dedup for compatibility views.
    tier: undefined,
    dedupKey: undefined,
    economy,
    requiredLabels: labels,
    automaticRecall,
  }));
  for (const tessera of compact.tesserae ?? []) {
    rows.push({
      ...bookmarkRow(tessera),
      tier: undefined,
      requiredLabels: ["[bookmark; not exact evidence]"],
    });
  }
  for (const cue of compact.associativeCues ?? []) {
    rows.push({
      ...cueRow(cue, compact.activeGraphId, references),
      tier: undefined,
      dedupKey: undefined,
      requiredLabels: labels,
      automaticRecall,
    });
  }
  const queryHeader = formatQueryHeader(compact.query);
  if (rows.length && queryHeader) {
    rows.unshift(textRow("material", queryHeader, "chrome"));
  }
  if (!rows.length) rows.push(textRow("diagnostic", "No matching NMG memory found."));
  const retrievalNote = degradedRetrievalNote(compact.retrieval);
  if (retrievalNote) rows.unshift(textRow("diagnostic", retrievalNote, "chrome"));
  return rows;
}

interface AutomaticRecallSurfaceOptions {
  preamble?: string;
  postamble?: string;
  maxCharacters?: number;
  economyLimit?: AutomaticRecallEconomyLimit;
}

export function projectAutomaticRecallRows(
  context: CompactSearchContext,
  options: AutomaticRecallSurfaceOptions = {},
): SurfaceRow[] {
  return [
    textRow("diagnostic", options.preamble ?? "", "chrome"),
    ...automaticSearchRows(context, undefined, options.economyLimit),
    textRow(
      "guidance",
      context.logicalChainCount > 0
        ? `logical_chains=${context.logicalChainCount}; use nmg_get for exact evidence.`
        : "",
      "chrome",
    ),
    textRow("guidance", options.postamble ?? "", "chrome"),
  ];
}

export function prepareAutomaticRecallSurface(
  context: CompactSearchContext,
  options: AutomaticRecallSurfaceOptions = {},
): PreparedSurfaceOutput {
  return prepareContextSurface(projectAutomaticRecallRows(context, options), {
    maxCharacters: options.maxCharacters,
    query: context.query,
    previewCodePoints:
      context.recallDisplayMode === "full" ? undefined : AUTOMATIC_RECALL_PREVIEW_CODE_POINTS,
  });
}

function degradedRetrievalNote(retrieval: CompactSearchContext["retrieval"]): string {
  if (!retrieval?.degraded) return "";
  return `[degraded retrieval: mode=${retrieval.mode}; reason=${compactRetrievalReason(retrieval.reason)}] — results are lexical-only; vector ranking is unavailable.`;
}
