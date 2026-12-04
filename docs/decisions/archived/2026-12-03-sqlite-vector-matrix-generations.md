# Scope SQLite vector matrix invalidation to its inputs

[中文](2026-12-03-sqlite-vector-matrix-generations.zh-CN.md) · [Terms used](2026-12-03-sqlite-vector-matrix-generations.terms.yaml)

**Status:** archived
**Archived:** 2026-12-04
**Superseded by:** [Maintain SQLite vec0 in the write transaction](../implemented/2026-12-04-transactional-sqlite-vec.md)
**Approved:** explicit

## Problem

The bulk scorer delayed a matrix build until the second visit to a reader
snapshot and discarded the cache on a database-wide data version change. Even
after a cache hit, candidate selection joined every cached ID through SQL.

## Decision

Use SQLite-triggered generations from the same snapshot as the vectors and
memories. Memory keys, search eligibility, and session visibility affect the
namespace generation. Primary and chunk vectors affect the model generation
inside that namespace across dimensions. Readers can share a matrix when both
generations match. A request-scoped writer uses a short read transaction for
candidate selection and hydration.

Keep eligible normalized rows under a 128 MiB per-matrix and 256 MiB shared
cache budget. Count the contiguous array, the optional packed allocation and
estimated metadata. Session-only queries rank the matrix directly. For other
filters SQL supplies IDs to the matrix. Ranking keeps the original
maximum/average weighting across primary and chunk vectors, and binary ID
order for equal scores. The live shortlist is bounded by the requested top-k.

## Alternatives considered

- In-process counters and a database-wide `PRAGMA data_version` can catch
  external writes, but cannot identify which namespace or model changed in
  an independently held SQLite snapshot.
- Raising the cap alone reduces fallback frequency while retaining the
  default SQL filter scan and JavaScript dot cost.

## Consequences

An eligible cold query includes synchronous load, normalization and packing.
A write affecting the active generation requires a rebuild on the next query.
Other namespaces and models retain their matrices. SQL cosine handles
undersized matrices, legacy payloads and corrupt vectors. Normalization to
Float32 can round scores differently from the SQL scalar computation.
[The comparison](../../experiments/store/sqlite-vector-matrix-2026-12-03.md)
reports warm, cold, filtered and post-write costs.
