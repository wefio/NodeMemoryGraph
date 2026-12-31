# Tenant admission for shared embedding capacity

[简体中文](2026-12-31-http-tenant-policer.zh-CN.md) · [Terms](2026-12-31-http-tenant-policer.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

A tenant can exhaust a shared provider allowance while the global backfill queue stays short. Counting requests alone misses the difference between small queries and large batches.

## Decision

Keep [tenant admission](../../../src/host/http/tenant-policer.ts) independent of HTTP execution. Check request buckets and the caller's token cost in one synchronous operation. Charge separate background dispatches against the same tenant budget. A refusal leaves all credits available for other work.

## Alternatives considered

Charging only after a provider response allows concurrent calls to spend the same balance. A fixed minute counter also permits two full batches on opposite sides of a minute boundary.

## Consequences

Each instance accounts for admitted tokens in memory. Restarting clears balances. Replicas would need shared accounting to enforce a deployment-wide limit. The [configuration](../../design/hidden-features-registry/feature-register/runtime-config-and-profiles.md) has no effect on request handling or admin responses.
