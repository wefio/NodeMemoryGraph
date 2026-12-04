# Transactional SQLite vec0 benchmark

[中文](sqlite-vec-2026-12-04.zh-CN.md) · [Terms used](sqlite-vec-2026-12-04.terms.yaml)

## Method

Run the [vector retrieval benchmark](../../../scripts/bench-vector-matrix.ts)
with `node --expose-gc --experimental-strip-types scripts/bench-vector-matrix.ts`.
Measurements compare the matrix at `3bd2352f` with the vec0 cosine index on
Windows x64, Intel i7-12700H, and Node 26.13.0. The workload uses seeded
synthetic vectors, chunks on 40% of records, top 20, five cold reads,
40 warm reads, and a scope filter selecting 10% of records. The mixed phase
alternates one record and vector write with one search for 12 pairs. Cold
read latency excludes database open and one-time legacy index migration.

## Results

Read latencies are in milliseconds. Each cell gives the matrix result followed by vec0.

| Records × dimensions | Cold P50 | Warm P50 / P95 | Filtered P50 / P95 | First / second read after write |
| --- | ---: | ---: | ---: | ---: |
| 5,000 × 1,024 | 114.76 → 16.18 | 3.46 / 3.89 → 8.47 / 10.69 | 1.82 / 2.03 → 5.82 / 7.56 | 117.38 / 11.07 → 20.29 / 9.44 |
| 5,000 × 1,536 | 169.97 → 24.06 | 4.70 / 5.09 → 12.82 / 15.03 | 2.37 / 2.61 → 8.61 / 11.61 | 172.47 / 15.03 → 31.46 / 11.82 |
| 10,000 × 1,024 | 248.12 → 36.71 | 6.30 / 7.03 → 18.23 / 20.22 | 3.13 / 3.52 → 12.44 / 14.79 | 256.36 / 20.83 → 61.79 / 14.60 |

| Records × dimensions | Write/read pairs per second | Warm RSS (MiB) | RSS after alternating writes and reads (MiB) |
| --- | ---: | ---: | ---: |
| 5,000 × 1,024 | 8.16 → 48.10 | 176.1 → 185.2 | 342.2 → 171.9 |
| 5,000 × 1,536 | 5.45 → 33.22 | 242.6 → 245.4 | 480.0 → 216.4 |
| 10,000 × 1,024 | 3.61 → 25.54 | 279.8 → 293.9 | 538.8 → 247.6 |

RSS is process-wide, including mapped pages. Each run processes all three
shapes in the same process. RSS may include allocations retained from earlier
shapes, and the readings are snapshots after GC. They are not peak memory or
private working-set measurements.

At 10,000 × 1,024, the instrumented warm run placed 15.53 ms P50 in
unfiltered KNN, 0.78 ms in exact rescoring, and 0.44 ms in hydration SQL.
Filtered KNN was 8.30 ms P50. The steady-state cost is dominated by the
sqlite-vec flat scan. The mixed workload benefits from replacing
per-write matrix rebuilds with incremental updates.

The dataset measures backend latency on this host. Production distributions,
database file growth, and one-time migration duration were not measured.

## L2 and a smaller KNN window for hybrid retrieval

On the same Windows host, run the benchmark with
`--cases 10000x1024 --samples 30 --limit 100`. The dataset includes 4,000
chunk rows. The previous implementation at `ed9d0d3d` used cosine and a
300-row window. The new implementation uses Float32 L2 and 220 rows. Each
cell gives the previous result followed by the new result, in milliseconds.

| Query | Backend P50 / P95 | KNN P50 | Exact rescoring P50 |
| --- | ---: | ---: | ---: |
| Unfiltered | 19.93 / 23.24 → 16.90 / 18.63 | 15.53 → 13.60 | 2.53 → 2.03 |
| Scope matches 10% | 15.07 / 16.33 → 13.44 / 18.22 | 10.65 → 9.71 | 2.82 → 2.19 |

The filtered backend P95 rose in this run. In the paired prototype, all 60
queries returned the same IDs in the same order with identical scores, and
no query needed the exhaustive fallback. A regression test covers a
chunk-heavy query that does need it. Legacy cosine-to-L2 migration time
is outside the benchmark.
