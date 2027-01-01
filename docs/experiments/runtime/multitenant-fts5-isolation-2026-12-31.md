# Multi-tenant SQLite FTS5 isolation

[中文](multitenant-fts5-isolation-2026-12-31.zh-CN.md) · [Terms](multitenant-fts5-isolation-2026-12-31.terms.yaml)

**Start with C+.** For a tenant with a valid projection, filter by rowid bounds and membership in SQL, then resolve heap winners through the same map. This keeps global pruning and requires no migration. With interleaved writes, warm lexical P50/P95 fell from 39.31/63.32 ms to 16.93/26.59 ms. Ordered candidates, scores and moments matched the production baseline on all 26 query/layout pairs. Tenant pruning in A changes recall. Adding the indexed column in B changes BM25 and requires coordinating old and new writers.

The reported cloud symptom was 1,080–1,335 read IOPS and about 670 ms P50 for `/search` on two CPUs and 2 GB after vector backfill. This offline test confirms read amplification in the lexical pass. **All arms had zero SQLite page misses after warmup at the default cache size.** The experiment did not reproduce cloud disk IOPS. Lexical speedups cannot predict end-to-end savings.

## Query path and controls

For unfiltered progressive retrieval the [production backend](../../../src/backends/sqlite/sqlite-backend.ts) screens vector candidates, calls `readProgressiveLexicalSinglePass` and only then attempts projection construction. `base` runs that function directly. `EXPLAIN QUERY PLAN` shows the shared `MATCH` followed by a covering-index lookup on `nmg_memory_fts_rows_by_rowid` for every hit using `(namespace, fts_rowid)`. Repeated probes cost work even with this index. After heap selection, `finalizeSinglePassTopIds` resolves up to 500 IDs through `json_each` and the mapping table.

| Arm | Primary cursor and winner ID lookup | High-frequency rule |
| --- | --- | --- |
| base | Production `CROSS JOIN`, SQL after heap | Production global DF |
| map | Global `rowid, -rank`, JS `ftsRowidToId` membership, SQL after heap | Global |
| df | Production cursor and SQL after heap | Tenant DF only |
| A | map | Tenant DF |
| B | Four-column FTS5 intersection, SQL after heap | Global |
| C | SQL range and membership, SQL after heap | Global |
| C+ | C with projected ID lookup after heap | Global |
| Cdf | C with SQL after heap | Tenant DF via the same SQL membership predicate |

DF counts documents containing a term. At 5,000 or more rows the production rule removes OR terms exceeding half the table on multi-term queries. It keeps single terms and all-high expressions intact. Tenant variants use the size of the projected map and the original table's `MATCH` for Porter tokenization. A and df count tenant rowids in JS until they exceed half. Cdf probes with SQL `OFFSET` at the threshold. Each tenant cache belongs to a static projection within its arm, capped at 4,096 entries. Global variants keep production connection caching and version checks.

C derives minimum and maximum rowids from the [projection map](../../../src/backends/sqlite/sqlite-candidate-projection.ts). A range whose length equals the number of distinct keys only needs `BETWEEN`. For gaps, a BLOB holds byte 1 at member offsets `rowid - lo` and 0 elsewhere. The predicate filters nonmembers before returning scores to JS.

```sql
SELECT rowid, -rank FROM nmg_memory_fts
WHERE nmg_memory_fts MATCH ? AND rowid BETWEEN ? AND ?
  AND substr(?, rowid - ? + 1, 1) = x'01'
```

Bind the expression, lower bound, upper bound, BLOB and lower bound in order. The plan's `M3><` indicates both bounds reach FTS5. With interleaved writes the range covers nearly the entire table and C still traverses shared hits. Grouped inserts materially narrow it. A filters in JS after SQLite has scored foreign hits.

## Latency and page access

The main experiment used 8,000 KiB of page cache per connection. Latencies are warm P50 / P95 in ms. Logical page requests, FTS5 cursor rows, tenant matches and connection page-cache occupancy are per-query means. Only the last two columns use grouped inserts.

| Arm | Interleaved ms | Logical requests | Cursor rows | Tenant matches | Cache MiB | Grouped ms | Grouped cursor rows |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| base | 39.31 / 63.32 | 105,603 | 22,400 | 7,103 | 2.50 | 34.43 / 55.20 | 22,400 |
| map | 35.95 / 62.14 | 46,514 | 22,400 | 7,103 | 2.49 | 32.29 / 56.22 | 22,400 |
| df | 7.89 / 54.99 | 50,712 | 11,208 | 2,325 | 2.50 | 5.26 / 45.66 | 11,208 |
| A | 10.52 / 45.59 | 23,620 | 11,208 | 2,325 | 2.49 | 9.37 / 42.78 | 11,208 |
| B | 17.41 / 26.21 | 15,999 | 7,103 | 7,103 | 4.38 | 13.79 / 22.85 | 7,103 |
| C | 19.69 / 29.07 | 15,918 | 22,397 | 7,103 | 2.49 | 12.52 / 21.72 | 7,103 |
| **C+** | **16.93 / 26.59** | **14,305** | 22,397 | 7,103 | 1.88 | **12.31 / 21.37** | 7,103 |
| Cdf | 2.20 / 28.81 | 5,850 | 11,207 | 2,325 | 2.49 | 1.58 / 18.70 | 2,325 |

The map alone saved just 1.18 ms at interleaved P95. Changing only DF gave a lower P50 than A. Both reduced the candidate set. C+ reduced P50 for each of the 13 interleaved queries. Across the workload, P50, P95 and logical requests fell by 56.9%, 58.0% and 86.5%. B and C+ had similar P95. A single local run cannot reliably order them.

The following measurements use interleaved inserts. `evicted` requests `PRAGMA shrink_memory` before each query while retaining DF state. `fresh` starts a new connection and DF cache per query, retaining the projection. A separate identical-input run at 512 KiB adds page pressure. Pages are mean misses per query. Latencies are P50 / P95 in ms.

| Arm | evicted pages | fresh pages | fresh ms | 512 KiB warm ms | 512 KiB warm pages |
| --- | ---: | ---: | ---: | ---: | ---: |
| base | 426.8 | 462.3 | 46.38 / 70.26 | 33.63 / 64.61 | 530.4 |
| map | 451.1 | 456.7 | 36.44 / 68.59 | 29.56 / 57.65 | 472.1 |
| df | 338.2 | 349.1 | 17.51 / 85.50 | 7.33 / 51.97 | 404.2 |
| A | 396.1 | 406.8 | 20.89 / 71.75 | 10.12 / 39.41 | 407.2 |
| B | 437.6 | 724.1 | 24.39 / 38.26 | 15.48 / 29.39 | 468.3 |
| C | 397.9 | 433.5 | 22.78 / 38.73 | 16.76 / 32.28 | 417.5 |
| **C+** | **277.8** | **313.3** | **22.00 / 35.84** | **15.18 / 30.40** | **279.9** |
| Cdf | 288.1 | 299.0 | 7.44 / 34.43 | 3.66 / 22.05 | 295.7 |

C+ changes only the post-heap lookup relative to C and saves 120.1 misses in the interleaved `evicted` run. Grouped `evicted` means for base, A, C and C+ were 201.9, 390.2, 192.6 and 71.5 pages. A regressed there. At 512 KiB C+ saved 47.2% of misses relative to base. Compare arms within a column because cache experiments ran separately. B computes global DF on the original table and runs its cursor on the shadow table. Its `fresh` and cache figures include both indexes and cannot predict a single-table cutover.

## Recall and scores

`assistant` occurred in 9,694/12,473 tenant rows (77.7%) and 24,366/90,000 overall (27.1%). Tenant/global ratios for `user` and `助手` were 71.7%/22.8% and 75.4%/20.8%. [FTS5 BM25](https://www.sqlite.org/fts5.html#the_bm25_function) uses table-wide IDF and mean length. Locally common terms can still have substantial weight.

| Interleaved query | Base matches | A matches | Base top 500 retained by A | Retained by B |
| --- | ---: | ---: | ---: | ---: |
| `assistant deploy` | 10,394 | 3,059 | 328 | 494 |
| `user routes` | 9,103 | 603 | 412 | 500 |
| `助手 预算` | 9,489 | 367 | 367 | 500 |
| `assistant updates` | 9,927 | 1,031 | 387 | 496 |
| `user project42` | 8,973 | 92 | 92 | 500 |
| `assistant ticket17` | 9,698 | 17 | 17 | 500 |
| `assistant foreignonly` | 9,694 | 0 | 0 | 500 |

For the first six mixed queries A retained 1,603 of 3,000 baseline candidate positions and B retained 2,990. The last case tests a surviving term found only in other tenants. Pruning `assistant ticket17` also removed the lexical moments by dropping below 500 hits. `assistant`, `assistant user` and `shared backlog` test the single-term, all-high and global-pruning cases respectively. In each layout A changed ordered candidates for 7/13 queries, B for 8/13. B's maximum absolute score difference on the same expression was 0.1110. Baseline agreement measures drift. No relevance labels or real preference judgments were available.

## Memory, writes and migration

- **A, C and C+** leave the disk format intact. Building the full projection once with interleaved writes took 269.6 ms and 11,263 misses. JS heap grew by 18.58 MiB across forced collections. The repository's budget estimate was 28.72 MiB. Grouped figures were 241.2 ms, 2,124 misses and 18.44 MiB. Existing projections already include the map. A adds a bounded DF cache. C/C+ added an 89,989-byte interleaved mask in 1.30 ms and zero payload for a contiguous range. Native binding copies, DF cache bytes and peak process memory were unmeasured. Forcing a new projection for one query could erase the savings.
- **B** builds a four-column shadow beside the [contentless index](../../../src/backends/sqlite/sqlite-text-index.ts) with the same tokenizer. A token uses `ns`, the UTF-8 hex encoding and a trailing `0`. The [column filter](https://www.sqlite.org/fts5.html#fts5_column_filters) is `tenant:"…" AND {text triggers dates}:(…)` with weights `bm25(1.0,1.5,1.0,0.0)`. The extra token still contributes to document length at zero weight. Interleaved lexical storage grew from 4.46 to 5.00 MiB (+12.1%) by `dbstat`, excluding mapping and surface indexes. Backfilling 90,000 records from relational rows with original rowids took 721 ms and 1,456 page writes. Grouped figures were 866 ms and 1,458 writes.
- **Write comparison.** After all reads, alternate 24 identical 500-row batches per lexical table, one transaction per batch, with automatic checkpoints off. Include tenant encoding and exclude common relational writes, trigram writes and text preprocessing. Interleaved batch P50/P95 went from 2.09/10.45 to 2.83/10.18 ms. Total time went from 73.41 to 91.39 ms and writes from 774 to 902 pages. Grouped totals were 64.82 to 87.04 ms and 776 to 956 pages. This isolates inserts. It does not estimate total write latency or migration downtime.
- **Legacy compatibility.** A rolled-back transaction showed a legacy three-column INSERT succeeding with one unrestricted hit and zero scoped hits. `contentless_delete` rejected a three-column UPDATE. Current `isCurrentLexical` checks for required columns and cannot prevent legacy writers. B would require explicit version gating, a coordinated write pause or dual writes and fallback to the original table until ready. Reconstruct triggers, dates and withdrawal state from authoritative records, preserve mapping and surface rowids and verify before a transactional switch. Keep a synchronized old table for rollback or rebuild from authoritative data. Mixed-version cutover, crash recovery and peak WAL use were untested.

## Measurement boundary

- Revision `e922bcd01a16`, Windows, i7-12700H, Node 26.13.0, SQLite 3.54.0, WAL, 4 KiB pages, mmap off. The [fixture](multitenant-fts5-fixture.mjs) uses seed 20261231. Of 90,000 rows in 50 tenants, `tenant:25` has 12,473 and others 1,582 or 1,583 each. IDs repeat across namespaces. The same corpus is shuffled or grouped by namespace. Production relational and text writers create live records without markers or event dates.
- [Experimental cursors](multitenant-fts5-cursors.mjs) use an in-process module hook to reuse the production single pass, heap and moments. The first 500 projected IDs stand in for vector candidates. The lexical cap is 500. Timing covers DF, SQL preparation, iteration, scoring, heap and ID resolution. It excludes connection setup, transaction boundaries, projection construction, vector work, supplementary NEAR/trigram, final ranking and HTTP. There is no concurrent tenant load, write invalidation or 2 CPU/2 GB constraint.
- The [runner](multitenant-fts5-isolation.mjs) serializes 13 equally weighted queries and shuffles queries and arms each round. Each arm gets its own connection. Two warmup rounds precede 12 measured warm rounds (156 samples), then three rounds each of `evicted` and `fresh` (39 each). Nearest-rank percentiles, 5,616 timed samples across three layout/cache combinations. Repeating fixed queries only characterizes this workload.
- Read [`sqlite3_db_status`](https://www.sqlite.org/c3ref/c_dbstatus_options.html) deltas on the same connection. Logical requests are HIT + MISS and may revisit a page. OS caching can serve MISS events, which cannot be translated directly into cloud IOPS. CACHE_USED measures connection page-cache occupancy after the query. FTS5 cursor rows are counted separately with the same MATCH and rowid bounds before the external map or mask. They exclude DF probes and internal FTS5 posting visits.
- This append-only fixture first verifies relational and FTS rowid alignment. The relational oracle then checks ownership, duplicates, omissions and scores for every cursor row. B permits score drift on the same expression. Full outputs of map, C and C+ must equal base. A and Cdf must equal df. No foreign rows reached tenant results in these tests.

## Reproduce

At the repository root use Node 26, installed root dependencies (`npm ci`) and a C compiler with `sqlite3ext.h`. The runner builds the [pager extension](multitenant-fts5-pager.c) in a fresh temporary directory, loads it only into the disposable databases, disables further extension loading and cleans up on exit. No cloud database or model is needed.

```sh
node --expose-gc docs/experiments/runtime/multitenant-fts5-isolation.mjs --out .temp/fts5-main.json
node --expose-gc docs/experiments/runtime/multitenant-fts5-isolation.mjs --layout mixed --cache-kib 512 --out .temp/fts5-small-cache.json
```

The Windows runs appended `--cc zig --include C:\Application\msys64\mingw64\include` to both commands. `--layout` accepts `both`, `mixed` or `grouped`. Other inputs are `--rows`, `--big-rows`, `--seed`, `--rounds` and `--cold-rounds`. JSON includes options, versions, plans, individual samples, group statistics and write batches. Inspect `results.mixed.phases.warm.summary.all` for the main table and `results.mixed.checks` for per-query differences. Invalid ranges, empty samples, foreign hits and mismatches in equivalence checks fail the run.

## Recommended implementation PR

1. **Start with C+ for exact retrieval.** Before the scan in `tryProgressiveHybridPage` borrow an eligible existing projection. Pass it through `runProgressiveLexicalAndScreen` to the primary cursor and post-heap lookup. Preserve global DF, tie order and positive-score moments. First reads can follow the existing path and build the projection later in `tryProgressiveProjection`. Limit the change to the unfiltered primary lexical branch.
2. **Bound lifetime.** Keep the progressive 50,000-row cap and resident budget. The map covers all `memory:*` entries and may contain cleared rows. Use it for membership only and preserve visibility checks. Publish and evict the mask with its projection, charging the rowid span. Fall back to existing SQL for empty maps, excessive spans, unsafe integers, writer transactions or uncertain freshness.
3. **Prevent stale mappings.** Cross-connection rebuilds can reassign rowids across tenants. A tenant revision alone cannot establish freshness. Check same-connection versions and changes. Across connections require a verifiable shared invalidation signal or fall back. Test repeated IDs, interleaving, deletion and reuse, forget, rebuilds, old snapshots, sibling writes and the 50,000-row boundary.
4. **Release checks and rollback.** Replay full `/search` on two CPUs and 2 GB with the same requests and concurrency. Compare Top-K, vector candidate scores, moments, read IOPS, P50/P95 and RSS. Revert the fast path on leakage, result drift, read or tail regressions. No data rollback is needed. Validate tenant pruning separately with relevance labels. Revisit B for unprojected tenants only if version coordination is feasible.
