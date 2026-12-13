import { USER_PROFILE_PREVIEW_CODE_POINTS } from "../engine/user-profile.ts";
import type { SurfaceRowDensity } from "./surface-frame.ts";
import type { MemorySearchResult } from "../engine/types.ts";
import { searchTerms } from "../engine/operators/search-ranking.ts";
import { sentenceAlignedPreview } from "../providers/text-chunking.ts";

// Persist only code-point offsets through daemon page fitting. The query itself
// stays out of model-facing rows and graph references.
export function previewMatches(
  query: string,
  results: readonly MemorySearchResult[],
  enabled = true,
) {
  if (!enabled) return undefined;
  const matches: Record<string, readonly [number, number]> = Object.create(null);
  const terms = searchTerms(query.toLowerCase())
    .sort((a, b) => b.length - a.length)
    .slice(0, 32);
  if (!terms.length) return matches;
  for (const { memory } of results) {
    if (memory.markers?.some((m) => m.kind === "forget")) continue;
    const text = memory.statement.replace(/\s+/gu, " ").trim();
    const lower = text.toLowerCase();
    // Case expansion can invalidate offsets. Preserve the safe prefix in that case.
    if (lower.length !== text.length) continue;
    for (const term of terms) {
      const index = lower.indexOf(term);
      if (index < 0) continue;
      const start = Array.from(text.slice(0, index)).length;
      matches[memory.id] = [start, start + Array.from(term).length];
      break;
    }
  }
  return matches;
}

export function focusedPreview(text: string, limit: number, match?: readonly [number, number]) {
  if (limit === 1) return Array.from(text)[0] ?? "";
  const prefix = sentenceAlignedPreview(text, limit);
  if (!match || prefix === text || limit < 3) return prefix;
  const width = Array.from(prefix).length;
  const [from, to] = match;
  if (to < width || to - from > width - 2) return prefix;
  // Moving the window must not displace a different row. Keep both the original
  // code-point cap and the UTF-16 cost of the sentence-aligned prefix.
  const points = Array.from(text);
  const start = Math.min(
    points.length - width + 1,
    Math.max(0, Math.floor((from + to - width + 2) / 2)),
  );
  let left = start;
  let right = start + width - 2;
  if (right >= points.length - 1) right = points.length;
  let cost = points.slice(left, right).join("").length + 1 + Number(right < points.length);
  while (cost > prefix.length) {
    if (left < from) cost -= points[left++]!.length;
    else if (right > to) {
      if (right === points.length) cost++; // The new trailing ellipsis occupies one unit.
      right--;
      cost -= points[right]!.length;
    } else return prefix;
  }
  return "…" + points.slice(left, right).join("").trim() + (right < points.length ? "…" : "");
}

export function previewLimit(
  density: SurfaceRowDensity,
  codePoints?: number,
  profile = false,
): number | undefined {
  const limit = profile
    ? Math.min(codePoints || USER_PROFILE_PREVIEW_CODE_POINTS, USER_PROFILE_PREVIEW_CODE_POINTS)
    : codePoints;
  return density === "compact" ? Math.min(limit || 96, 96) : limit;
}
