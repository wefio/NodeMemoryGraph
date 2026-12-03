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
The experiment stops at the Windows installation gate, so there is no
integrated after measurement.
