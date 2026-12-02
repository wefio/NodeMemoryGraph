import type { NmgSearchParams } from "../host/daemon/protocol.ts";
import type { ActiveGraph, AssociativeCueItem, MemoryContext } from "../engine/types.ts";
import { createMemoryReferences } from "./memory-reference.ts";
import { renderSearchHeaders } from "./search-tool.ts";

export const DEFAULT_EXPLICIT_SEARCH_LIMIT = 20;
const DEFAULT_EXPLICIT_SEARCH_CHARACTERS = 5_500;
const EXPLICIT_SEARCH_PREVIEW_CODE_POINTS = 240;

export interface ExplicitSearchPageBudget {
  readonly maxCharacters?: number;
  readonly previewCodePoints?: number;
}
// The graph does not exist until after selection. This ID has the rendered ID's width.
const PREVIEW_GRAPH = { id: "00000000-0000-4000-8000-000000000000" } as ActiveGraph;

export function usesExplicitSearchPage(input: NmgSearchParams): boolean {
  return (
    !input.autoRecall &&
    !input.secondPass &&
    !input.tieredDisclosure &&
    !input.progressiveWarmDisclosure
  );
}

export function fitExplicitSearchPage(
  context: MemoryContext,
  input: NmgSearchParams,
  budget?: ExplicitSearchPageBudget,
): MemoryContext {
  if (!usesExplicitSearchPage(input)) return context;
  const limit = input.limit ?? DEFAULT_EXPLICIT_SEARCH_LIMIT;
  const maxChars = budget?.maxCharacters ?? DEFAULT_EXPLICIT_SEARCH_CHARACTERS;
  const characters = maxChars * Math.max(1, limit / DEFAULT_EXPLICIT_SEARCH_LIMIT);
  const page = {
    ...context,
    results: context.results.slice(0, limit),
    searchPreviewCodePoints: budget?.previewCodePoints ?? EXPLICIT_SEARCH_PREVIEW_CODE_POINTS,
  };
  const sizing = { ...page, activeGraph: PREVIEW_GRAPH };
  const references = input.persistTrace === false ? undefined : createMemoryReferences(sizing);
  const size = (slice: Pick<MemoryContext, "results" | "tesserae" | "associativeCues">) =>
    renderSearchHeaders({ ...sizing, ...slice, memoryReferences: references }).length;
  const cueCandidates = dedupCues(page.associativeCues, page.results);
  const reserved = reservedCueCharacters(characters, cueCandidates.length);
  const results = fitResultTiers(page.results, characters - reserved, (rows) =>
    size({ results: rows, tesserae: undefined, associativeCues: undefined }),
  );
  const tesserae = fittingPrefix(
    page.tesserae ?? [],
    (tesserae) => size({ results, tesserae, associativeCues: undefined }) <= characters,
  );
  const associativeCues = fittingPrefix(
    dedupCues(cueCandidates, results),
    (associativeCues) => size({ results, tesserae, associativeCues }) <= characters,
  );
  return {
    ...page,
    results,
    tesserae: page.tesserae ? tesserae : undefined,
    ...(page.associativeCues ? { associativeCues } : {}),
  };
}

const CUE_RESERVE_MIN_PAGE = 600;
const CUE_RESERVE_MAX = 240;
const CUE_RESERVE_SHARE = 0.18;

function dedupCues(
  cues: MemoryContext["associativeCues"],
  results: readonly MemoryContext["results"][number][],
): AssociativeCueItem[] {
  const taken = new Set(results.map((item) => item.memory.id));
  return (cues ?? []).filter((cue) => {
    if (taken.has(cue.memoryId)) return false;
    taken.add(cue.memoryId);
    return true;
  });
}

/** Tier 3 keeps a small quota on pages large enough to afford it. */
function reservedCueCharacters(characters: number, cueCount: number): number {
  if (!cueCount || characters < CUE_RESERVE_MIN_PAGE) return 0;
  return Math.min(CUE_RESERVE_MAX, Math.floor(characters * CUE_RESERVE_SHARE));
}

/** Tier 1 direct hits fill first; Tier 2 neighbors take whatever budget remains. */
function fitResultTiers(
  rows: readonly MemoryContext["results"][number][],
  budget: number,
  size: (rows: MemoryContext["results"]) => number,
): MemoryContext["results"] {
  const direct = rows.filter((row) => !row.neighborhood);
  const keptDirect = fittingPrefix(direct, (items) => size(items) <= budget);
  if (!keptDirect.length) return fittingPrefix(rows, (items) => size(items) <= budget);
  const neighbors = rows.filter((row) => Boolean(row.neighborhood));
  const keptNeighbors = fittingPrefix(neighbors, (extra) => {
    const pick = new Set([...keptDirect, ...extra]);
    return size(rows.filter((row) => pick.has(row))) <= budget;
  });
  const pick = new Set([...keptDirect, ...keptNeighbors]);
  return rows.filter((row) => pick.has(row));
}

function fittingPrefix<T>(items: readonly T[], fits: (items: T[]) => boolean): T[] {
  let lower = 0;
  let upper = items.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (fits(items.slice(0, middle))) lower = middle;
    else upper = middle - 1;
  }
  return items.slice(0, lower);
}
