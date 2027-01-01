# Coordinate HTTP cold search through document ownership

[简体中文](2027-01-01-http-cold-backfill.zh-CN.md) · [Terms](2027-01-01-http-cold-backfill.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Relates to:** [HTTP pipeline measurement](2026-12-31-http-pipeline-chaos.md)

## Problem

One background page can span several provider requests. Reserving the whole
page before the first search hides available records and makes the first
vector depend on the slowest request. Local queueing can consume an entire
attempt timeout before the provider receives any input.

## Decision

The [HTTP worker](../../../src/host/http/http-vector-backfill.ts) coordinates
cold publication with the same claims that prevent duplicate work. Small
initial batches shorten the dependency for a reader that has no free records.
The [transport](../../../src/providers/embedding-providers/http.ts) owns the
network deadline. Only background drains own repeated recovery attempts.
The [design](../../design/online-embeddings.md#local-http-backfill-and-cold-search)
defines the selection, waiting and error boundaries.

## Alternatives considered

A longer fixed wait also delays queries with eligible work beyond the claimed
prefix. Embedding the same records again spends quota twice. Retrying inside
the write path extends synchronous folds during outages.

## Consequences

The first batch may leave provider slots unused. Other namespaces can share
these slots. Waiting for publication can include provider admission time.
Claims and input quarantine are process-local. A restart can retry rejected
inputs. The [route tests](../../../tests/cli/local-memory-http.test.ts)
separate the blocked-prefix case from a query that needs the only batch.
The [chaos driver](../../../evals/concurrency/http-pipeline.ts) starts
`bin/nmg.mjs` to exercise the server in `dist/`. Rebuild before measuring.
