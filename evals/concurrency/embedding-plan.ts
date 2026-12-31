export type CapacityEstimate = {
  rps: number;
  tokensPerSec: number;
  rttMs: number;
};

type Capacity = CapacityEstimate & {
  slots: number;
  queryRps: number;
  queryTokensPerSec: number;
  itemTokens: number;
  batchSize: number;
};

/** Fluid relaxation with a fixed query load and equal mean HTTP times for both lanes. */
export function residualCapacity(input: Capacity) {
  const { slots, rttMs, queryRps, itemTokens, batchSize } = input;
  const foreground = Math.max(Number(slots > 1), (queryRps * rttMs) / 1000);
  const free = slots - foreground;
  const calls = Math.max(0, Math.min(input.rps - queryRps, (free * 1000) / rttMs));
  const tokens = Math.max(0, input.tokensPerSec - input.queryTokensPerSec);
  const docsPerSec = Math.min(calls * batchSize, tokens / itemTokens);
  const occupancy = foreground + ((docsPerSec / batchSize) * rttMs) / 1000;
  return {
    docsPerSec,
    slotsNeeded: Math.min(slots, Math.ceil(occupancy)),
    feasible:
      queryRps <= input.rps && input.queryTokensPerSec <= input.tokensPerSec && foreground <= slots,
    requestMs: 1000 / calls,
    itemMs: (1000 * itemTokens) / tokens,
  };
}

type Forecast = {
  ready: number;
  additional: number;
  arrivalsPerMs: number;
  requestMs: number;
  itemMs: number;
};

/** Maximize (ready + k) / (wait + bottleneck time). On ties prefer the earliest send. */
export function bestExtraItems({ ready, additional, arrivalsPerMs, requestMs, itemMs }: Forecast) {
  if (!(additional > 0 && arrivalsPerMs > 0 && Number.isFinite(requestMs + itemMs))) return 0;
  const knee = itemMs > 0 ? requestMs / itemMs - ready : additional;
  const left = Math.max(0, Math.min(additional, Math.floor(knee)));
  let best = 0;
  let cost = Math.max(requestMs, ready * itemMs) / ready;
  for (const k of [left, Math.min(left + 1, additional), additional]) {
    const count = ready + k;
    const perItem = (k / arrivalsPerMs + Math.max(requestMs, count * itemMs)) / count;
    if (perItem < cost) {
      best = k;
      cost = perItem;
    }
  }
  return best;
}
