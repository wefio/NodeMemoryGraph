import { previewMatches } from "./search-preview.ts";
import type { NmgSearchParams } from "../host/daemon/protocol.ts";
import type { ActiveGraph, MemoryContext } from "../engine/types.ts";
import { createMemoryReferences } from "./memory-reference.ts";
import { composeSearchHeaders } from "./search-tool.ts";
import type { LayoutBudget } from "./surface-frame.ts";

export const DEFAULT_EXPLICIT_SEARCH_LIMIT = 20;
const DEFAULT_EXPLICIT_SEARCH_CHARACTERS = 5_500;
const EXPLICIT_SEARCH_PREVIEW_CODE_POINTS = 240;

export type ExplicitSearchPageBudget = Pick<LayoutBudget, "previewCodePoints"> & {
  readonly maxCharacters?: number;
};

// Graph registration follows admission. Its final label has this width.
const PREVIEW_GRAPH = { id: "00000000-0000-4000-8000-000000000000" } as ActiveGraph;

export function usesExplicitSearchPage(input: NmgSearchParams): boolean {
  return (
    !input.autoRecall &&
    !input.secondPass &&
    !input.tieredDisclosure &&
    !input.progressiveWarmDisclosure
  );
}

export function explicitSearchLayout(
  limit: number,
  budget?: ExplicitSearchPageBudget,
): LayoutBudget {
  const maxCharacters = budget?.maxCharacters ?? DEFAULT_EXPLICIT_SEARCH_CHARACTERS;
  return {
    maxCharacters: Math.floor(maxCharacters * Math.max(1, limit / DEFAULT_EXPLICIT_SEARCH_LIMIT)),
    previewCodePoints: budget?.previewCodePoints ?? EXPLICIT_SEARCH_PREVIEW_CODE_POINTS,
    adaptiveDowngrade: true,
  };
}

/** Adapt admission back to the daemon's graph-registration DTO. */
export function fitExplicitSearchPage(
  context: MemoryContext,
  input: NmgSearchParams,
  budget?: ExplicitSearchPageBudget,
): MemoryContext {
  if (!usesExplicitSearchPage(input)) return context;
  const limit = input.limit ?? DEFAULT_EXPLICIT_SEARCH_LIMIT;
  const layout = explicitSearchLayout(limit, budget);
  const page = { ...context, results: context.results.slice(0, limit) };
  const sizing = { ...page, activeGraph: PREVIEW_GRAPH };
  const memoryReferences =
    input.persistTrace === false ? undefined : createMemoryReferences(sizing);
  const matches = previewMatches(input.query, page.results);
  const frame = composeSearchHeaders(
    { ...sizing, memoryReferences },
    { ...layout, previewMatches: matches },
  );
  const candidates = new Map<string, string>();
  const cues = new Set<string>();
  const tesserae = new Set<string>();
  for (const { row, density } of frame.rows) {
    if (row.kind === "search_candidate") candidates.set(row.payload.id, density);
    if (row.kind === "associative_cue") cues.add(row.payload.id);
    if (row.kind === "tessera") tesserae.add(row.payload.id);
  }
  return {
    ...page,
    searchPreviewCodePoints: layout.previewCodePoints,
    searchPage: {
      previewMatches: Object.fromEntries(
        Object.entries(matches ?? {}).filter(([id]) => candidates.has(id)),
      ),
      compactMemoryIds: [...candidates]
        .filter(([, density]) => density === "compact")
        .map(([id]) => id),
      omissionNotice: frame.omissionNotice,
    },
    results: page.results.filter(({ memory }) => candidates.has(memory.id)),
    tesserae: page.tesserae?.filter(({ id }) => tesserae.has(id)),
    ...(page.associativeCues
      ? { associativeCues: page.associativeCues.filter(({ memoryId }) => cues.has(memoryId)) }
      : {}),
  };
}
