import { seededRandom } from "../../tests/helpers/boundaries.ts";
import type { Lane } from "./embedding-control.ts";

export const beijingCases = [
  "bj-short",
  "bj-long",
  "bj-shared",
  "bj-tpm",
  "bj-race",
  "bj-moving",
  "bj-knee",
  "bj-hidden",
] as const;
export type BeijingCase = (typeof beijingCases)[number];
export type Phase = {
  start: number;
  end: number;
  rps: number;
  rtt: number;
  cost: number;
  beijing?: BeijingCase;
  tokensPerSec?: number;
};

export function beijingPhases(scenario: BeijingCase): Phase[] {
  const long = scenario === "bj-long" || scenario === "bj-tpm";
  const phase = {
    start: 0,
    end: 120_000,
    rps: 30,
    rtt: long ? 360 : 74,
    cost: long ? 517 : 20,
    beijing: scenario,
  };
  if (scenario !== "bj-shared" && scenario !== "bj-tpm" && scenario !== "bj-hidden") return [phase];
  // Reserve a fixed share for other users of this key. The race case runs two real gates.
  // 2,800 tokens/s also sustains about 14 short batches/s, despite a very different quota.
  const residual = scenario === "bj-shared" ? { rps: 14 } : { tokensPerSec: long ? 9000 : 2800 };
  return [
    { ...phase, end: 60_000 },
    { ...phase, ...residual, start: 60_000 },
    { ...phase, start: 120_000, end: 240_000 },
  ];
}

// User-supplied Beijing medians. Only the query has a measured p95.
// Document jitter uses the same relative spread as a modelling assumption.
export function serviceMs(lane: Lane, tokens: number, active: number, u: number) {
  if (lane === "query") return Math.round(52 + ((u - 0.5) * 6) / 0.45);
  const extra = Math.max(0, active - 1);
  const median =
    tokens > 1024 ? 360 - 6 * Math.min(1, extra / 15) : 74 + 8 * Math.min(1, extra / 3);
  return Math.round(median * (1 + ((u - 0.5) * 6) / (52 * 0.45)));
}

/** Synthetic fixed second, shifted from the client's clock. TPM refills separately. */
export class BeijingQuota {
  private second = -1;
  private spent = 0;
  private tokens = 20_000;
  private last = 0;
  private offset: number;

  constructor(offset: number) {
    this.offset = offset;
  }

  requestRate(now: number, p: Phase) {
    const slow = Math.floor((now + this.offset) / 5000) % 2 === 1;
    return p.beijing === "bj-moving" && slow ? 11 : p.rps;
  }

  accept(now: number, p: Phase, cost: number) {
    const second = Math.floor((now + this.offset) / 1000);
    if (second !== this.second) {
      this.spent = 0;
      this.second = second;
    }
    const supply = p.tokensPerSec ?? 20_000;
    this.tokens = Math.min(supply, this.tokens + ((now - this.last) * supply) / 1000);
    this.last = now;
    if (this.spent >= this.requestRate(now, p) || this.tokens < cost) return false;
    this.spent++;
    this.tokens -= cost;
    return true;
  }
}

export function quotaFor(seed: number) {
  const random = seededRandom(Math.imul(seed, 0x9e3779b1));
  return new BeijingQuota(Math.floor(random() * 1000));
}

export function beijingResponse(
  quota: BeijingQuota,
  now: number,
  p: Phase,
  lane: Lane,
  cost: number,
  active: number,
  random: () => number,
) {
  const accepted = quota.accept(now, p, cost);
  const ms = serviceMs(accepted ? lane : "query", cost, active, random());
  const extra = p.beijing === "bj-knee" && lane === "background" && active >= 3 ? 90 : 0;
  return { end: now + ms + extra, status: accepted ? 200 : 429 };
}
