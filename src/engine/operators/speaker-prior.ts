/**
 * Intent-gated speaker attribution prior for multi-speaker dialogue logs.
 *
 * Only activates when the query explicitly names a recurring `"Name: "` speaker
 * prefix present in the candidate pool (`count >= max(3, ceil(0.05 * n))`).
 * Weights are expressed in raw `prefixAnchor` z-score units, calibrated across
 * EN_ALL_5 user-stratified CV (`+1.20 / -0.45`).
 */

export const SPEAKER_MATCH_BONUS = 1.2;
export const SPEAKER_QUESTION_PENALTY = 0.45;

const ASCII_SPEAKER_RE = /^[A-Za-z][A-Za-z ]*$/u;
const QUESTION_END_RE = /[?？]\s*$/u;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

function parseSpeakerPrefix(text: string): string {
  const idx = text.indexOf(":");
  if (idx <= 0 || idx >= 25) return "";
  const prefix = text.slice(0, idx).trim();
  if (!ASCII_SPEAKER_RE.test(prefix)) return "";
  return prefix.toLowerCase();
}

export function computeSpeakerPrior(
  candidates: readonly { readonly statement: string }[],
  queryText: string,
): Float64Array | undefined {
  const n = candidates.length;
  if (n === 0 || !queryText) return undefined;

  const speakers = new Array<string>(n);
  const counts = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const sp = parseSpeakerPrefix(candidates[i]!.statement);
    speakers[i] = sp;
    if (sp) counts.set(sp, (counts.get(sp) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;

  const minCount = Math.max(3, Math.ceil(0.05 * n));
  const qLower = queryText.toLowerCase();
  const matched = new Set<string>();
  for (const [sp, count] of counts) {
    if (count < minCount) continue;
    const escaped = sp.replace(REGEX_META_RE, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "u").test(qLower)) matched.add(sp);
  }
  if (matched.size === 0) return undefined;

  const prior = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let delta = 0;
    const sp = speakers[i]!;
    if (sp && matched.has(sp)) delta += SPEAKER_MATCH_BONUS;
    if (QUESTION_END_RE.test(candidates[i]!.statement)) delta -= SPEAKER_QUESTION_PENALTY;
    prior[i] = delta;
  }
  return prior;
}
