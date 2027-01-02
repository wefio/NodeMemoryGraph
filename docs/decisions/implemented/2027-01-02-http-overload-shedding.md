# Bound HTTP work and search egress per listener

[简体中文](2027-01-02-http-overload-shedding.zh-CN.md) · [Terms](2027-01-02-http-overload-shedding.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

Several tenants can exhaust a shared uplink even when every caller stays within quota. A slow upload can also hold resources before a user ID is available. CPU utilization alone reveals neither condition.

## Decision

Keep [admission](../../../src/host/http/http-overload.ts) independent of worker scheduling and [tenant quotas](2026-12-31-http-tenant-policer.md). Share one optional in-flight cap across the three data routes. Hold a slot through handler completion and the HTTP adapter's response finish or disconnect. Check the independent byte budget only for searches. Keep health and local administration reachable.

Reserve estimated bytes synchronously before reading the body so concurrent searches cannot spend the same credit. Reconcile the reservation once against the encoded body, returning the reservation on errors. Carry oversize debt forward. Only the listener knows the encoding it sends, so it handles negotiated gzip when accounting is enabled.

## Alternatives considered

Queueing requests adds latency during sustained overload. Counting completed bytes alone admits a whole simultaneous wave on an empty history. A cap on search workers cannot observe a slow link after retrieval finishes.

## Consequences

The [settings](../../../onlion/README.md#http-overload-protection) are opt-in and per listener. Estimates can miss changes in page size. The bucket bounds admission over time and cannot pace an individual transfer or observe TCP retries. The [loopback experiment](../../experiments/runtime/http-overload-2027-01-02.md) measures this boundary. Diagnostic counters contain only totals, and snapshots omit raw backfill errors that could echo sensitive input.
