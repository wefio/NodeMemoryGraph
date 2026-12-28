export type CalendarWindow = readonly [year: number, month: number, day: number];

export const DEFAULT_CALENDAR_WINDOW_WEIGHT = 0.6;

const DAY_MS = 86_400_000;

const MONTH_FULL = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const MONTH_MAP = buildMonthMap();
const MONTH_ALT = [...MONTH_MAP.keys()].sort((a, b) => b.length - a.length).join("|");
const DAY_PAT = "(?:0?[1-9]|[12]\\d|3[01])";
const YEAR_PAT = "(?:19\\d{2}|20\\d{2})";
const ORD_PAT = "(?:st|nd|rd|th)?";

const DATE_PAT = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:` +
    `(?<iso>${YEAR_PAT}-\\d{1,2}-\\d{1,2})` +
    `|(?<d1>${DAY_PAT})${ORD_PAT}\\s+(?<m1>${MONTH_ALT})\\.?(?:[ ,]+(?<y1>${YEAR_PAT}))?` +
    `|(?<m2>${MONTH_ALT})\\.?(?:\\s+(?<d2>${DAY_PAT})${ORD_PAT}(?!\\d))?(?:(?:,?\\s+|\\s+of\\s+)(?<y2>${YEAR_PAT}))?` +
    `|(?<y3>${YEAR_PAT})` +
    `)(?![\\p{L}\\p{N}_])`,
  "giu",
);

const REL_PAT =
  /\b(?:today|yesterday|tomorrow|(?:last|this|next)\s+(?:weekend|week|month|year))\b/gi;
const COMPARE_PAT =
  /\b(?:before|after|between|since|until|as of|prior to|later than|earlier than|by)\b/i;
const MODAL_MAY_PREFIX = /\b(?:in|on|of|during|late|early|mid)\s*$/i;
const ISO_PREFIX_PAT = /^(\d{4})-(\d{2})-(\d{2})/;
const TZ_SUFFIX_PAT = /[+-]\d{2}:\d{2}$/;

function buildMonthMap(): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < 12; i++) {
    map.set(MONTH_FULL[i]!.toLowerCase(), i + 1);
    map.set(MONTH_ABBR[i]!.toLowerCase(), i + 1);
  }
  map.set("sept", 9);
  return map;
}

function isValidYmd(year: number, month: number, day: number): boolean {
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayToMs(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day);
}

function parseIsoGroup(iso: string): CalendarWindow | null {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return isValidYmd(y, m, d) ? [y, m, d] : null;
}

function firstNumber(values: readonly (string | undefined)[]): number {
  for (const value of values) {
    if (value) return Number(value);
  }
  return 0;
}

function isBareModalMay(window: CalendarWindow, source: string, index: number): boolean {
  return (
    window[0] === 0 &&
    window[1] === 5 &&
    window[2] === 0 &&
    !MODAL_MAY_PREFIX.test(source.slice(0, index))
  );
}

function parseDateMatch(
  groups: Record<string, string | undefined>,
  source: string,
  index: number,
): CalendarWindow | null {
  if (groups.iso) return parseIsoGroup(groups.iso);
  const year = firstNumber([groups.y1, groups.y2, groups.y3]);
  const monthToken = groups.m1 ?? groups.m2;
  const month = monthToken ? (MONTH_MAP.get(monthToken.toLowerCase()) ?? 0) : 0;
  const day = firstNumber([groups.d1, groups.d2]);
  const window: CalendarWindow = [year, month, day];
  if (isBareModalMay(window, source, index)) return null;
  if (day && !isValidYmd(year || 2000, month, day)) return null;
  return window;
}

function extractAbsoluteDates(text: string): CalendarWindow[] {
  if (!text) return [];
  const seen = new Set<string>();
  const result: CalendarWindow[] = [];
  DATE_PAT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DATE_PAT.exec(text)) !== null) {
    const parsed = parseDateMatch(match.groups ?? {}, text, match.index);
    if (!parsed) continue;
    const key = `${parsed[0]}-${parsed[1]}-${parsed[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(parsed);
    }
  }
  return result;
}

/**
 * Extracts a single unambiguous calendar window from a query.
 * Returns null for multi-date, relative, or comparison/cutoff queries (including `by <date>`).
 */
export function parseCalendarQueryWindow(query: string): CalendarWindow | null {
  if (!query) return null;
  const dates = extractAbsoluteDates(query);
  REL_PAT.lastIndex = 0;
  if (dates.length !== 1 || COMPARE_PAT.test(query) || REL_PAT.test(query)) return null;
  return dates[0]!;
}

function parseStampUtc(raw: string | null | undefined): CalendarWindow | null {
  if (!raw) return null;
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T");
  const normalized = iso.endsWith("Z") || TZ_SUFFIX_PAT.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) {
    const match = ISO_PREFIX_PAT.exec(raw);
    if (!match) return null;
    const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
    return isValidYmd(y, m, d) ? [y, m, d] : null;
  }
  const dt = new Date(ms);
  return [dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()];
}

function withinWindow(day: CalendarWindow, win: CalendarWindow): boolean {
  return (
    (win[0] === 0 || day[0] === win[0]) &&
    (win[1] === 0 || day[1] === win[1]) &&
    (win[2] === 0 || day[2] === win[2])
  );
}

function explicitDateState(actual: CalendarWindow, win: CalendarWindow): -1 | 0 | 1 {
  for (let i = 0; i < 3; i++) {
    if (actual[i]! && win[i]! && actual[i]! !== win[i]!) return -1;
  }
  for (let i = 0; i < 3; i++) {
    if (win[i]! && actual[i]! !== win[i]!) return 0;
  }
  return 1;
}

function relativeUnitBounds(
  unit: string,
  delta: number,
  anchor: CalendarWindow,
  baseMs: number,
): readonly [number, number] {
  if (unit === "week" || unit === "weekend") {
    const weekday = (new Date(baseMs).getUTCDay() + 6) % 7;
    const start = baseMs - weekday * DAY_MS + delta * 7 * DAY_MS;
    return [start + (unit === "weekend" ? 5 * DAY_MS : 0), start + 6 * DAY_MS];
  }
  if (unit === "month") {
    const totalMonths = anchor[0] * 12 + (anchor[1] - 1) + delta;
    const year = Math.floor(totalMonths / 12);
    const month = (totalMonths % 12) + 1;
    return [dayToMs(year, month, 1), dayToMs(year, month, daysInMonth(year, month))];
  }
  return [dayToMs(anchor[0] + delta, 1, 1), dayToMs(anchor[0] + delta, 12, 31)];
}

function relativeIntervalMs(phrase: string, anchor: CalendarWindow): readonly [number, number] {
  const lower = phrase.toLowerCase();
  const baseMs = dayToMs(anchor[0], anchor[1], anchor[2]);
  if (lower === "today") return [baseMs, baseMs];
  if (lower === "yesterday") return [baseMs - DAY_MS, baseMs - DAY_MS];
  if (lower === "tomorrow") return [baseMs + DAY_MS, baseMs + DAY_MS];
  const [modifier, unit] = lower.split(/\s+/);
  const delta = modifier === "last" ? -1 : modifier === "this" ? 0 : 1;
  return relativeUnitBounds(unit ?? "year", delta, anchor, baseMs);
}

function recurringYearOverlapDays(loMs: number, hiMs: number, month: number, day: number): number {
  const loYear = new Date(loMs).getUTCFullYear();
  const hiYear = new Date(hiMs).getUTCFullYear();
  let overlapDays = 0;
  for (let year = loYear; year <= hiYear; year++) {
    const d1 = day || 1;
    const d2 = day || daysInMonth(year, month);
    if (!isValidYmd(year, month, d1) || !isValidYmd(year, month, d2)) continue;
    const oLo = Math.max(loMs, dayToMs(year, month, d1));
    const oHi = Math.min(hiMs, dayToMs(year, month, d2));
    if (oHi >= oLo) overlapDays += Math.round((oHi - oLo) / DAY_MS) + 1;
  }
  return overlapDays;
}

function intervalState(loMs: number, hiMs: number, win: CalendarWindow): -1 | 0 | 1 {
  const [wy, wm, wd] = win;
  if (wy) {
    const aMs = dayToMs(wy, wm || 1, wd || 1);
    const bMs = dayToMs(wy, wm || 12, wd || daysInMonth(wy, wm || 12));
    if (hiMs < aMs || loMs > bMs) return -1;
    return aMs <= loMs && hiMs <= bMs ? 1 : 0;
  }
  const span = Math.round((hiMs - loMs) / DAY_MS) + 1;
  const overlapDays = recurringYearOverlapDays(loMs, hiMs, wm, wd);
  if (overlapDays === span) return 1;
  return overlapDays === 0 ? -1 : 0;
}

function evaluateDocumentDateMatch(
  body: string,
  day: CalendarWindow | null,
  win: CalendarWindow,
): { readonly inEvent: boolean; readonly inDocument: boolean } {
  let hasPos = false;
  let hasNeg = false;
  for (const actual of extractAbsoluteDates(body)) {
    const state = explicitDateState(actual, win);
    if (state === 1) hasPos = true;
    else if (state === -1) hasNeg = true;
  }
  if (day) {
    REL_PAT.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = REL_PAT.exec(body)) !== null) {
      const [loMs, hiMs] = relativeIntervalMs(match[0], day);
      const state = intervalState(loMs, hiMs, win);
      if (state === 1) hasPos = true;
      else if (state === -1) hasNeg = true;
    }
  }
  const conflictE = !hasPos && hasNeg;
  return {
    inEvent: hasPos,
    inDocument: day !== null && withinWindow(day, win) && !conflictE,
  };
}

function addWeightedCalendarBonuses(
  scores: Float64Array,
  inD: Uint8Array,
  inE: Uint8Array,
  countD: number,
  countE: number,
  weight: number,
): void {
  const n = scores.length;
  const bonusD = Math.log((n + 1) / (countD + 1));
  const bonusE = Math.log((n + 1) / (countE + 1));
  for (let i = 0; i < n; i++) {
    const dScore = inD[i] ? bonusD : 0;
    const eScore = inE[i] ? bonusE : 0;
    const bonus = dScore > eScore ? dScore : eScore;
    if (bonus > 0) scores[i] = scores[i]! + weight * bonus;
  }
}

/**
 * Adds a sparse Calendar D/E boost to Stage-1 scores when the query names one unambiguous
 * calendar window. Channel D rewards records written in-window unless the text cites a
 * conflicting out-of-window date; Channel E rewards explicit or resolved relative event dates.
 */
export function applyCalendarWindowBoost(
  scores: Float64Array,
  queryText: string | undefined,
  itemAt: (index: number) => { readonly statement: string; readonly eventTime?: string | null },
  weight = DEFAULT_CALENDAR_WINDOW_WEIGHT,
): void {
  const n = scores.length;
  if (n === 0 || !queryText || !(weight > 0)) return;
  const win = parseCalendarQueryWindow(queryText);
  if (!win) return;

  const inD = new Uint8Array(n);
  const inE = new Uint8Array(n);
  let countD = 0;
  let countE = 0;
  for (let i = 0; i < n; i++) {
    const item = itemAt(i);
    const match = evaluateDocumentDateMatch(item.statement, parseStampUtc(item.eventTime), win);
    if (match.inEvent) {
      inE[i] = 1;
      countE++;
    }
    if (match.inDocument) {
      inD[i] = 1;
      countD++;
    }
  }
  if (countD > 0 || countE > 0)
    addWeightedCalendarBonuses(scores, inD, inE, countD, countE, weight);
}
