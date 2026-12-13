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

interface RawHit {
  readonly termIndex: number;
  readonly utf16Start: number;
  readonly utf16End: number;
  readonly termCodePoints: number;
}

interface CodePointHit {
  readonly termIndex: number;
  readonly termCodePoints: number;
  readonly start: number;
  readonly end: number;
}

interface SpanScore {
  readonly start: number;
  readonly end: number;
  readonly distinct: number;
  readonly matchedPoints: number;
  readonly span: number;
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

function splitsAsciiWord(points: readonly string[], index: number): boolean {
  if (index <= 0 || index >= points.length) return false;
  return ASCII_WORD_RE.test(points[index - 1]!) && ASCII_WORD_RE.test(points[index]!);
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

function collectRawHits(lower: string, terms: readonly string[]): RawHit[] {
  const rawHits: RawHit[] = [];
  for (let termIndex = 0; termIndex < terms.length; termIndex++) {
    const term = terms[termIndex]!;
    const termCodePoints = Array.from(term).length;
    let fromIndex = 0;
    for (let count = 0; count < MAX_HITS_PER_TERM; count++) {
      const idx = lower.indexOf(term, fromIndex);
      if (idx < 0) break;
      rawHits.push({ termIndex, utf16Start: idx, utf16End: idx + term.length, termCodePoints });
      fromIndex = idx + term.length;
    }
  }
  return rawHits;
}

function toCodePointHits(text: string, rawHits: readonly RawHit[]): CodePointHit[] {
  const points = Array.from(text);
  const offsets = mapUtf16ToCodePoints(
    points,
    rawHits.flatMap((hit) => [hit.utf16Start, hit.utf16End]),
  );
  return rawHits
    .map((hit) => ({
      termIndex: hit.termIndex,
      termCodePoints: hit.termCodePoints,
      start: offsets.get(hit.utf16Start)!,
      end: offsets.get(hit.utf16End)!,
    }))
    .sort((a, b) => a.start - b.start || b.termCodePoints - a.termCodePoints);
}

function isBetterSpan(candidate: SpanScore, best: SpanScore | null): boolean {
  if (!best) return true;
  if (candidate.distinct !== best.distinct) return candidate.distinct > best.distinct;
  if (candidate.matchedPoints !== best.matchedPoints) {
    return candidate.matchedPoints > best.matchedPoints;
  }
  if (candidate.span !== best.span) return candidate.span < best.span;
  return candidate.start < best.start;
}

function bestWindowFrom(
  hits: readonly CodePointHit[],
  startIdx: number,
  maxSpan: number,
): SpanScore | null {
  const seen = new Map<number, number>();
  const windowStart = hits[startIdx]!.start;
  let maxEnd = hits[startIdx]!.end;
  let matchedPoints = 0;
  let best: SpanScore | null = null;

  for (let j = startIdx; j < hits.length; j++) {
    const hit = hits[j]!;
    const nextEnd = Math.max(maxEnd, hit.end);
    const span = nextEnd - windowStart;
    if (span > maxSpan) break;
    maxEnd = nextEnd;
    if (!seen.has(hit.termIndex)) {
      seen.set(hit.termIndex, hit.termCodePoints);
      matchedPoints += hit.termCodePoints;
    }
    const candidate: SpanScore = {
      start: windowStart,
      end: maxEnd,
      distinct: seen.size,
      matchedPoints,
      span,
    };
    if (isBetterSpan(candidate, best)) best = candidate;
  }
  return best;
}

function longestHitSpan(hits: readonly CodePointHit[]): readonly [number, number] {
  let longest = hits[0]!;
  for (const hit of hits) {
    if (hit.termCodePoints > longest.termCodePoints) longest = hit;
  }
  return [longest.start, longest.end];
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
  const rawHits = collectRawHits(lower, terms);
  if (!rawHits.length) return undefined;

  const hits = toCodePointHits(text, rawHits);
  const maxSpan = Math.max(1, windowCodePoints - 2);
  let best: SpanScore | null = null;
  for (let i = 0; i < hits.length; i++) {
    const candidate = bestWindowFrom(hits, i, maxSpan);
    if (candidate && isBetterSpan(candidate, best)) best = candidate;
  }
  return best ? [best.start, best.end] : longestHitSpan(hits);
}

function makePrefixSlice(
  text: string,
  points: readonly string[],
  limit: number,
): { prefix: string; slice: FocusedPreviewSlice } {
  const prefix = sentenceAlignedPreview(text, limit);
  const endOffset = prefix === text ? points.length : Math.max(0, Array.from(prefix).length - 1);
  return {
    prefix,
    slice: {
      text: prefix,
      bodyLength: prefix.length,
      startOffset: 0,
      endOffset,
      totalCodePoints: points.length,
      truncatedStart: false,
      truncatedEnd: prefix !== text,
    },
  };
}

function alignEdge(points: readonly string[], edge: number, bound: number, step: 1 | -1): number {
  if (!splitsAsciiWord(points, edge)) return edge;
  let shifted = edge;
  const withinMargin = () => Math.abs(shifted - edge) < MAX_BOUNDARY_SHIFT;
  const withinBound = () => (step > 0 ? shifted < bound : shifted > bound);
  while (withinBound() && withinMargin() && splitsAsciiWord(points, shifted)) {
    shifted += step;
  }
  return splitsAsciiWord(points, shifted) ? edge : shifted;
}

function fitUtf16Budget(
  points: readonly string[],
  initialLeft: number,
  initialRight: number,
  from: number,
  to: number,
  maxCost: number,
): readonly [number, number] | null {
  let left = initialLeft;
  let right = initialRight;
  let cost =
    points.slice(left, right).join("").length + Number(left > 0) + Number(right < points.length);
  while (cost > maxCost) {
    if (left < from) {
      cost -= points[left++]!.length;
    } else if (right > to) {
      if (right === points.length) cost++; // The new trailing ellipsis occupies one unit.
      cost -= points[--right]!.length;
    } else {
      return null;
    }
  }
  return [left, right];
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
  const { prefix, slice: prefixSlice } = makePrefixSlice(text, points, limit);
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
  const rawRight = start + width - 2 >= points.length - 1 ? points.length : start + width - 2;
  const alignedLeft = alignEdge(points, start, from, 1);
  const alignedRight = alignEdge(points, rawRight, to, -1);
  const fitted = fitUtf16Budget(points, alignedLeft, alignedRight, from, to, prefix.length);
  if (!fitted) return prefixSlice;

  const [left, right] = fitted;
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
