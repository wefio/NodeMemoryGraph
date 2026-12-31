# Does external capacity estimation help remote embedding requests?

[中文](embedding-capacity-2026-12-31.zh-CN.md) · [Terms](embedding-capacity-2026-12-31.terms.yaml)

**Keep the estimator out of the production transport for now.** With Beijing latency and a hard 30 requests per second, a fixed external load left room for a small gain. When two independent controllers competed for the same bucket, aggregate throughput fell in all 32 runs, by 5.92% on average. The mean of the higher client query P95 in each run fell from 794 to 426 ms. We report these outcomes separately because the workload sets no exchange rate between throughput and query latency.

## Reproduce the comparison

Run the [paired study](../../../evals/concurrency/embedding-capacity-study.ts) from the repository root. We used Node.js 26.13.0 on Windows. The script makes no provider calls. `--json` returns per-seed phase rows under `reports[].raw` and whole-run means, phase means and paired changes under `results`. The window is `all` for the entire run or the phase start in seconds.

```powershell
node evals/concurrency/embedding-capacity-study.ts --seed 1001 --seeds 32 --json
node evals/concurrency/embedding-capacity-study.ts --seed 2001 --seeds 32 --json
node evals/concurrency/embedding-capacity-study.ts --scenario bj-race
node --test evals/concurrency/embedding-control.test.ts evals/concurrency/embedding-capacity.test.ts
```

We reused the [original experiment's](embedding-admission-2026-12-31.md) seeds 1001–1032 and 24 slots and repeated the study with seeds 2001–2032. During development we inspected 42 and 1–8, credited large batches by token cost and added a jitter allowance to knee detection. After the first comparison we added a [boundary test](../../../evals/concurrency/embedding-capacity.test.ts) and suppressed inference after a second without starts. Both reruns preserved all previous summary metrics. Replication varies only simulated randomness.

## Signals and control

Can one client's feedback retain the gains from the [original free, accurate capacity signal](embedding-admission-2026-12-31.md)? `adaptive` runs the production [admission controller](../../../src/providers/embedding-providers/admission-control.ts). `passive` adds an [independent estimator](../../../evals/concurrency/embedding-capacity.ts). `estimated` also enables probes. Only the scorer consults the synthetic provider's actual capacity for evaluation. All arms retain the local 0.85 hard guard, priority and backoff.

1. Keep 21 bins of 100 ms per quota domain. Each start records occupancy, class, charge and preceding pressure. R counts starts in the previous ten complete bins. T divides tokens in the previous twenty complete bins by seconds since the earliest included start. Abstain if the span is below one second or the last ten bins contain no start. A delayed response uses the original dispatch measurement.
2. A 429 suppresses publication for at least 500 ms, extended by Retry-After. Older starts before this deadline cannot cut the estimate again. Choose the larger of `R/30` and `T/20000`. On this axis take the smaller of the prior estimate and `max(floor, 0.94 × pressure)` for 30 seconds. The floor is one request per second or half the current token charge per second. Keep the other axis unchanged. Defaults come from the card. Multiply second rates by 60 for RPM or TPM.
3. Track low-occupancy references for queries and two background bands split at 1,024 tokens. Replace the reference after 30 seconds or at lower occupancy and smooth equal-occupancy samples with weight 1/8. Four consecutive samples at higher occupancy above `1.35 × reference + 2 × jitter` suspend probing for at least five seconds. Jitter smooths the absolute difference between successive RTTs at 1/8. Delay alone cannot identify a quota.
4. Each successful background request earns `clamp(tokens/2000, 1, 4)` credits. Require 64 credits and a randomized 6–10 seconds since the last offer or the end of a quota hold. Require pending background work, no queued query, pressure at least 85% of the estimate and room under the local limit. Relax the selected axis by up to 15% and mark only the next background start. Success within 1.5 seconds raises the estimate by up to 5% without renewing it. A new query can withdraw an unsent offer. Throttling resets credits.
5. Feed absolute second rates and a background success RTT average with weight 1/8 into `observeCapacity`. A sample lasts at most one second, bounded by estimate expiry and five seconds since the last success. The gate takes the smaller of local and external bounds per axis. Each observation and decision takes O(1) work, with one ticket per outstanding attempt.

## Simulation and accounting

The [Beijing model](../../../evals/concurrency/embedding-beijing.ts) uses the supplied text-embedding-v4 measurements. A 14-token query had P50/P95 of 52/58 ms. Ten short documents totaled about 200 tokens with P50 of 74/82 ms at widths 1/4. Ten long documents totaled about 5,170 tokens with P50 of 360/354 ms at widths 1/16. Short runs yielded 120/464 short documents per second and 304 long documents per second. The latter short-batch rate implies 46.4 requests/s and the long-batch rate implies about 157,168 tokens/s. Extrapolating these observations as sustainable quotas would contradict the stated limits.

Each fixed second admits at most 30 requests, with a seed-dependent clock offset. The measurements reported 429s at 63 requests/s with width 8 and 32 rejections out of 32 at width 16. A test issues 63 attempts into a fresh window, admits 30 and rejects a further 32 after depletion. The window algorithm, continuous one-second token bucket, linear interpolation of median latency by local occupancy with clamped endpoints, document jitter matching the query's relative uniform spread, query-like rejection latency and one-second Retry-After are modeling assumptions.

We retained the [simulator's](../../../evals/concurrency/embedding-sim.ts) 1 ms ticks, 300 circulating documents, one query per second, two retries and drain checks. `shock` retains the original RTT doubling and continuously refilled request bucket. Beijing cases usually last 120 seconds. `bj-shared`, `bj-tpm` and `bj-hidden` drop residual capacity during seconds 60–120 to 14 requests/s, 9,000 tokens/s and 2,800 tokens/s respectively, then recover for 120 seconds. `bj-moving` alternates 30 and 11 requests/s every five seconds. `bj-knee` adds 90 ms for background starts at total occupancy three or more. `bj-race` uses independent gates and backoff, one shared pair of provider buckets, query arrivals 500 ms apart and alternating tick order by millisecond parity.

Count successful attempts by dispatch time during measurement. Divide total documents by total seconds for whole-run throughput. Utilization is the larger of successful request and token fractions of available budgets, including queries. Integrate the smaller of safe and residual rates for one client. Use 30 requests/s and 20,000 tokens/s for both clients together. The 429 denominator includes all measured starts. Group successful queries by arrival, including queues, retries and drain. Compute nearest-rank P95 per run, take the higher P95 for two clients and average across seeds. Recompute whole-run percentiles from raw latencies. No arm had a terminal failure.

## Whole-run comparison

Throughput is in background documents/s. Arrows run from local control to estimation with probes. Differences use unrounded data. Brackets show 95% intervals for mean paired differences from 2,000 resamples of seeds with replacement. These intervals reflect simulation randomness only.

| Case | Local | Passive | Probes | Probes minus local | Utilization % | Query P95 ms | 429 % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `short` | 244.79 | 244.79 | 244.79 | 0 | 99.92 → 99.92 | 579 → 579 | 0 → 0 |
| `long` | 33.85 | 33.85 | 33.85 | 0 | 99.80 → 99.80 | 577 → 577 | 0 → 0 |
| `switch` | 160.87 | 160.87 | 160.87 | 0 | 72.53 → 72.53 | 581 → 581 | 0 → 0 |
| `burst` | 125.00 | 125.00 | 125.00 | 0 | 54.83 → 54.83 | 576 → 576 | 0 → 0 |
| `shock` | 201.47 | 196.24 | 200.56 | −0.91 [−3.00, 1.20] | 93.47 → 93.07 | 1,171 → 1,171 | 0.154 → 0.148 |
| `bj-short` | 244.83 | 244.83 | 244.83 | 0 | 99.93 → 99.93 | 58 → 58 | 0 → 0 |
| `bj-long` | 31.48 | 31.48 | 31.48 | 0 | 95.82 → 95.82 | 58 → 58 | 0 → 0 |
| `bj-shared` | 199.94 | 198.24 | 202.46 | +2.53 [1.25, 3.71] | 92.79 → 93.91 | 58 → 58 | 0.117 → 0.100 |
| `bj-tpm` | 26.34 | 25.85 | 25.90 | −0.43 [−0.74, −0.14] | 90.86 → 89.37 | 58 → 58 | 0.435 → 0.391 |
| `bj-race` | 246.32 | 234.82 | 231.73 | −14.59 [−17.01, −12.21] | 88.77 → 83.91 | 794 → 426 | 0.583 → 0.555 |
| `bj-moving` | 93.01 | 92.85 | 93.93 | +0.92 [0.43, 1.40] | 56.44 → 56.95 | 558 → 464 | 0.877 → 0.756 |
| `bj-knee` | 204.02 | 204.02 | 204.02 | 0 | 83.93 → 83.93 | 58 → 58 | 0 → 0 |
| `bj-hidden` | 209.74 | 211.89 | 212.54 | +2.80 [1.25, 4.37] | 86.17 → 87.27 | 58 → 58 | 0.069 → 0.056 |

## Accuracy and failure modes

Sample internal estimates halfway through every second, including card priors for unknown or expired axes and excluding temporary probe increases. The following means and mean absolute errors (MAE) cover the restricted phase at seconds 60–120 in the units of the actual rate.

| Case | Actual | Estimated mean | MAE | Documents/s | Query P95 ms | 429 % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `shock` | 14 req/s | 16.52 | 2.81 | 113.11 → 112.07 | 1,679 → 1,623 | 1.047 → 1.013 |
| `bj-shared` | 14 req/s | 14.33 | 1.08 | 109.55 → 110.59 | 499 → 373 | 0.813 → 0.704 |
| `bj-tpm` | 9,000 tok/s | 10,378 | 1,643 | 15.91 → 15.42 | 377 → 162 | 2.395 → 2.161 |
| `bj-hidden` | 2,800 tok/s | 20,000 | 17,200 | 136.60 → 135.53 | 200 → 63 | 0.414 → 0.342 |

- **Recovery matters.** The throughput change in `bj-shared` was +1.05 [−0.09, 2.11] while restricted and +4.53 [2.23, 6.64] during recovery. In restricted `shock` utilization fell from 87.92% to 87.18%. The original instantaneous accurate signal achieved 99.65%.
- **Uniform costs obscure the limiting resource.** In `bj-hidden`, 2,800 tokens/s also supports roughly 14 short batches/s. The estimator cut the request axis to a mean 18.02 requests/s and retained the token prior throughout. The whole-run gain coexists with incorrect attribution. Request MAE reached 9.40 requests/s in `bj-moving`. All 32 `bj-knee` runs detected the knee, with no probe in the absence of quota evidence. High jitter in `short` also produced false knees in 18/32 replication runs.
- **Independent clients can both retreat.** In `bj-race` there is no prescribed true per-client share. Mean estimates were 16.60 requests/s per client, exceeding the bucket in aggregate. The mean lower client throughput fell from 110.12 to 105.88 documents/s. Jain's fairness index changed from 0.9848 to 0.9868. With estimation on one side only, total throughput was 240.76 documents/s, the adopting side achieved 115.72 and the higher query P95 was 616 ms.
- **Replication.** With seeds 2001–2032, whole-run changes for `bj-shared`, `bj-tpm` and `bj-race` were +2.05, −0.53 and −14.64 documents/s respectively. Aggregate throughput fell in 31/32 races. The `shock` change reversed from −0.91 to +2.30 documents/s across seed sets.

## Probe costs and integration requirements

Across 13 cases the main estimated arm made 1,124,157 attempts with zero dedicated probe requests. It marked 1,101 background attempts (0.098%), one of which received a 429. Their charges were 534,430 out of 545,261,970 attempted tokens (0.098%). Mean fractions reached 0.893% of starts and 1.442% of tokens during the restricted `bj-tpm` phase. These measure traffic exposed to probing. Provider billing is unknown.

Pacing changes affect other requests too. Against passive estimation, probing made 6,282 more attempts, completed 63,440 more documents and saw 67 fewer 429s overall. In `bj-race` alone it averaged 0.19 more 429s, lost 3.08 documents/s and raised query P95 from 275 to 426 ms. Scenario durations and traffic weights were chosen for the experiment. Totals serve only for cost accounting.

If provider limit dimensions, remaining quotas or synchronized usage by clients sharing a key become available, replay real timelines offline first. Each attempt needs start and end on a common clock, status, Retry-After, occupancy and actual input tokens including documents attached to queries. Check aggregate throughput, query tails and recovery costs before revisiting integration. This study did not call Bailian or test real cross-process clocks, query piggybacking, event-loop overhead or a two-core 2 GB host.
