// Absolute-only interval capture for the offline scorecard experiment.
import {
  eventWindowEnd,
  eventWindowStart,
  normalizeAbsoluteEventTime,
} from "../../../src/engine/event-time.ts";

const DAY_MS = 86_400_000;
const ABSOLUTE_CLOCK = new Date("2000-01-01T00:00:00Z");
const YEAR = "(?:19|20|21)[0-9]{2}";
const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const ORDINAL = "[0-9]{1,2}(?:st|nd|rd|th)?";
const ABSOLUTE = new RegExp(
  String.raw`(?<![0-9])(?:${YEAR}-[0-9]{1,2}(?:-[0-9]{1,2})?|\b${MONTH}\.?\s+(?:${ORDINAL},?\s+)?${YEAR}|\b${ORDINAL}\s+${MONTH}\.?\s+${YEAR}|${YEAR}\s*年(?:\s*[0-9]{1,2}\s*月(?:\s*[0-9]{1,2}\s*[日号])?)?|\b${YEAR}\b)(?![0-9])`,
  "giu",
);
const CALENDAR_YEAR_PREFIX =
  /\b(?:in|during|throughout|over|from|between|to|and|after|before|since|until|by|as of|as at)\s*$/iu;
const EN_RANGE = /\b(?:from|between)\s*$/iu;
const CONNECTOR = /^\s*(?:to|and|through|until|–|—)\s*$/iu;
const UNANCHORED_OFFSET =
  /\b(?:[0-9]+|one|two|three|four|five|six|seven)\s+(?:days?|weeks?|months?|years?)\s*$/iu;

type DayInterval = readonly [start: number, endExclusive: number];
type Mention = { start: number; end: number; interval: DayInterval };
type QueryScope = { kind: "bounded" | "before" | "after" | "asOf"; interval: DayInterval };

function calendarInterval(raw: string): DayInterval | null {
  const date = raw
    .replace(/(\d)(?:st|nd|rd|th)\b/giu, "$1")
    .replace(/([a-z])\./giu, "$1")
    .replace(/^([0-9]{1,2})\s+([a-z]+)\s+([0-9]{4})$/iu, "$2 $1, $3")
    .replace(/^([0-9]{4})-([0-9]{1,2})$/u, "$1年$2月")
    .replace(/^([0-9]{4})$/u, "$1年");
  const start = eventWindowStart(date, ABSOLUTE_CLOCK, "UTC");
  const end = eventWindowEnd(date, ABSOLUTE_CLOCK, "UTC");
  if (!start || !end) return null;
  const a = Math.floor(Date.parse(start) / DAY_MS);
  const b = Math.floor(Date.parse(end) / DAY_MS) + 1;
  return Number.isFinite(a) && Number.isFinite(b) && a < b ? [a, b] : null;
}

function absoluteMentions(text: string): Mention[] {
  const mentions: Mention[] = [];
  for (const match of text.matchAll(ABSOLUTE)) {
    const raw = match[0];
    const start = match.index;
    if (
      /^[0-9]{4}$/.test(raw) &&
      text.trim() !== raw &&
      !CALENDAR_YEAR_PREFIX.test(text.slice(0, start))
    ) {
      continue;
    }
    const interval = calendarInterval(raw);
    if (interval) mentions.push({ start, end: start + raw.length, interval });
  }
  return mentions;
}

function boundedRange(text: string, a: Mention, b: Mention): DayInterval | null {
  const preceding = text.slice(0, a.start);
  const between = text.slice(a.end, b.start);
  const explicit =
    (EN_RANGE.test(preceding) && CONNECTOR.test(between)) || /^\s*(?:到|至|–|—)\s*$/u.test(between);
  return explicit && a.interval[0] < b.interval[1] ? [a.interval[0], b.interval[1]] : null;
}

export function queryScope(text: string): QueryScope | null {
  const found = absoluteMentions(text);
  if (found.length === 2) {
    const interval = boundedRange(text, found[0]!, found[1]!);
    return interval ? { kind: "bounded", interval } : null;
  }
  if (found.length !== 1) return null;
  const { start, interval } = found[0]!;
  const prefix = text.slice(0, start);
  if (/\b(?:as of|as at|by|until|up to)\s*$/iu.test(prefix) || /截至|截止到/u.test(prefix)) {
    return { kind: "asOf", interval };
  }
  const relative = prefix.match(/\b(before|after|since)\s*$/iu);
  if (!relative) return { kind: "bounded", interval };
  if (UNANCHORED_OFFSET.test(prefix.slice(0, relative.index))) return null;
  return { kind: relative[1]!.toLowerCase() === "before" ? "before" : "after", interval };
}

export function statementIntervals(text: string): DayInterval[] {
  const mentions = absoluteMentions(text);
  const intervals: DayInterval[] = [];
  for (let i = 0; i < mentions.length; i += 1) {
    const a = mentions[i]!;
    const b = mentions[i + 1];
    const range = b && boundedRange(text, a, b);
    intervals.push(range || a.interval);
    if (range) i += 1;
  }
  return intervals;
}

export function structuredEventDay(eventTime: string | null): DayInterval | null {
  const iso = normalizeAbsoluteEventTime(eventTime);
  if (!iso) return null;
  const day = Math.floor(Date.parse(iso) / DAY_MS);
  return Number.isFinite(day) ? [day, day + 1] : null;
}
