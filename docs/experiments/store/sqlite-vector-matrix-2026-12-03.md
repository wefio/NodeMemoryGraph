# SQLite vector matrix baseline

[中文](sqlite-vector-matrix-2026-12-03.zh-CN.md) · [Terms used](sqlite-vector-matrix-2026-12-03.terms.yaml)

## Reproduction

Run from NMG at `c68d42d2` with the
[benchmark script](../../../scripts/bench-vector-matrix.ts). The December 3
baseline uses Node 26.13.0 on Windows x64 with an Intel i7-12700H.

```powershell
node --experimental-strip-types scripts/bench-vector-matrix.ts
```

Each case seeds a temporary SQLite database with deterministic Float32 vectors
and one chunk for 40% of its records. The filter selects 10% of records by scope.
The top-20 timing includes opening and closing the read view. Cold samples use
five fresh backend instances on the same database with the OS page cache intact.
Warm and filtered P50/P95 use 40 queries each after eight warmup queries. The
write sequence inserts a record and saves its vector, then times two queries.
Separate instrumented samples measure SQL time.

## Baseline results

All timings are milliseconds.

| Records × dimensions | Chunk rows | Cold P50 / P95 | Warm P50 / P95 | Filtered P50 / P95 | After write, query 1 / 2 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5,000 × 1,024 | 2,000 | 74.05 / 90.84 | 18.97 / 21.35 | 5.92 / 6.91 | 74.23 / 104.42 |
| 5,000 × 1,536 | 2,000 | 104.94 / 106.36 | 97.06 / 104.52 | 16.57 / 19.68 | 109.97 / 119.29 |
| 10,000 × 1,024 | 4,000 | 154.29 / 167.60 | 151.06 / 159.87 | 30.40 / 32.98 | 182.12 / 170.33 |

| Records × dimensions | Candidate filter SQL, warm / filtered P50 | UDF query SQL, warm / filtered P50 | Warm hydration SQL P50 | Warm remaining time P50 |
| --- | ---: | ---: | ---: | ---: |
| 5,000 × 1,024 | 10.97 / 4.01 | — | 0.60 | 7.10 |
| 5,000 × 1,536 | — | 91.62 / 15.72 | 0.25 | 0.30 |
| 10,000 × 1,024 | — | 157.63 / 27.15 | 0.32 | 0.31 |

The first case spends over half its warm latency on candidate SQL. Its
remaining time includes scoring, ranking, read-view management, and JavaScript
hydration. The other two cases exceed the 32 MiB matrix cap after counting chunk
rows and score inside the SQLite UDF query. Stage medians come from separate
instrumented samples and do not sum to the reported end-to-end medians.

## NumKong installation and kernel probe

The npm registry publishes `@numkong/win32-x64@7.8.7` and
`@numkong/linux-x64@7.8.7`, both with a `numkong.node` binary. A clean
`npm install numkong@7.8.7` on Windows with Node 26.13.0 and npm 11.20.0
downloaded the platform package and still ran `node-gyp-build`. The build
failed with MSVC `C2059` in `include/numkong/cast/serial.h:897`.
Under the repository's current script policy, declaring NumKong as optional
returned install exit code 0 and dropped the package after the same lifecycle
failure. The Linux x64 probe loaded the platform binary in WSL with Node
24.18.0 and npm 11.16.0. This did not exercise the GitHub CI matrix.

Skipping lifecycle scripts in a diagnostic Windows install let the prebuilt
addon load. The published `Matrix.fromTypedArray`, `dotsPack` and `dotsPacked`
APIs scored a whole matrix in one native call with a reusable output buffer.
Float32 inputs produced a Float64 output. Maximum absolute error against the
JavaScript Float64 accumulator was below `2.1e-16` in these probes.

| Vector rows × dimensions | JS contiguous dot P50 | NumKong per-row dot P50 | NumKong packed dot P50 | Pack time | Packed memory (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 7,000 × 1,024 | 5.78 | 4.54 | 2.67 | 17.27 | 27.50 |
| 7,000 × 1,536 | 8.69 | 6.18 | 3.90 | 25.06 | 41.07 |
| 14,000 × 1,024 | 11.48 | 8.76 | 5.32 | 36.20 | 55.01 |

On the same machine, the local `aml-textual-memory` checkout at `2e56bdb` ran
`DenseIndex.scores` with NumPy 2.5.2 and one BLAS thread. Scoring plus
`argpartition` for top 20 took P50 **10.77 / 16.31 / 21.44 ms** for the same
three vector shapes. Contiguous NumPy took **1.01 / 1.56 / 1.65 ms**. These
controls use synthetic vectors and exclude storage, filtering, chunk
aggregation and hydration. The NumKong figures above measure scoring alone.
The wrapper experiment stopped at the Windows installation gate.

## Integrated platform packages and matrix cache

The follow-up installs the four optional platform packages directly. The
Windows x64 package loaded with Node 26.13.0 and the Linux x64 package loaded
with Node 24.18.0 in WSL, both without a NumKong build lifecycle. Both
executed the native packed operation. macOS binaries were resolved in the
lockfile and await a host runtime check.

The same benchmark command and fixture shapes produced these results.
Each cell lists Before → After in milliseconds.

| Records × dimensions | Cold P50 / P95 | Warm P50 / P95 | Filtered P50 / P95 | After write, query 1 / 2 |
| --- | ---: | ---: | ---: | ---: |
| 5,000 × 1,024 | 74.05 / 90.84 → 121.03 / 127.47 | 18.97 / 21.35 → 3.57 / 3.94 | 5.92 / 6.91 → 1.88 / 2.18 | 74.23 / 104.42 → 121.87 / 10.06 |
| 5,000 × 1,536 | 104.94 / 106.36 → 175.84 / 177.24 | 97.06 / 104.52 → 4.84 / 5.37 | 16.57 / 19.68 → 2.33 / 2.55 | 109.97 / 119.29 → 182.25 / 14.12 |
| 10,000 × 1,024 | 154.29 / 167.60 → 246.16 / 258.41 | 151.06 / 159.87 → 6.45 / 7.21 | 30.40 / 32.98 → 3.17 / 3.70 | 182.12 / 170.33 → 268.10 / 18.49 |

All three warm shapes use the matrix. Whole-matrix candidate filtering SQL
is absent from the default query. For 5,000 × 1,024, candidate-filter SQL P50
changed from 10.97 ms to zero on the default query and 4.01 ms to 0.11 ms on
the filtered query. Warm hydration SQL was 0.43 / 0.39 / 0.48 ms P50 across the
three shapes. The remaining warm time was 3.16 / 4.36 / 5.90 ms P50. That
remainder includes scoring, aggregation, top-k, read management and result
construction.

The first query now pays for the synchronous matrix build, including after
a write to the active version. Its P50 increases for all three shapes. The
next post-write query can reuse the matrix. The warm NMG figures are below
the local `aml-textual-memory` dense scoring controls for these shapes.
NMG candidates and the Python scores-plus-selection probe have distinct
measurement boundaries.

## Shared query packing on FiQA

On Windows x64 with NumKong 7.8.7, a local probe used 16 contiguous blocks of 512 normalized FiQA vectors, 1,024 dimensions, and the first 20 vectors as directions. Median over seven passes for 20 directions was 80.2 ms packing each memory block on every pass, 62.0 ms reusing resident packing, and 46.8 ms packing the directions once per pass. These native timings cover dot products only. The last approach allocated 81,920 bytes for contiguous directions, 82,464 bytes for native packing and 81,920 bytes for reusable scores. A packed memory block alone took 2,109,504 bytes. The new path does not remove previously resident copies.

The engine replay used the 57,598-row FiQA SQLite projection, the first 16 sorted test question IDs and 16 cached document vectors as query proxies, two warmups, 16 simultaneous requests, and Top-20. Each budget ran four rounds in one process in baseline, query packing, query packing, baseline order. Baseline disabled only query packing. Times below average the two rounds per implementation. Scan time sums the vector and anchor calls. P50 uses the eighth completion. All times are seconds.

| Resident budget / width | Scans before → after | P50 before → after | Last completion before → after |
| --- | --- | --- | --- |
| 768 MiB / 2 | 4.055 → 2.728 | 10.574 → 9.802 | 20.148 → 18.616 |
| 1 GiB / 4 | 4.027 → 2.116 | 10.660 → 9.849 | 20.566 → 19.028 |

A separate fresh-process pair at width two regressed from 19.09 to 21.45 seconds. Peak RSS rose from 927 to 952 MiB at width two and from 985 to 991 MiB at width four. Both fresh-process pairs preserved every returned ID and position and every nonnumeric field. Maximum absolute numeric drift was 3.56e-15 or less. These are local performance samples with variable host load, without a relevance evaluation or a guarantee for near ties.

## Retaining memory-side packing under a byte limit

A Windows x64 probe over 8,192 FiQA rows with 1,024 dimensions compared fully packed and flat pages. Across nine rotated passes, single-direction scoring took a median 3.74 ms packed and 9.18 ms flat. Five-anchor scoring took 15.60 ms packed, 32.03 ms flat and 19.40 ms with query packing. Small projections therefore keep on-demand packing. If page admission cannot cover the copies, the projection drops all memory-side packs. This can slow workloads near the capacity boundary that previously retained most copies.

The same 57,598-row fixture and proxy queries as above compared `28a08772` and lazy packing in separate processes, one pass per budget and implementation. Each pass ran a cold query, another warmup, five serial requests, and 16 simultaneous requests. The final column is the process peak across the entire pass.

| Budget | Version | Cold (s) | Serial P50 (s) | 16-request P50 (s) | Peak RSS (MiB) |
| --- | --- | ---: | ---: | ---: | ---: |
| 512 MiB | Baseline | 5.99 | 3.80 | 11.97 | 1,399 |
| 512 MiB | Lazy | 5.98 | 1.47 | 10.21 | 849 |
| 768 MiB | Baseline | 7.01 | 1.38 | 12.62 | 1,021 |
| 768 MiB | Lazy | 8.31 | 1.17 | 9.13 | 900 |

At 768 MiB both runs used eight pairs. Estimated retained cache fell from 566,406,636 to 536,816,236 bytes, including 29,533,056 bytes of native copies and a correction of 57,344 bytes for unallocated scratch. At 512 MiB the baseline evicted the candidate projection after every serial query, even after releasing copies. Lazy packing kept it across the entire replay. Only 54,676 bytes of headroom remained, so the new run admitted one lane at a time. All returned IDs, positions and nonnumeric fields matched. The maximum absolute numeric difference was below 3.56e-15. Load varied across processes. RSS includes allocations and GC outside the retention budget. Neither RSS nor timing differences are guaranteed savings.
