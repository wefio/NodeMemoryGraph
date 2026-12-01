# Shared query embedding cache

[中文](2026-11-30-shared-query-embedding-cache.zh-CN.md) · [Terms used](2026-11-30-shared-query-embedding-cache.terms.yaml)

**Status:** implemented
**Approved:** auto

## Problem

The LoCoMo @20 and @100 passes send identical query text. HTTP and daemon share
the provider factory, and a configured client still sends repeated inputs for encoding.

## Decision

The factory attaches a recent-query cache to each configured client. The client
and exact query text determine reuse by default. Request-scoped clients may opt
into sharing through a data isolation scope and matching provider configuration.
Cache only successful, valid vectors.
Preserve cancellation and isolate returned arrays. See the
[online embedding contract](../../design/online-embeddings.md).

## Alternatives considered

An HTTP-specific cache leaves the daemon to implement the same reuse. A
persistent cache would require a query retention and provider identity contract
across service restarts.

## Consequences

Existing service instances can reuse vectors while every request still performs
retrieval and result fitting. Recreated Onlion clients reuse completed vectors
within a user scope in one isolate.
Independent concurrent requests keep separate cancellation.
