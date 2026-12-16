import { BRIDGE_STOP_WORDS } from "./hypergraph-joint.ts";
import type { RerankCandidate } from "./rerank-types.ts";

export interface MarginalSelectionOptions {
  readonly sessionDecay?: number;
  readonly unmetTailSlots?: number;
  readonly neighborTailSlots?: number;
}

export function resolveSelection(raw: unknown): Required<MarginalSelectionOptions> | undefined {
  if (!raw || typeof raw !== "object") return;
  const {
    sessionDecay = 0,
    unmetTailSlots = 0,
    neighborTailSlots = 0,
  } = raw as MarginalSelectionOptions;
  if (
    !Number.isFinite(sessionDecay) ||
    sessionDecay < 0 ||
    !Number.isSafeInteger(unmetTailSlots) ||
    unmetTailSlots < 0 ||
    !Number.isSafeInteger(neighborTailSlots) ||
    neighborTailSlots < 0
  )
    return;
  if (sessionDecay || unmetTailSlots || neighborTailSlots)
    return { sessionDecay, unmetTailSlots, neighborTailSlots };
}

export interface RareTerm {
  readonly rows: Int32Array;
  readonly idf: number;
  readonly ultra: boolean;
}

// Consume the eligible, projection-remapped hits before the literal kernel reuses its scratch.
export function captureRareTerm(
  out: RareTerm[],
  term: string,
  n: number,
  hits: Int32Array,
  df: number,
) {
  if (!df || df > 0.03 * n) return;
  const cjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2}$/u.test(
    term,
  );
  if (!cjk && (!/^[a-z0-9][a-z0-9'_-]{2,}$/u.test(term) || BRIDGE_STOP_WORDS.has(term))) return;
  out.push({
    rows: hits.slice(0, df),
    idf: Math.log((n + 1) / (df + 1)) + 1,
    ultra: cjk && df <= 15 && df <= 0.02 * n,
  });
}

function hasMultipleSessions(rows: readonly RerankCandidate[]) {
  let first: string | undefined;
  for (const { sessionId } of rows) {
    if (!sessionId) continue;
    if (first && sessionId !== first) return true;
    first = sessionId;
  }
  return false;
}

function neighbors(rows: readonly RerankCandidate[], top: number) {
  const session = rows[top]!.sessionId;
  if (!session) return [];
  const compare = (a: number, b: number) => {
    const left = rows[a]!,
      right = rows[b]!;
    const ordinal = (left.turnOrdinal ?? Infinity) - (right.turnOrdinal ?? Infinity);
    if (ordinal) return ordinal;
    const t = left.eventTime ?? "",
      u = right.eventTime ?? "";
    return t === u ? a - b : t < u ? -1 : 1;
  };
  let prev = -1,
    next = -1;
  for (let i = 0; i < rows.length; i++) {
    if (i === top || rows[i]!.sessionId !== session) continue;
    if (compare(i, top) < 0) {
      if (prev < 0 || compare(i, prev) > 0) prev = i;
    } else if (next < 0 || compare(i, next) < 0) next = i;
  }
  return [prev, next].filter((i) => i >= 0);
}

function collectMarginalSupplements(
  terms: readonly RareTerm[],
  prefix: readonly number[],
  used: Uint8Array,
) {
  const gains = new Map<number, { idf: number; eligible: boolean }>();
  for (const term of terms) {
    if (prefix.some((i) => term.rows.includes(i))) continue;
    for (const i of term.rows) {
      if (used[i]) continue;
      const prior = gains.get(i);
      if (prior) {
        prior.idf += term.idf;
        prior.eligible = true;
      } else gains.set(i, { idf: term.idf, eligible: term.ultra });
    }
  }
  return [...gains]
    .filter(([, gain]) => gain.eligible)
    .sort(([a, x], [b, y]) => y.idf - x.idf || a - b)
    .slice(0, 8);
}

/** Original row indices stay valid even when the ordinary prefix prunes an entire session. */
export class SelectionState {
  private readonly sessions = new Map<string, number>();
  private readonly prefix: number[] = [];
  private readonly rows: readonly RerankCandidate[];
  readonly options: Required<MarginalSelectionOptions>;
  private readonly terms: () => readonly RareTerm[];
  private readonly tailStart: number;
  unmetUsed = 0;
  neighborUsed = 0;
  lastTailPick = -1;
  private adjacent?: number[];
  private supplements?: ReturnType<typeof collectMarginalSupplements>;

  static create(
    options: MarginalSelectionOptions | undefined,
    rows: readonly RerankCandidate[] | undefined,
    terms: () => readonly RareTerm[],
    picks: number,
  ) {
    const opt = resolveSelection(options);
    // A single stream has no structural evidence of independent conversations.
    if (opt && rows && hasMultipleSessions(rows))
      return new SelectionState(opt, rows, terms, picks);
  }

  private constructor(
    options: Required<MarginalSelectionOptions>,
    rows: readonly RerankCandidate[],
    terms: () => readonly RareTerm[],
    picks: number,
  ) {
    this.options = options;
    this.rows = rows;
    this.terms = terms;
    this.tailStart = Math.max(5, picks - options.unmetTailSlots - options.neighborTailSlots);
  }

  score(i: number, raw: number) {
    const key = this.rows[i]!.sessionId;
    return key ? raw / (1 + this.options.sessionDecay * (this.sessions.get(key) ?? 0)) : raw;
  }

  accept(i: number, slot: number) {
    if (slot <= 5) this.prefix.push(i);
    const key = this.rows[i]!.sessionId;
    if (key) this.sessions.set(key, 1 + (this.sessions.get(key) ?? 0));
  }

  private unmet(used: Uint8Array, raw: (i: number) => number) {
    this.supplements ??= collectMarginalSupplements(this.terms(), this.prefix, used);
    let best: number | undefined,
      gain = 0,
      bestRaw = -Infinity;
    for (const [i, { idf }] of this.supplements) {
      if (used[i]) continue;
      if (idf < gain) break;
      const value = raw(i);
      if (value > bestRaw) {
        bestRaw = value;
        best = i;
        gain = idf;
      }
    }
    return best;
  }

  supplement(slot: number, used: Uint8Array, raw: (i: number) => number) {
    if (slot <= this.tailStart) return;
    if (this.unmetUsed < this.options.unmetTailSlots) {
      const i = this.unmet(used, raw);
      if (i !== undefined) {
        this.unmetUsed++;
        this.lastTailPick = i;
        return i;
      }
    }
    if (this.neighborUsed < this.options.neighborTailSlots) {
      this.adjacent ??= neighbors(this.rows, this.prefix[0]!);
      const i = this.adjacent.find((row) => !used[row]);
      if (i !== undefined) {
        this.neighborUsed++;
        this.lastTailPick = i;
        return i;
      }
    }
  }
}
