# Measure and reduce shared local memory latency

[中文](2026-11-30-shared-local-latency.zh-CN.md) · [Terms used](2026-11-30-shared-local-latency.terms.yaml)

**Status:** implemented
**Approved:** auto

## Problem

Repeated reads and scoring work add latency across local entrypoints.
Cold document embedding can dominate synchronous batch writes.

## Decision

Reuse prepared writes and batch neighborhood reads in the SQLite backend.
Read overlapping retrieval candidates once per snapshot. Keep scoring and
candidate selection on their existing contracts. Use Node 24.0 as the support
floor and Node 26 for primary development and CI. Run a minimum-version
compatibility job separately.

Keep the local BGE model precision and padded-token budget configurable.
Default to float32 and fixed-count batching. Measure first-use embedding
separately from a fresh-database replay that reuses identical encoded input.
See the [shared query cache decision](2026-11-30-shared-query-embedding-cache.md)
and [measurements](../../experiments/runtime/shared-local-latency-2026-11-30.md).

## Alternatives considered

A service-local optimization would reach fewer consumers. Changing numerical
precision by default could change ranking. Returning a write receipt before
encoding would change the completion point under measurement.

## Consequences

The shared SQLite path does less duplicate work. The measured cold document
embedding time still exceeds the 50 ms target for several workloads.
