# Maintain SQLite vec0 in the write transaction

[中文](2026-12-04-transactional-sqlite-vec.zh-CN.md) · [Terms used](2026-12-04-transactional-sqlite-vec.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Supersedes:** [Scope SQLite vector matrix invalidation to its inputs](../archived/2026-12-03-sqlite-vector-matrix-generations.md)

## Problem

The process-local matrix rebuilt after a vector mutation. That rebuild made
cold reads and alternating writes and searches expensive, and multiple
snapshots could hold independent copies of the same vectors.

## Decision

SQLite connections load the pinned sqlite-vec 0.1.9 extension at open. The
registry binds each model and shape to a derived L2 index over unit vectors. Namespace
partitioning and scope and session metadata restrict KNN. Primary and chunk
rows use stable logical keys for point deletes before replacement. The writer
updates the source rows and index in the same transaction. SQLite maps
file-backed index pages for readers.

The KNN row window is 2.2 times the record limit rounded up, with a floor of
60 and a cap of 512. For unit vectors, the L2 distance maps to cosine as
`1 - distance² / 2`. The weighted record score is bounded above by its best
vector score. The query recomputes candidate scores from the original data.
If the row-level cutoff, including a Float32 rounding margin, cannot
establish the record top-k, the same scorer evaluates the whole eligible set.
Relational filters and dimensions above the vec0 limit use that scorer directly.

## Alternatives considered

- Retaining the process-local matrix preserves its warm-query throughput at
  the cost of write-triggered rebuilds and per-process vector copies.
- An unconditional bounded KNN window drops record winners when multiple
  chunks crowd the window. It also makes the selected equal-score IDs depend
  on the virtual table's row ordering.
- Cosine scanning repeats norm reductions for vectors already normalized.
  Int8 coarse ranking adds admission error and did not speed up unfiltered
  warm searches in the Windows probe.

## Consequences

Opening a cosine-format registry rebuilds its derived indexes from the source
vectors and commits the L2 format marker in the same transaction.
The new table names encode the metric, so a reader using the cosine format
rejects the migrated index. Upgrade SQLite readers and writers together.
Rebuild the derived indexes after repairing source vectors with SQL. The
extension must be installed on supported platforms for the backend to open.
The persisted vector index increases database storage and trades warm-query
latency for cheaper cold and mixed read/write workloads. The
[benchmark](../../experiments/store/sqlite-vec-2026-12-04.md) records the measured differences.
