# Local batch and query latency

[中文](shared-local-latency-2026-11-30.zh-CN.md) · [Terms used](shared-local-latency-2026-11-30.terms.yaml)

Batch writes with completed embeddings did not meet 50 ms. On the measured
GPU, BGE-M3 encoding alone took 74 ms median for 16 inputs with float16.
Brief cold queries can fit the budget at the median. P95 depends on the
workload. Repeated queries reuse the completed query vector.

## HTTP workloads

Node 26.13.0, Windows, SQLite and an RTX 3060 Laptop GPU ran local AML
requests with BGE-M3 at 1,024 dimensions. Runs used fresh databases, one
request at a time, and excluded service startup, dataset loading and
answer generation. Float32 used the regular 5 ms batch wait. Float16
used zero wait. Both precision and wait changed in this comparison.
LoCoMo used one complete conversation and its first 40 eligible queries.
Other rows used up to three sessions per namespace and up to 20 source messages
per session. The existing client split long inputs and handled write refusals.
These are latency slices. They do not compare full benchmark quality.

| Workload | Adds / queries per arm | Add P50 ms, float32 → float16 | Cold @20 P50 / P95 ms, float32 → float16 | Warm @100 P95 ms, float32 → float16 |
| --- | ---: | ---: | ---: | ---: |
| LoCoMo | 28 / 40 | 196.8 → 83.2 | 62.7 / 75.1 → 46.9 / 60.0 | 49.9 → 50.0 |
| BEAM | 12 / 20 | 970.9 → 322.5 | 64.9 / 75.8 → 50.1 / 62.9 | 50.4 → 49.0 |
| HaluMem | 4 / 10 | 180.8 → 89.6 | 61.6 / 64.0 → 43.9 / 49.1 | 34.9 → 36.9 |
| LongMemEval | 27 / 6 | 494.4 → 171.1 | 65.8 / 71.2 → 49.4 / 54.6 | 44.3 → 39.4 |
| PersonaMem v2 | 7 / 6 | 796.6 → 273.6 | 56.8 / 69.4 → 42.0 / 45.8 | 32.1 → 37.7 |

Every cold search reported hybrid retrieval. The two float32 LoCoMo arms returned
the same ordered content for every query and cutoff. Float16 matched the
exact order for 30 of 40 queries at @20 and zero at @100. Mean overlap of
distinct content was 99.38% at @20 and 99.90% at @100. The experiment did
not assess the effect on answer quality. Keep float16 opt-in and use a
separate model label and index. See the [local BGE setup](../../../evals/omnimemeval/README.md).

## Packed document transport

An additional float16 replay enabled the shared client's Base64 document option.
All 80 LoCoMo query pages had exactly the same order as the float16 numeric run.
Add P50 changed from 83.2 to 93.8 ms on LoCoMo, 322.5 to 320.7 ms on BEAM,
89.6 to 79.9 ms on HaluMem, 171.1 to 169.1 ms on LongMemEval and 273.6 to
269.8 ms on PersonaMem v2. The effect on end-to-end latency varied across
workloads. Keep packed transport explicit for compatible endpoints.
[Document wire option](../../design/online-embeddings.md#local-response-format-negotiation).

On a fixed 16-input float32 batch, eight measured requests per encoding
returned identical vectors after decoding. The body shrank from 348,318 to
88,246 bytes. Median provider round-trip latency was 113.0 ms with numeric
JSON and 124.1 ms with Base64 in that local run.

## Shared path evidence

- **Embedding.** Miniflare's second Onlion request made zero provider query
  calls after the first made one. A different user still made its own call.
  The wrapper also preserves the transport timeout. [Provider contract](../../design/online-embeddings.md).
- **Storage.** SQLite watermarks avoid repeating an empty vector-queue scan.
  The native driver reuses relational and full-text write statements on the
  same connection. Two alternating synthetic write pairs put P50 for 64
  records at 23.8 ms before and 22.4 ms after. For 128 records P50 was
  48.9 ms before and 47.5 ms after. P95 remained above 50 ms for 128
  records even without embedding. [Vector queue](../../../src/backends/sqlite/sqlite-vectors.ts),
  [relational writes](../../../src/backends/sqlite/sqlite-relational-writes.ts),
  [text index](../../../src/backends/sqlite/sqlite-text-index.ts).

The timing target depends on an input-size and model budget. As measured,
further NMG-side optimizations alone cannot bring 16-input BGE-M3 document
encoding under 50 ms on this machine.

## Fixed-model retrieval profile

An instrumented service replay used a copy of the LoCoMo float32 SQLite
snapshot and the same recorded query vectors in both arms. The comparison
excludes model execution and HTTP transport. SQLite now fetches all
collaborative-filtering seeds in one indexed query and hydrates the union of
the two lexical channels once, reusing records already loaded for the vector
channel in the same snapshot. Scores and recall ordering use their existing
implementations.

| Cutoff | NMG path median, before → after | Neighborhood stage median, before → after |
| --- | ---: | ---: |
| @20 | 16.0 → 14.6 ms | 2.2 → 1.5 ms |
| @100 | 26.0 → 20.6 ms | 7.3 → 3.8 ms |

All 80 page IDs, scores and profile outputs matched. These measurements
cover one snapshot, including two warm-up searches and profiler overhead.
[Collaborative-filtering reads](../../../src/backends/sqlite/sqlite-implicit-cf.ts),
[lexical candidate hydration](../../../src/backends/sqlite/sqlite-backend.ts).

A separate replay timed each of 28 successful LoCoMo Add requests using the
original float32 model. The medians inside the service were 166.1 ms total,
156.9 ms in the document provider call, 8.1 ms in the memory engine
(including 3.3 ms in the initial SQLite transaction), and 0.7 ms to publish
the vectors. Stage medians are computed independently.

## Configurable token budget and repeated-content totals

The same LoCoMo conversation and 40 queries ran with the local float32 BGE-M3
service. Each run executed 28 Adds, then 40 searches at each cutoff. The
first run populated an in-memory benchmark proxy with 419 document inputs
and 40 query inputs. The second run used a fresh NMG database and reused
those vectors by exact rendered input and provider request configuration.
It executed the write and search paths and made zero calls to BGE. Startup
is outside the measured wall times.

| Padded-token budget | First run wall time | Reuse wall time | Reuse Add / @20 / @100 request sums |
| ---: | ---: | ---: | ---: |
| Disabled | 10.63 s | 4.38 s | 1.22 / 1.41 / 1.75 s |
| 768 | 10.16 s | 4.18 s | 1.08 / 1.40 / 1.70 s |

The 80 ordered result pages matched between the first and second runs
within each budget setting. The warm timing includes cache lookup and
serialization. Since no model calls ran in the warm path, the difference
between its two samples does not measure a token-grouping benefit.
[Budget configuration](../../../evals/omnimemeval/README.md#integration-boundary).
