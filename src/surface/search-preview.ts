import { USER_PROFILE_PREVIEW_CODE_POINTS } from "../engine/user-profile.ts";
import type { SurfaceRowDensity } from "./surface-frame.ts";
import { searchTerms } from "../engine/operators/search-ranking.ts";
import { sentenceAlignedPreview } from "../providers/text-chunking.ts";

export interface FocusedPreviewSlice {
  readonly text: string;
  readonly bodyLength: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly totalCodePoints: number;
  readonly truncatedStart: boolean;
  readonly truncatedEnd: boolean;
}

const DEFAULT_MATCH_WINDOW_CODE_POINTS = 240;
const MAX_TERMS = 32;
const MAX_HITS_PER_TERM = 8;
const MAX_BOUNDARY_SHIFT = 24;
const ASCII_WORD_RE = /^[A-Za-z0-9_]$/u;

export function formatQueryHeader(query?: string, maxCodePoints = 120): string {
  if (!query) return "";
  const normalized = query.replace(/\s+/gu, " ").trim();
  if (!normalized) return "";
  const points = Array.from(normalized);
  const clipped =
    maxCodePoints > 0 && points.length > maxCodePoints
      ? points.slice(0, Math.max(0, maxCodePoints - 1)).join("") + "…"
      : normalized;
  return `query=${clipped}`;
}

function isAsciiWord(cp: string): boolean {
  return ASCII_WORD_RE.test(cp);
}

function mapUtf16ToCodePoints(
  points: readonly string[],
  utf16Offsets: readonly number[],
): Map<number, number> {
  const sorted = [...new Set(utf16Offsets)].sort((a, b) => a - b);
  const mapped = new Map<number, number>();
  let targetIdx = 0;
  let utf16Pos = 0;
  for (let cp = 0; cp <= points.length && targetIdx < sorted.length; cp++) {
    while (targetIdx < sorted.length && sorted[targetIdx]! <= utf16Pos) {
      mapped.set(sorted[targetIdx]!, cp);
      targetIdx++;
    }
    if (cp < points.length) utf16Pos += points[cp]!.length;
  }
  return mapped;
}

export function findBestMatchSpan(
  text: string,
  query: string,
  windowCodePoints = DEFAULT_MATCH_WINDOW_CODE_POINTS,
): readonly [number, number] | undefined {
  const terms = searchTerms(query.toLowerCase())
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_TERMS);
  if (!terms.length) return undefined;
  const lower = text.toLowerCase();
  // Case expansion can invalidate offsets. Preserve the safe prefix in that case.
  if (lower.length !== text.length) return undefined;
  const rawHits: Array<{
    termIndex: number;
    utf16Start: number;
    utf16End: number;
    termCodePoints: number;
  }> = [];
  for (let termIndex = 0; termIndex < terms.length; termIndex++) {
    const term = terms[termIndex]!;
    const termCodePoints = Array.from(term).length;
    let fromIndex = 0;
    let count = 0;
    while (count < MAX_HITS_PER_TERM) {
      const idx = lower.indexOf(term, fromIndex);
      if (idx < 0) break;
      rawHits.push({ termIndex, utf16Start: idx, utf16End: idx + term.length, termCodePoints });
      fromIndex = idx + term.length;
      count++;
    }
  }
  if (!rawHits.length) return undefined;
  const points = Array.from(text);
  const offsets = mapUtf16ToCodePoints(
    points,
    rawHits.flatMap((h) => [h.utf16Start, h.utf16End]),
  );
  const hits = rawHits
    .map((h) => ({
      termIndex: h.termIndex,
      termCodePoints: h.termCodePoints,
      start: offsets.get(h.utf16Start)!,
      end: offsets.get(h.utf16End)!,
    }))
    .sort((a, b) => a.start - b.start || b.termCodePoints - a.termCodePoints);

  const maxSpan = Math.max(1, windowCodePoints - 2);
  let best: {
    start: number;
    end: number;
    distinct: number;
    matchedPoints: number;
    span: number;
  } | null = null;
  for (let i = 0; i < hits.length; i++) {
    const seen = new Map<number, number>();
    let maxEnd = hits[i]!.end;
    for (let j = i; j < hits.length; j++) {
      const hit = hits[j]!;
      const nextEnd = Math.max(maxEnd, hit.end);
      const span = nextEnd - hits[i]!.start;
      if (span > maxSpan) break;
      maxEnd = nextEnd;
      if (!seen.has(hit.termIndex)) seen.set(hit.termIndex, hit.termCodePoints);
      let matchedPoints = 0;
      for (const len of seen.values()) matchedPoints += len;
      const candidate = {
        start: hits[i]!.start,
        end: maxEnd,
        distinct: seen.size,
        matchedPoints,
        span,
      };
      if (
        !best ||
        candidate.distinct > best.distinct ||
        (candidate.distinct === best.distinct &&
          (candidate.matchedPoints > best.matchedPoints ||
            (candidate.matchedPoints === best.matchedPoints &&
              (candidate.span < best.span ||
                (candidate.span === best.span && candidate.start < best.start)))))
      ) {
        best = candidate;
      }
    }
  }
  if (best) return [best.start, best.end];
  // Single longest hit fallback when even one term exceeds maxSpan.
  let longest = hits[0]!;
  for (const hit of hits) {
    if (hit.termCodePoints > longest.termCodePoints) longest = hit;
  }
  return [longest.start, longest.end];
}

export function sliceFocusedPreview(
  text: string,
  limit: number,
  matchOrQuery?: readonly [number, number] | string,
): FocusedPreviewSlice {
  const points = Array.from(text);
  if (limit === 1) {
    const first = points[0] ?? "";
    return {
      text: first,
      bodyLength: first.length,
      startOffset: 0,
      endOffset: first ? 1 : 0,
      totalCodePoints: points.length,
      truncatedStart: false,
      truncatedEnd: points.length > 1,
    };
  }
  const prefix = sentenceAlignedPreview(text, limit);
  const prefixEndOffset =
    prefix === text ? points.length : Math.max(0, Array.from(prefix).length - 1);
  const prefixSlice: FocusedPreviewSlice = {
    text: prefix,
    bodyLength: prefix.length,
    startOffset: 0,
    endOffset: prefixEndOffset,
    totalCodePoints: points.length,
    truncatedStart: false,
    truncatedEnd: prefix !== text,
  };
  if (prefix === text || limit < 3 || !matchOrQuery) return prefixSlice;
  const width = Array.from(prefix).length;
  const match =
    typeof matchOrQuery === "string" ? findBestMatchSpan(text, matchOrQuery, width) : matchOrQuery;
  if (!match) return prefixSlice;
  const [from, to] = match;
  if (to < width || to - from > width - 2) return prefixSlice;
  // Moving the window must not displace a different row. Keep both the original
  // code-point cap and the UTF-16 cost of the sentence-aligned prefix.
  const start = Math.min(
    points.length - width + 1,
    Math.max(0, Math.floor((from + to - width + 2) / 2)),
  );
  let left = start;
  let right = start + width - 2;
  if (right >= points.length - 1) right = points.length;

  // Align left/right edges to avoid splitting ASCII words mid-token while keeping [from, to].
  if (left > 0 && isAsciiWord(points[left - 1]!) && isAsciiWord(points[left]!)) {
    let shifted = left;
    while (
      shifted < from &&
      shifted - left < MAX_BOUNDARY_SHIFT &&
      isAsciiWord(points[shifted - 1]!) &&
      isAsciiWord(points[shifted]!)
    ) {
      shifted++;
    }
    if (!isAsciiWord(points[shifted - 1]!) || !isAsciiWord(points[shifted]!)) {
      left = shifted;
    }
  }
  if (right < points.length && isAsciiWord(points[right - 1]!) && isAsciiWord(points[right]!)) {
    let shifted = right;
    while (
      shifted > to &&
      right - shifted < MAX_BOUNDARY_SHIFT &&
      isAsciiWord(points[shifted - 1]!) &&
      isAsciiWord(points[shifted]!)
    ) {
      shifted--;
    }
    if (!isAsciiWord(points[shifted - 1]!) || !isAsciiWord(points[shifted]!)) {
      right = shifted;
    }
  }

  let cost = points.slice(left, right).join("").length + 1 + Number(right < points.length);
  while (cost > prefix.length) {
    if (left < from) cost -= points[left++]!.length;
    else if (right > to) {
      if (right === points.length) cost++; // The new trailing ellipsis occupies one unit.
      right--;
      cost -= points[right]!.length;
    } else return prefixSlice;
  }
  const body = points.slice(left, right).join("").trim();
  const rendered = (left > 0 ? "…" : "") + body + (right < points.length ? "…" : "");
  return {
    text: rendered,
    bodyLength: rendered.length,
    startOffset: left,
    endOffset: right,
    totalCodePoints: points.length,
    truncatedStart: left > 0,
    truncatedEnd: right < points.length,
  };
}

export function focusedPreview(
  text: string,
  limit: number,
  matchOrQuery?: readonly [number, number] | string,
): string {
  return sliceFocusedPreview(text, limit, matchOrQuery).text;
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
