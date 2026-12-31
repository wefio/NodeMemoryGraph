# Concurrency and coalescing for remote embedding requests

[中文](2026-12-31-embedding-admission.zh-CN.md) · [Terms](2026-12-31-embedding-admission.terms.yaml)

**Status:** proposed

## Problem

Queries and durable backfill share requests, tokens and in-flight slots within a provider quota. Shorter RTT raises throughput at the same window. A concurrency limit alone cannot pace starts, and a full minute bucket allows bursts. The objective is to maximize successful document throughput with query priority, background progress and hard quota enforcement, then minimize the slots and waiting needed for that throughput.

## Proposal

The [pure planner](../../../src/providers/embedding-providers/admission-plan.ts) consumes numbers. The [controller](../../../src/providers/embedding-providers/admission-control.ts) estimates state from starts and completions, accepts optional external capacity samples and handles admission, feedback and backoff. Per domain there are fixed scalar counters and three RTT bands. Each decision and observation takes O(1) work, excluding queues, active permits and input encoding.

### Conditional optimum for known capacity

Over a short interval assume equal mean service time W seconds, a saturated backlog, B items per full batch and m tokens per item. H is the total hard slot cap. Queries demand q requests and g tokens per second. R and T are the available requests and tokens per second. Write `[x]+ = max(0,x)`.

```text
r = 1{H > 1}
F = max(r, qW)
A = [min(R - q, (H - F)/W)]+
P = [T - g]+
x* = min(B A, P/m)
C* = ceil(F + x* W/B)
```

Query feasibility requires `q ≤ R, g ≤ T, F ≤ H`. Each constraint bounds background throughput. A uniform flow of `x*/B` full batches per second satisfies all three. Applying [Little's law and the Vegas estimator](https://github.com/Netflix/concurrency-limits#background), C* is the smallest integer width supporting this fluid throughput. Infeasible queries set `feasible=false`. Live scheduling still needs fair turns and deadlines. The mean model gives no P95 guarantee.

Take the safe rates of 25.5 requests and 17,000 tokens per second, W=0.4, H=24, q=1, g=40 and B=10. The bounds are 245 documents/s at 40 tokens each and 33.92 at 500. The crossover is `P/A` tokens per batch, or 666.67 with no queries and sufficient slots. At H=6 five background slots limit short messages to 125/s.

### Estimation and feedback

R₀ and T₀ are card RPM and TPM times the [hard bucket](../../../src/providers/embedding-providers/http.ts) safety factor divided by 60. A missing limit is infinite. An external `{rps,tokensPerSec,rttMs,sampledAt,expiresAt}` reports absolute capacity available to this process after other instances and probe costs. Use local monotonic milliseconds. Ignore expired or out-of-order samples and reject future timestamps. While valid, use `min(s R₀, Rext)` and likewise for T. An absent card limit uses `s Rext`. A zero rate waits for an update or expiry. Neither the bucket nor the shared cooldown can be bypassed.

Define `EWMA(a,x,z) = z + a(x-z)`. Smooth total tokens per background HTTP request with weight 1/8, seeded from the first visible background head or provisionally the query cost. Estimate q and g from query starts and tokens per elapsed epoch with weight 1/4. For sizing use `B=1` and the smoothed whole-request token cost as m.

| Parameter | Starting point and rule |
| --- | --- |
| Cold start | W=400 ms, q=g=0, s=1. Background window `w=clamp(C*−r,1,H−r)`, total `w+r`. A 400-token batch gives 11+1 slots, a 5,000-token batch 2+1, subject to H |
| Sampling | Time successful current-generation HTTP attempts from dispatch through response consumption. Exclude local queues, coalescing, retry sleeps and cancellation. Separate queries, background ≤1,024 tokens and larger requests |
| Floor | Keep the minimum b over the current and preceding 15 s buckets per band. Old samples expire after 15–30 s. Lower values take effect immediately. Start a probe after a drained cooldown or when both send and finish occupancy are ≤2. Five consecutive samples >1.35b within 5 s in one band replace b with their minimum. An external RTT ratio outside [1/1.35,1.35] resets timing and fences prior-route successes |
| Jitter | Per band `E ← EWMA(1/8, RTT, E)` and `D ← EWMA(1/16, abs(RTT−previous RTT), D)`. Globally smooth `min(2b,E)` and D at 1/8 to get W and J. A valid external mean can replace W for planning |
| Ceiling | Recompute C* with `W + min(0.5W, 1.35J)` for the background ceiling U. This uniform-jitter approximation gives no percentile guarantee |
| Epoch | Update on the first success after `max(1 s,2W)`. N is peak occupancy at starts or completions for the band in that epoch |
| Vegas | `Qraw=N[1−b/E]+`. With at least four samples and an epoch minimum >1.1b, take `Q=[Qraw−1.5ND/E]+`, otherwise 0. Use the largest band value. Independent uniform samples have mean absolute difference equal to one third of the interval width |
| Width | Subtract one for Q>2. Add one for Q<1 if either the total or background limit was reached in the epoch. Otherwise hold. Clip to [1,U]. A shrink stops new starts while in-flight requests drain |
| 429 | `w ← max(1,floor(0.8w))`. L is the larger ratio of issued requests/s to R₀ or tokens/s to T₀ in the previous epoch, initially 1. `s ← max(1/1024, β·clamp(L,0.75s,s))`. Use β=0.60 on the first quota cut or when cut deadlines differ by more than 30 s, otherwise 0.85 |
| 5xx, network error, timeout | `w ← max(1,floor(0.7w))`, retain s. Cancellation and ordinary 4xx only release. Cut once per in-flight generation. A 429 following a 5xx in that generation also reduces rate |
| Cooldown | `d=max(Retry-After,min(8000,d₀·2^k))` ms. Start with d₀=500 for 429 and 200 otherwise. k counts consecutive failure generations, cleared on success. Max the previous deadline with `now+d+ceil(U[0,1)·min(250,0.1d))`. Late explicit deadlines can extend the hold. [HTTP](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3) permits both integer seconds and dates |
| Additive recovery | Require Q<1 and ≥90% use of either effective rate. Hold for 3 s after the quota cut's cooldown deadline, then add 0.006 per epoch until 20 s and 0.03 thereafter, capped at 1 |

### Priority and pacing

Inspect two FIFO heads. Prefer queries when both wait. After seven consecutive query grants with a waiting document queue, give the next eligible slot to backfill and let its tokens accumulate. Reset priority after one background start. H=1 has no preemption. Progress assumes finite service times, a positive serviceable budget, finite holds and payable head costs. Persistent overload needs deadlines and ingress backpressure.

Refill independent short balances at R and T before the hard bucket. Their caps are `2+0.002R` and `max(both head costs,0.25T)+128+0.002T`. Require `(1,c)` for queries and `(2,c+128)` for documents, charging `(1,c)` for either. Wait for the larger time to cover each deficit. Only call `reserve` once the balances suffice. Spend soft credits and dispatch on success. This protects one small query and accounts for the two resources independently over mixed traffic.

### Single-step coalescing optimum

Let d be compatible ready items, a predicted arrivals per ms, u background occupancy divided by w capped at 1. Flush immediately when idle, full, missing an arrival forecast or out of time. Otherwise compute A and P with the current total window.

```text
room = [30·(u+(1−u)·(d−1)/(B−1)) − oldestAgeMs]+
K = min(B−d, floor(a·room))
τ = 1000/A, v = 1000m/P
G(k) = (d+k)/(k/a + max(τ, (d+k)·v)),    0 ≤ k ≤ K
```

Assume waiting precedes one equivalent service interval, equally spaced arrivals and constant item cost. On the request-limited branch, the sign of the derivative is the sign of `aτ−d`. On the token-limited branch it is negative. Compare 0, K and the integers bracketing `τ/v−d`. Prefer the smallest k on ties. With unlimited tokens only the endpoints matter. Return `ceil(k/a)` ms. Keep the earlier of the original and recomputed deadlines, waking early when full or idle. The 30 ms limit covers intentional waiting, excluding quota stalls and event-loop jitter.

### Integration requirements

1. The [HTTP backfill loop](../../../src/host/http/memory-http-service.ts) retains the oldest ready time, arrival estimate and compatible count outside the task. Reread pending entries on wake and use the [cross-namespace batcher](../../../src/host/http/embedding-piggyback-batcher.ts). Hold no SQLite transaction, scheduler slot or frozen input list while waiting. Preserve namespace writes and cancellation. Queries skip linger.
2. The [client](../../../src/providers/openai-embedding.ts) supplies costs after splitting, templating and deduplication. Split individual inputs by contextTokens. Respect card and learned batch limits, request token ceilings and payable bucket charges. Retries rejoin the queue.
3. The transport shares a pool by origin and API key across concurrency settings. It configures an admission cap of at least 24. Producer parallelism can still limit actual occupancy. One process cannot enforce a peer's behavior.
4. The [transport](../../../src/providers/embedding-providers/http.ts) supplies attempt status, cancellation, network errors and parsed Retry-After. Success/failure telemetry alone is insufficient. Use one interruptible timer per domain. Reevaluate on head cancellation, completion, a new query, external samples and deadlines. Preserve caller fallback when the delay exceeds its budget and leave unfinished backfill durable.

```ts
// Construct once per quota domain.
const gate = new EmbeddingAdmission(card, H, { limiter })
function dispatchOne(now, heads, ready, sample) {
  if (sample) gate.observeCapacity(now, sample)
  const delay = ready ? gate.lingerMs(now, ready) : 0
  if (delay) shortenDeadline(now + delay)
  const result = gate.tryStart(now, delay ? { query: heads.query } : heads)
  if ("waitMs" in result) return wakeOnEventOrDeadline(result.waitMs)
  sendAttempt(result.lane, result.finish) // Complete exactly once on every exit and reschedule.
}
```

## Alternatives considered

Fixed width misses changes in cost and RTT. Raw Vegas can mistake network jitter for queueing. Enumeration and general solvers offer no advantage for these piecewise objectives. Active probes using the same key change future state. Separating estimation and action in software alone cannot establish optimality over the entire horizon.

## Acceptance criteria

The [run record](../../experiments/runtime/embedding-admission-2026-12-31.md) and [independent enumeration and state tests](../../../evals/concurrency/embedding-control.test.ts) cover model solutions, single-slot rotation, cooldown, drift and the three main loads.

Keep the [external capacity estimator](../../../evals/concurrency/embedding-capacity.ts) in evaluation. The [paired study](../../experiments/runtime/embedding-capacity-2026-12-31.md) found lower aggregate throughput when two clients adapted to the same bucket. Reconsider feeding samples to the transport once observations can distinguish the limiting resource and shared-key replay shows a repeatable net benefit including recovery, retries and query tail latency.

## Risks

Bounded steps and generation fences limit each adjustment under fixed conditions. Capacity recovery and periodic overshoot can still produce a sawtooth at a hidden quota. The cost EWMA halves a sudden error in about six background starts. A persistent queue can contaminate rolling minima. Token error, shared credentials, correlated jitter, batch-dependent RTT and unobservable future demand limit optimality. The two closed forms are optimal for the stated predictions and objectives.
