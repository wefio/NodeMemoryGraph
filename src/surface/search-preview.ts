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
const MIN_MULTI_SNIPPET_WIDTH = 48;
const MERGE_GAP_CODE_POINTS = 6;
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

function collectQueryHits(text: string, query: string): readonly CodePointHit[] {
  const terms = searchTerms(query.toLowerCase())
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_TERMS);
  if (!terms.length) return [];
  const lower = text.toLowerCase();
  // Case expansion can invalidate offsets. Preserve the safe prefix in that case.
  if (lower.length !== text.length) return [];
  const rawHits = collectRawHits(lower, terms);
  if (!rawHits.length) return [];
  return toCodePointHits(text, rawHits);
}

function bestSpanFromHits(
  hits: readonly CodePointHit[],
  windowCodePoints: number,
): readonly [number, number] | undefined {
  if (!hits.length) return undefined;
  const maxSpan = Math.max(1, windowCodePoints - 2);
  let best: SpanScore | null = null;
  for (let i = 0; i < hits.length; i++) {
    const candidate = bestWindowFrom(hits, i, maxSpan);
    if (candidate && isBetterSpan(candidate, best)) best = candidate;
  }
  return best ? [best.start, best.end] : longestHitSpan(hits);
}

export function findBestMatchSpan(
  text: string,
  query: string,
  windowCodePoints = DEFAULT_MATCH_WINDOW_CODE_POINTS,
): readonly [number, number] | undefined {
  return bestSpanFromHits(collectQueryHits(text, query), windowCodePoints);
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

function singleWindowSlice(
  points: readonly string[],
  width: number,
  maxUtf16: number,
  match: readonly [number, number],
): FocusedPreviewSlice | null {
  const [from, to] = match;
  if (to - from > width - 2) return null;
  const start = Math.min(
    points.length - width + 1,
    Math.max(0, Math.floor((from + to - width + 2) / 2)),
  );
  const rawRight = start + width - 2 >= points.length - 1 ? points.length : start + width - 2;
  const alignedLeft = alignEdge(points, start, from, 1);
  const alignedRight = alignEdge(points, rawRight, to, -1);
  const fitted = fitUtf16Budget(points, alignedLeft, alignedRight, from, to, maxUtf16);
  if (!fitted) return null;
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

function centerCoreSpan(
  core: readonly [number, number],
  budget: number,
  totalLength: number,
): readonly [number, number] {
  const coreLen = core[1] - core[0];
  const extra = Math.max(0, budget - coreLen);
  const left = Math.max(0, core[0] - Math.floor(extra / 2));
  const right = Math.min(totalLength, left + Math.max(coreLen, budget));
  return [Math.max(0, right - Math.max(coreLen, budget)), right];
}

function twoSpanCost(
  points: readonly string[],
  l1: number,
  r1: number,
  l2: number,
  r2: number,
): { cp: number; utf16: number } {
  const lead = Number(l1 > 0);
  const tail = Number(r2 < points.length);
  const cp = lead + (r1 - l1) + 1 + (r2 - l2) + tail;
  const s1 = points.slice(l1, r1).join("").length;
  const s2 = points.slice(l2, r2).join("").length;
  return { cp, utf16: lead + s1 + 1 + s2 + tail };
}

function shrinkLongestMargin(
  bounds: [number, number, number, number],
  core1: readonly [number, number],
  core2: readonly [number, number],
): boolean {
  const margins: readonly [number, number][] = [
    [bounds[0] < core1[0] ? core1[0] - bounds[0] : 0, 0],
    [bounds[1] > core1[1] ? bounds[1] - core1[1] : 0, 1],
    [bounds[2] < core2[0] ? core2[0] - bounds[2] : 0, 2],
    [bounds[3] > core2[1] ? bounds[3] - core2[1] : 0, 3],
  ];
  let bestSlot = -1;
  let bestLen = 0;
  for (const [len, slot] of margins) {
    if (len > bestLen) {
      bestLen = len;
      bestSlot = slot;
    }
  }
  if (bestSlot < 0) return false;
  bounds[bestSlot] = bounds[bestSlot]! + (bestSlot === 0 || bestSlot === 2 ? 1 : -1);
  return true;
}

function fitTwoSpanBudget(
  points: readonly string[],
  initial: readonly [number, number, number, number],
  core1: readonly [number, number],
  core2: readonly [number, number],
  maxCp: number,
  maxUtf16: number,
): readonly [number, number, number, number] | null {
  const bounds: [number, number, number, number] = [...initial];
  for (;;) {
    const cost = twoSpanCost(points, bounds[0], bounds[1], bounds[2], bounds[3]);
    if (cost.cp <= maxCp && cost.utf16 <= maxUtf16) return bounds;
    if (!shrinkLongestMargin(bounds, core1, core2)) return null;
  }
}

function uncoveredHits(
  hits: readonly CodePointHit[],
  windowStart: number,
  windowEnd: number,
): CodePointHit[] {
  const covered = new Set<number>();
  for (const hit of hits) {
    if (hit.start >= windowStart && hit.end <= windowEnd) covered.add(hit.termIndex);
  }
  return hits.filter((hit) => !covered.has(hit.termIndex));
}

function tryMultiSnippetSlice(
  points: readonly string[],
  maxUtf16: number,
  width: number,
  hits: readonly CodePointHit[],
  primary: readonly [number, number],
): FocusedPreviewSlice | null {
  if (width < MIN_MULTI_SNIPPET_WIDTH || hits.length < 2) return null;
  const coverStart = primary[1] < width ? 0 : primary[0];
  const coverEnd = primary[1] < width ? width : primary[1];
  const remaining = uncoveredHits(hits, coverStart, coverEnd);
  if (!remaining.length) return null;
  const secondary = bestSpanFromHits(remaining, Math.max(12, Math.floor(width / 2)));
  if (!secondary) return null;

  const [core1, core2] = primary[0] <= secondary[0] ? [primary, secondary] : [secondary, primary];
  const half = Math.floor((width - 3) / 2);
  const [rawL1, rawR1] = centerCoreSpan(core1, half, points.length);
  const [rawL2, rawR2] = centerCoreSpan(core2, width - 3 - half, points.length);
  if (rawR1 + MERGE_GAP_CODE_POINTS >= rawL2) {
    return singleWindowSlice(points, width, maxUtf16, [core1[0], Math.max(core1[1], core2[1])]);
  }

  const l1 = alignEdge(points, rawL1, core1[0], 1);
  const r1 = alignEdge(points, Math.min(rawR1, core2[0] - 1), core1[1], -1);
  const l2 = alignEdge(points, Math.max(rawL2, r1 + 1), core2[0], 1);
  const r2 = alignEdge(points, rawR2, core2[1], -1);
  if (r1 >= l2) {
    return singleWindowSlice(points, width, maxUtf16, [core1[0], Math.max(core1[1], core2[1])]);
  }

  const fitted = fitTwoSpanBudget(points, [l1, r1, l2, r2], core1, core2, width, maxUtf16);
  if (!fitted) return null;
  const [fl1, fr1, fl2, fr2] = fitted;
  const seg1 = points.slice(fl1, fr1).join("").trim();
  const seg2 = points.slice(fl2, fr2).join("").trim();
  const rendered = (fl1 > 0 ? "…" : "") + seg1 + "…" + seg2 + (fr2 < points.length ? "…" : "");
  return {
    text: rendered,
    bodyLength: rendered.length,
    startOffset: fl1,
    endOffset: fr2,
    totalCodePoints: points.length,
    truncatedStart: fl1 > 0,
    truncatedEnd: fr2 < points.length,
  };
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
  const hits = typeof matchOrQuery === "string" ? collectQueryHits(text, matchOrQuery) : [];
  const match = typeof matchOrQuery === "string" ? bestSpanFromHits(hits, width) : matchOrQuery;
  if (!match) return prefixSlice;

  if (typeof matchOrQuery === "string") {
    const multi = tryMultiSnippetSlice(points, prefix.length, width, hits, match);
    if (multi) return multi;
  }

  if (match[1] < width) return prefixSlice;
  return singleWindowSlice(points, width, prefix.length, match) ?? prefixSlice;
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
