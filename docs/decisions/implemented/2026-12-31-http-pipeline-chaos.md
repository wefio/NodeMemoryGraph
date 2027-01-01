# Measure HTTP backfill through a local provider

[中文](2026-12-31-http-pipeline-chaos.zh-CN.md) · [Terms](2026-12-31-http-pipeline-chaos.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

The admission simulation exercises scheduling in isolation. A successful search can also mean lexical fallback, and two background jobs can complete for a single stored vector. Neither a status code nor a queue counter distinguishes these cases.

## Decision

The [load driver](../../../evals/concurrency/http-pipeline-chaos.ts) uses the CLI HTTP listener, separate tenant keys and an isolated database. Only the embedding provider is simulated. Correlate the provider's batches with retrieval modes, HTTP telemetry and an independent read of committed rows. Start checks for deleted data after the server acknowledges the deletion.

## Alternatives considered

A virtual clock permits more trials but misses races during actual I/O. A live API spends quota and cannot reproduce a prescribed sequence of faults. Loopback preserves the process and storage boundaries while allowing controlled faults.

## Consequences

The [small tests](../../../tests/chaos/chaos-http-pipeline.test.ts) check the harness in the chaos job. Full loads and known failure probes run on demand. The [measurements](../../experiments/runtime/http-pipeline-chaos-2026-12-31.md) depend on local scheduling and synthetic vectors. They establish no latency target or semantic accuracy claim.
