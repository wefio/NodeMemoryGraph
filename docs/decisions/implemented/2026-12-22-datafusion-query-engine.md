# DataFusion query engine integration

[English](2026-12-22-datafusion-query-engine.md) | [简体中文](2026-12-22-datafusion-query-engine.zh-CN.md) · [Terms](2026-12-22-datafusion-query-engine.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

Single-threaded TypeScript execution over dense vectors and session windows forced NMG to hand-maintain projection, predicate pushdown, windowing, and parallel Top-K infrastructure. At 50k–200k memories (1024-dim FP32), exact scans and multi-signal window queries needed multi-core columnar execution without losing ACID storage guarantees, algorithmic experimentation velocity, or bounded memory.

## Decision

Adopt a four-layer hybrid architecture with **Apache DataFusion 56.0.0** as an opt-in embedded query engine behind a thin Rust N-API crate (`native/nmg-datafusion/`):

1. **Embedding adapter capability (`src/providers/embedding-providers/types.ts`)**: `EmbeddingClient` declares optional `mrlPrefixDim?: number` (configured via `NMG_EMBED_MRL_PREFIX_DIM`). Storage and DataFusion inspect only this metadata field and never branch on model names.
2. **Authoritative storage (SQLite)**: Retains ACID transactions, WAL, monotonic transactional revision (`nmg_df_revision`), `nmg_memory_fts` (`-bm25()` with `LIMIT K`), and explicit forgetting truth.
3. **Outer orchestration (`src/compute/datafusion-backend.ts`, `src/compute/datafusion-search-bridge.ts`)**: Owns admission concurrency (`DataFusionAdmissionGate`), `AbortSignal` cancellation, first-class `SearchSnapshot`, opt-in dual-track rollout (`off` / `shadow` / `primary`) with telemetry-instrumented whole-stage fallback, and outer dynamic greedy selection (`SelectionState`).
4. **Inner query engine (`native/nmg-datafusion/`)**: Exposes DataFusion's `LogicalPlanBuilder` and `Expr` directly to TypeScript over `napi-rs` — **no custom JSON IR, no SQL string translator, and no changes to `compute-lowering.ts`**.

### Direct TS `LogicalPlanBuilder` / `Expr` API whitelist

| Category | Exposed primitives |
|---|---|
| Expressions | `dfCol`, `dfLitF64`, `dfLitI64`, `dfLitI32`, `dfLitStr`, `dfLitBool`, arithmetic, `pow`, `exp`, `log`, `sqrt`, `abs`, comparisons, boolean, `dfWhen`, `dfCoalesce`, `fillNull`, `cast`, `clip`, `alias` |
| Aggregates & windows | `dfAgg` (`max`, `min`, `sum`, `avg`, `count`), `dfWindow` (`lag`, `lead`, `max`, `min`, `sum`, `avg` with `partitionBy`, `orderBy`, optional `ROWS` / `RANGE BETWEEN`) |
| Relational plan steps | `filter`, `withColumn`, `select`, `join` (`inner`, `left`, `right`, `semi`, `anti`), `groupBy`, `sort`, `limit`, `explain`, `collect` |
| Physical primitives | `dfVecDot`, `dfVecDotBatch`, `batchVectorTopK`, sparse `dfFtsScatter(slots, scores)` |

### Three first-principles hybrid-boundary invariants

1. **Decouple ordering from 4 KB vectors**: Merge Growing deltas into a partition's canonical sorted `batches: Arc<Vec<RecordBatch>>` once on write (untouched partitions share `Arc`), and run column `project` before `filter_visible` so non-vector queries never copy vectors when tombstones exist.
2. **Single-owner lifecycle for large vector payloads**: Stream cold-start loads in 4,096-row chunks (`beginLoad` / `appendLoadChunk` / `finishLoad`) with an `O(1)` non-overlapping sorted-chunk fast path, default `maxRetainedRevisions = 2`, share one `Arc<RuntimeEnv>` (`FairSpillPool` + `DiskManager`) per `NmgEngine`, and compact at most 4 partitions per incremental call while dropping superseded snapshots immediately.
3. **Reduce before crossing FFI**: Perform per-query Top-K selection inside Rust for `batchVectorTopK` (returning only `Q * K` rows using portable runtime-dispatched AVX2+FMA and 4-query register-tiled `dot4_f32`) and inject FTS5 lexical hits as sparse `(slots, scores)` arrays.

### Version pin and upgrade policy

`native/nmg-datafusion/Cargo.toml` pins `datafusion = "=56.0.0"` with `default-features = false` and `Cargo.lock` committed. Portable binaries (no `target-cpu=native`) are built across Linux, macOS (arm64/x64), and Windows via `.github/workflows/native-datafusion.yml`. Any DataFusion upgrade must re-run the layered test suite and the M3.5 benchmark matrix.

## Alternatives considered

1. **DuckDB single engine**: Rejected because DuckDB overlapped with DataFusion's execution layer, scanned 1024-dim vectors 10–23x slower in local probes, lacked custom physical operator hooks, and boxed per-float `Float32Array` writes in `@duckdb/node-api`.
2. **MLIR custom compiler**: Rejected due to abstraction mismatch and heavy LLVM build/maintenance overhead compared to an embedded Arrow query engine.
3. **Custom JSON IR + Rust translator + `compute-lowering.ts` rules**: Rejected because exposing `LogicalPlanBuilder` directly eliminates an entire translation layer that tends to grow into a second planner.
4. **Distributed Milvus architecture**: Rejected as excessive operational complexity for a local-first single-workspace engine; only its storage concepts (`Sealed` + `Growing`, versioned delete bitset, revision guarantee, session partitioning) were adopted.

## Consequences

- Verified on portable release build (`76.12 MB` `.node`, down 48% from `146.8 MB` default features) against all M3.5 gates:
  - 5k W1/W3/W4 P50: `1.37 / 3.12 / 1.50 ms`; 500-row N-API round-trip P95: `0.43 ms`.
  - 50k W1/W3/W4 P50: `4.60 / 7.15 / 2.35 ms`; Growing `0% / 1% / 10% / 30%` flat at `7.25 / 7.35 / 7.07 / 7.23 ms`; W4 with 1% tombstones: `2.45 ms`.
  - 200k W1/W3/W4 P95: `15.78 / 25.14 / 4.79 ms`; steady-state RSS: `955.4 MB`, compaction peak RSS: `1,131.1 MB` (`< 1,536 MB`).
  - 50k `batchVectorTopK` 16-query throughput: `12.80 ms` (`1,250 QPS`, `3.95x` faster than independent scans).
  - SQLite 50k Arrow streaming load: `106.7 ms` (node `node:sqlite` row/BLOB read remains `950.0 ms`).
  - All 5 zero-Rust-change algorithm drills (exponential decay, ±2-hop windows, session normalization, two-stage Top-K join, `RANGE BETWEEN`) pass without editing Rust.
- `DataFusionDualTrackBridge` keeps production retrieval defaults unchanged until shadow evaluation confirms parity on live workloads.
- `FairSpillPool` enforces a real shared memory pool across queries with local disk spill verified at 24 MB on 150k full sorts.
- Post-merge calibration at 50k × 1024d (`mrlPrefixDim = 256`, 3-run median) updated defaults in `src/compute/datafusion-backend.ts`:
  - `batchThreshold = 4` (kept; `3` is `1.02×`, `4` is `1.38×`, `32` reaches `4.76×` / `1,312 QPS`).
  - `maxConcurrent = 16` (up from `4`; raises 16Q throughput W1 `322 → 417 QPS` `+30%`, W3 `216 → 303 QPS` `+40%`, and cuts W3 16Q P95 `74.0 → 52.8 ms` `-29%`).
  - Default `partitionCount` cap `8` (down from `16`; fastest 1Q W1 at `5.24 ms`, 1Q W3 at `8.66 ms`, and better 16Q W3 tail latency `68.8 ms` vs `71.7 ms`).

## Deferred

- Fused single-pass `MrlScanExec` physical operator driven by `mrlPrefixDim` for `N >= 50k` bandwidth-bound workloads.
- Retiring `js_v8_fused` after sustained dual-track shadow parity.
- Eliminating the `950 ms` 50k SQLite JS row/BLOB read cost via Rust-direct SQLite ingestion or mmap'd Arrow IPC snapshots.
- Default-enabling `DataFusionDualTrackBridge` in `search-batch.ts` and `search-compute-graph.ts`.
