# HTTP cold starts, flow control and concurrent deletion

[中文](http-pipeline-chaos-2026-12-31.zh-CN.md) · [Terms](http-pipeline-chaos-2026-12-31.terms.yaml)

**Ordinary mixed batches stayed within 600 tokens. Two cold-start paths bypassed the limit.** A query cache hit could make a cold tenant wait for a full batch of long documents. Concurrent single-row deletions left no stale results in this sample. Deleting two messages from one import consistently returned HTTP 500.

## Reproduce

Run the [driver](../../../evals/concurrency/http-pipeline-chaos.ts) from a checkout prepared with `npm ci` and `npm run build`. The default runs `cold`, `mixed`, `shock` and `cache` in sequence. Select one with `--scenario`. Each successful scenario prints a JSON line. The separate `fts` probe exits nonzero on affected builds.

```powershell
node evals/concurrency/http-pipeline-chaos.ts
node evals/concurrency/http-pipeline-chaos.ts --scenario seed
node evals/concurrency/http-pipeline-chaos.ts --scenario cachedSeed
node evals/concurrency/http-pipeline-chaos.ts --scenario fts
node --test tests/chaos/chaos-http-pipeline.test.ts
```

Append `--server-root <directory>` to exercise another trusted, built server checkout. A comparison with no foreground pairing reports `over600` as `null`. Each scenario starts a fresh CLI process, temporary SQLite database and [loopback embedding provider](../../../evals/concurrency/http-embedding-mock.ts). The child receives an allowlisted environment, isolated config and dummy credentials. Tenants share a user ID and have separate keys. Async backfill and progressive vector storage are enabled with `searchBackfillWaitMs=0`.

The model card enables the real [EmbeddingAdmission](../../../src/providers/embedding-providers/http.ts). Starting at the first request, the mock resets its independent bucket to 30 requests every 1,000 ms, discards unused permits and returns 429 on overflow. Deterministic 1,024-dimensional vectors give no evidence about semantic relevance. We assume 40 tokens per short document and use 500 per long one, as estimated by NMG. Only three service times are supplied. Other batch sizes use piecewise linear interpolation on total document tokens. In the primary `mixed` run, rounded handler P50/P95 was 52/52 ms for queries alone, 74/74 ms for ten short documents and 360/360 ms for ten long documents (20, 20 and 3 samples).

## Primary run

Windows, Node 26.13.0, 2026-12-31, server `e922bcd0`. The [per-run data](http-pipeline-chaos-2026-12-31.jsonl) records timestamps and revisions. HTTP percentiles use nearest rank. Writes include ingress retry delays. Elapsed time includes drain checks. Request, drain and scenario deadlines are 30, 90 and 180 seconds respectively.

| Workload | Elapsed | Final rows | Searches | Search P50 / P95 (ms) | Observation |
| --- | ---: | ---: | ---: | ---: | --- |
| Cold | 53.919 s | 5,147 | 51 | 2,508 / 3,879 | All 49 small tenants finished writing and searching before the large tenant |
| Mixed | 7.730 s | 430 | 60 | 90 / 121 | 40 foreground pairings, at most 580 document tokens |
| Shock | 21.667 s | 480 | 35 | 122 / 1,035 | Write P95 of 10,123 ms, 20 ingress rejections |
| Cache and deletion | 3.017 s | 3 | 292 | 243 / 325 | 10 deletions, P95 of 278 ms |

All searches used hybrid retrieval. Two checks 150 ms apart require no pending vectors or waiters and all provider responses complete. A separate read-only connection checks tenant, text, matching hot vectors and orphan rows in one snapshot.

- **Cold.** The large tenant wrote 50 batches of 100, searched after the first acknowledgement while continuing the import, then searched again after the last write. Each of 49 others wrote three rows and immediately searched. Small-tenant write plus search P95 was 4,508 ms. One hub held 50 references. The 2Q protected queue held 50 entries, below the 64-entry capacity. Across 49 batches, 343 documents rode with another tenant. The bucket rejected one of 601 requests. Before OFDMA, `d30b83ce` took 41.761 s with small-tenant search P95 of 381 ms in one run. It served 50 of 51 searches lexically. The different retrieval paths preclude attributing that gap solely to scheduling.
- **Mixed.** Forty cold tenants followed short, mixed, mixed, short order with an immediate search per write. Each batch contained ten short documents or five long and five short. Another 30 long documents preceded a drain and 20 new control queries. Query-only, short and mixed P95 were 68, 104 and 123 ms. Each of three runs paired a long document 20 times with zero violations. The P95 increases over short-only were 19, 14 and 7 ms. The interpolation itself adds latency.
- **Shock.** Double service time on attempts 4–48, return 429 on 5 and 27 and 503 on 14 and 39. After 110 initial documents, six writers each sent three batches of 20 alongside 35 searches. Sample approximately every 100 ms. Thresholds of 32/105 check the pre-write backlog, so one batch reached 110. The primary run saw 14 early RED rejections. Clients obeying the same five-second `Retry-After` produced peaks near 0, 5, 10 and 15 seconds. Each of three runs crossed the soft threshold upwards five times and the hard threshold once. During doubled latency 17–18 document-only batches succeeded. The longest sampled interval with pending work and no credit release was 1,088 ms. After traffic stopped, drain took 493–1,108 ms with no rebound or credit timeout. A ten-document recovery write returned congestion `none`. Retries came in waves. We observed no sustained oscillation after ingress stopped, deadlock or background starvation.
- **Cache.** Each of three tenants wrote one control and three victims in separate requests. Each delete raced 16 identical searches, followed by 16 more after acknowledgement. Check IDs, text, rendered results and the control row against deletions acknowledged before each read began. Also delete one long document awaiting its embedding response. Each run recorded 291 QueryCache hits and one miss. Of these reads, 241 followed at least one acknowledgement. Across all three runs, none of 723 such reads was stale. A [child process observer](../../../evals/concurrency/http-sqlite-observer.ts) included caught SQLite errors and found no `SQLITE_BUSY`. This covers only the tested write layout.

## Rerun after tenant limits landed

On 2027-01-01, `079b9c27` ran with default settings and no additional tenant quota. Cold import took 48.273 s, with small-tenant search P95 of 3,792 ms and 499 repeated inputs. Mixed and short P95 were 126 and 104 ms with a maximum of 580 foreground tokens. Shock had 18 ingress rejections and drained in 649 ms. The cache case added 241 reads after acknowledgements with no stale results or `SQLITE_BUSY`. All three probes reproduced the issues, with `cachedSeed` searches at 138 and 684 ms. The data file contains 26 successful runs, 18 at `e922bcd0`, two at `d30b83ce` and six at `079b9c27`. Failed `fts` runs emit a stack trace only.

## Isolated findings

1. **Deletion fails within one import.** In an empty database `fts` writes two different texts in one `/add` and immediately calls `/delete` with the same `request_id`. All three attempts returned 500 without concurrency. After the second FTS5 delete, the internal row ID was `9007336693694464`. Conversion by `StatementSync.run` threw `ERR_OUT_OF_RANGE` and the transaction rolled back. See [root cause and version limits](../../postmortem/0009-fts-delete-rowid.md).
2. **Cold start exceeds the cap and duplicates work.** In `seed` write one 601-token document and search immediately. In all three runs the foreground request carried 601 tokens and one row released two credits. When no document fits in a cold namespace, the [selector](../../../src/host/http/memory-http-service.ts) takes the first pending document via `requireAtLeastOne`. Foreground, background and [cross-tenant batches](../../../src/host/http/embedding-piggyback-batcher.ts) can select the same pending row. Save callbacks report batch length. The primary cold run sent 5,646 successful document inputs, 499 beyond the number of unique rows (9.7%). The older version also repeated 77 inputs. `totalReleased` overstates unique progress.
3. **A cache hit waits for a full batch.** In `cachedSeed` write ten long documents to each of two cold tenants and immediately search the same phrase. Drain the first tenant before testing the second. Across five pairs, median latency was 162 ms on a miss and 707 ms on a hit. The miss paired 500 document tokens with the query. On a hit [QueryCache](../../../src/providers/embedding-providers/query-cache.ts) returns an empty document array and `embedQueryForSearch` awaits `seedColdNamespaceForeground`. This takes ten documents without the 600-token filter and sets no timeout at this layer when the wait setting is zero. Two document-only batches of 5,000 tokens each reached the provider, with 20 credits released for ten rows.
4. **DRR scope.** `git grep DrrNamespaceScheduler -- src` finds just the definition. HTTP uses a [sweeper](../../../src/host/http/http-backpressure.ts) ordered by last service and backlog. Separately, `cold` replays the same backlog through the real DRR class at up to ten documents per turn and 40 tokens per document. Only three small tenants ran before the large tenant drained. The longest consecutive run was 499 turns. A quantum of 2,048 exceeds the 400-token batch charge. Once deficits saturate, equal-length ties favor larger backlogs. The standalone replay cannot establish HTTP fairness.
