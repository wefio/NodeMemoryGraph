/** Deterministic scorer ported from official ScriptMem `src/score_mcq.py`. */

export type ScriptMemQaType = "single_choice" | "multi_select" | "ordering";

export interface ScriptMemPredictedLetters {
  letters: string[];
  malformed: boolean;
}

export interface ScriptMemScoredItem {
  work: string;
  qaType: string;
  score: number;
}

export interface ScriptMemBucketStats {
  n: number;
  correct: number;
  accuracy: number;
}

export interface ScriptMemSummary extends ScriptMemBucketStats {
  byWork: Record<string, ScriptMemBucketStats>;
  byType: Record<string, ScriptMemBucketStats>;
}

const ANSWER_RE = /^\s*([A-F])\./u;
const BOX_RE = /\\box(?:ed)?\{([^}]*)(?:\}|$)/gu;
const PAREN_GROUP_RE = /[([]([^)\]]*)[)\]]/gu;
const OPTION_TOKEN_RE = /\([^)]*\)|\[[^\]]*\]/gu;
const BARE_LETTERS_RE = /^[A-Fa-f]{1,5}$/u;
const ADJACENT_PAREN_RE = /\(\s*[A-Fa-f]\s*\)\(\s*[A-Fa-f]\s*\)/u;
const ADJACENT_BRACKET_RE = /\[\s*[A-Fa-f]\s*\]\[\s*[A-Fa-f]\s*\]/u;
const SINGLE_LETTER_RE = /^([A-Fa-f])$/u;
const LABELED_TEXT_RE = /^([A-Fa-f])\s*[.:]\s*.+$/u;
const ALPHA_SPACE_RE = /^[A-Za-z ]+$/u;
const VALID_OPTIONS = new Set(["A", "B", "C", "D", "E", "F"]);

export function goldLetters(answer: unknown): string[] {
  const parts = Array.isArray(answer) ? answer : [answer];
  const letters: string[] = [];
  for (const part of parts) {
    const match = ANSWER_RE.exec(String(part));
    if (match?.[1]) letters.push(match[1]);
  }
  return letters;
}

export function normalizePredictionText(text: string): string {
  let cleaned = String(text ?? "").trim();
  const boxMatches = [...cleaned.matchAll(BOX_RE)];
  if (boxMatches.length > 0) {
    return (boxMatches[boxMatches.length - 1]?.[1] ?? "").trim();
  }
  const lower = cleaned.toLowerCase();
  const finalIndex = lower.indexOf("final answer:");
  if (finalIndex >= 0) {
    cleaned = cleaned.slice(finalIndex + "final answer:".length).trim();
  }
  const thinkIndex = cleaned.indexOf("</think>");
  if (thinkIndex >= 0) {
    cleaned = cleaned.slice(thinkIndex + "</think>".length).trim();
  }
  return cleaned;
}

export function predictedLetters(prediction: string, qaType = ""): ScriptMemPredictedLetters {
  const normalized = normalizePredictionText(prediction);
  if (!normalized) return { letters: [], malformed: false };
  if (qaType === "multi_select" || qaType === "ordering") {
    return predictedOrderedLetters(normalized);
  }
  return predictedOptionLetters(normalized);
}

function predictedOrderedLetters(prediction: string): ScriptMemPredictedLetters {
  const matches = [...prediction.matchAll(PAREN_GROUP_RE)];
  const content = matches.length > 0 ? (matches[matches.length - 1]?.[1] ?? "") : prediction;
  const letters = (content.match(/[A-Fa-f]/gu) ?? []).map((letter) => letter.toUpperCase());
  if (letters.length === 0) return { letters: [], malformed: false };
  return { letters, malformed: new Set(letters).size !== letters.length };
}

function predictedOptionLetters(prediction: string): ScriptMemPredictedLetters {
  if (BARE_LETTERS_RE.test(prediction)) {
    return { letters: [...prediction].map((ch) => ch.toUpperCase()), malformed: false };
  }
  if (ADJACENT_PAREN_RE.test(prediction) || ADJACENT_BRACKET_RE.test(prediction)) {
    return { letters: [], malformed: true };
  }
  const options = new Set<string>();
  for (const match of prediction.matchAll(OPTION_TOKEN_RE)) {
    const letter = extractOptionToken(match[0].slice(1, -1).trim());
    if (letter) options.add(letter);
  }
  return { letters: [...options].sort(), malformed: false };
}

function extractOptionToken(inner: string): string | null {
  if (!inner) return null;
  const single = SINGLE_LETTER_RE.exec(inner);
  if (single?.[1]) return single[1].toUpperCase();
  const labeled = LABELED_TEXT_RE.exec(inner);
  if (labeled?.[1]) return labeled[1].toUpperCase();
  return extractShortAlphaOption(inner);
}

function extractShortAlphaOption(inner: string): string | null {
  const lettersOnly = inner.replace(/[^A-Za-z]/gu, "");
  const first = inner[0]?.toUpperCase() ?? "";
  if (lettersOnly.length > 0 && lettersOnly.length <= 5 && VALID_OPTIONS.has(first)) {
    if (ALPHA_SPACE_RE.test(inner)) return first;
  }
  return null;
}

function scoreMultiSelect(gold: readonly string[], pred: readonly string[]): number {
  const goldSet = new Set(gold);
  const predSet = new Set(pred);
  if (goldSet.size === 0 || pred.length !== predSet.size || goldSet.size !== predSet.size) {
    return 0;
  }
  return [...goldSet].every((letter) => predSet.has(letter)) ? 1 : 0;
}

export function scoreScriptMemItem(
  qaType: string,
  gold: readonly string[],
  pred: readonly string[],
  malformed = false,
): number {
  if (malformed) return 0;
  if (qaType === "single_choice") {
    return gold.length === 1 && pred.length === 1 && gold[0] === pred[0] ? 1 : 0;
  }
  if (qaType === "multi_select") return scoreMultiSelect(gold, pred);
  if (qaType === "ordering") {
    return gold.length > 0 && gold.length === pred.length && gold.every((g, i) => g === pred[i])
      ? 1
      : 0;
  }
  throw new Error(`unsupported qa_type: ${qaType}`);
}

function toBucketStats(n: number, correct: number): ScriptMemBucketStats {
  return {
    n,
    correct,
    accuracy: n > 0 ? Number((correct / n).toFixed(4)) : 0,
  };
}

function addBucketCount(map: Map<string, { n: number; correct: number }>, key: string, ok: number) {
  const current = map.get(key) ?? { n: 0, correct: 0 };
  current.n += 1;
  current.correct += ok;
  map.set(key, current);
}

function finalizeBuckets(
  map: Map<string, { n: number; correct: number }>,
): Record<string, ScriptMemBucketStats> {
  const out: Record<string, ScriptMemBucketStats> = {};
  for (const key of [...map.keys()].sort()) {
    const entry = map.get(key)!;
    out[key] = toBucketStats(entry.n, entry.correct);
  }
  return out;
}

export function summarizeScriptMemResults(items: readonly ScriptMemScoredItem[]): ScriptMemSummary {
  const byWork = new Map<string, { n: number; correct: number }>();
  const byType = new Map<string, { n: number; correct: number }>();
  let correct = 0;
  for (const item of items) {
    const ok = item.score > 0 ? 1 : 0;
    correct += ok;
    addBucketCount(byWork, item.work, ok);
    addBucketCount(byType, item.qaType, ok);
  }
  return {
    ...toBucketStats(items.length, correct),
    byWork: finalizeBuckets(byWork),
    byType: finalizeBuckets(byType),
  };
}
