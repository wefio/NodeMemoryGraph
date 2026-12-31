# Remote embedding admission and coalescing simulation

[中文](embedding-admission-2026-12-31.zh-CN.md) · [Terms](embedding-admission-2026-12-31.terms.yaml)

The [proposal](../../decisions/proposed/2026-12-31-embedding-admission.md) separates capacity measurements from optimization. This synthetic trial asks whether timely capacity signals reduce losses during throttling and whether coalescing reduces request count at equal burst throughput.

## Reproduce

Run at the repository root with Node.js, here 26.13.0 on Windows. The [script](../../../evals/concurrency/embedding-sim.ts) uses repository code and Node built-ins, including the v4 card and actual hard bucket. It sends no network traffic. Stop arrivals at the fixed horizon and drain pending jobs. An extra 900 s without a full drain, inconsistent counts or empty samples fail the run.

```powershell
node evals/concurrency/embedding-sim.ts --cap 24 --seed 42 --compare
node --test evals/concurrency/embedding-control.test.ts
1001..1032 | ForEach-Object {
  $run = node evals/concurrency/embedding-sim.ts --scenario shock --compare --seed $_ --json | ConvertFrom-Json
  $run.rows | Where-Object { $_.cap -eq 24 -and $_.fromSec -eq 60 }
} | Group-Object mode | ForEach-Object {
  $_.Name
  $_.Group | Measure-Object utilPct,qP95,qWaitP95,pct429 -Average -Minimum -Maximum
}
```

## Loads and metrics

Time advances in 1 ms steps. One 40-token query arrives 137 ms into each second. Replenish after each completion to keep 300 documents waiting or in flight. A uses 40 tokens per document and B uses 500. C uses short documents. At 60 s RTT doubles and peer traffic reduces available requests from 30 to 14/s. At 120 s the quota recovers while RTT stays doubled. RTT is 400 ms times uniform noise in [0.5,1.5), with another 0.3 added to the factor with 2% probability, then scaled by the phase. The simulated provider has 0.25 s of request credit and 1 s of token credit at 20,000 tokens/s. A 429 carries a one-second Retry-After. Retry each job at most twice.

`adaptive` sees local feedback only. `known` and `late` supply the same controller with true phase capacity and mean RTT immediately or five seconds late. Signals are free and reveal no future outcomes. The `fixed` control retains the hard bucket, fixed concurrency, one reserved slot and shared cooldown while omitting soft pacing and learning. The small provider bucket heavily penalizes bursts from a full minute bucket. This comparator cannot stand in for a live product baseline.

Count throughput by launch time of the final successful attempt. Utilization is the larger of accepted requests divided by effective request budget and accepted tokens divided by effective token budget, including queries. Take the smaller of local safe and available provider rates per axis. The 429 denominator is all attempts launched in the interval. Group latency by enqueue phase and report nearest-rank P95 for successful items through completion, including queueing, network, retries and drain. Query wait ends at first dispatch. Report failed items separately. Background P95 measures vector completion under 300 circulating items. It does not measure /add response time. `fluidDocsSec` assumes a stationary homogeneous workload. Carryover and discrete boundaries can change the comparison.

## Results

Seed 42 and a hard cap of 24. All rows below had zero terminal failures. P95 values are in ms.

| Load | Seconds | Signal | Docs/s | Utilization | Query P95 | Query wait P95 | Backfill P95 | 429 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 0–120 | adaptive | 244.92 | 99.97% | 592 | 0 | 1,430 | 0% |
| B | 0–120 | adaptive | 33.92 | 99.99% | 584 | 0 | 9,110 | 0% |
| C | 0–60 | adaptive | 244.83 | 99.93% | 594 | 0 | 1,441 | 0% |
| C | 60–120 | adaptive | 111.17 | 86.31% | 2,103 | 587 | 4,124 | 1.09% |
| C | 60–120 | late | 123.67 | 95.48% | 1,140 | 0 | 2,919 | 0.50% |
| C | 60–120 | known | 129.50 | 99.64% | 1,158 | 0 | 2,728 | 0% |
| C | 120–240 | adaptive | 210.17 | 86.41% | 1,177 | 0 | 2,418 | 0% |
| C | 120–240 | late | 234.75 | 95.98% | 1,141 | 0 | 1,683 | 0% |
| C | 120–240 | known | 239.25 | 97.75% | 1,147 | 0 | 1,646 | 0% |

- With the card-derived six slots, A reached 119.83 docs/s and B still reached 33.92. The cap of 24 is experimental.
- `burst` sends one item per ms for the first 10 ms of each 80 ms interval with no replenishment. Predict arrival intensity with a 1/8 EWMA of reciprocal interarrival gaps floored at 1 ms. Coalescing on and off both delivered 125 docs/s. Mean batches were 9.51 and 5.21, attempts 1,698 and 2,998, and background P95 590 and 620 ms. Lower utilization here reflects saved request quota.
- `switch` alternates short, long and short inputs every 60 s. Utilization was 99.93%, 99.14% and 82.75%. The return to short inputs needs to drain long documents and rebuild the window.
- An early narrower-jitter trial misread higher RTT as persistent queueing and reached only 57.5% during throttling. We added jitter correction, a post-drain probe and staged recovery and widened the jitter range. Another trial multiplied a five-second-late net budget by the local backoff and reached 80.48%. Taking the smaller of two absolute bounds avoids charging the same loss twice. These trials informed design choices.

## Variation and limits

After fixing the algorithm, rerun with seeds 1001–1032. At 60–120 s in C, mean utilization for `adaptive / late / known` was 87.92% / 94.94% / 99.65%. Ranges were 84.88–90.24%, 88.81–96.67% and 99.05–100%. Mean per-run query P95 was 1,679 / 1,176 / 1,153 ms and mean 429 rates were 1.05% / 0.60% / 0%. A mean of percentiles differs from a pooled percentile.

Independent enumeration covered 5,000 slot and 10,000 batch forecasts. Additional seeds vary only delay and jitter draws. The trial did not measure live DashScope capacity, probe accuracy or cost, overhead on two cores and 2 GB, database integration or HTTP dispatch integration. Separating even accurate simulated observations from control cannot guarantee global optimality under unknown conditions.
