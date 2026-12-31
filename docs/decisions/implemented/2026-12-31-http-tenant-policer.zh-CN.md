# 共享嵌入额度的租户准入

[English](2026-12-31-http-tenant-policer.md) · [术语](2026-12-31-http-tenant-policer.terms.yaml)

**Status:** implemented
**Approved:** explicit

## 问题

全局回填队列很短时，单个租户仍可能耗尽共享的提供商额度。只统计请求次数无法区分短查询和大批量嵌入的成本。

## 决策

将[租户准入](../../../src/host/http/tenant-policer.ts)与存储执行解耦，并在 [HTTP 路由](../../../src/host/http/local-memory-http.ts)获取后端句柄之前强制执行。一次同步操作检查请求令牌桶及估算的 Token 成本（`/add` 与 `/search` 按 `ceil(chars / 4)` 估算，`/delete` 为 `0`）。独立派发的后台任务可通过 `reserveEmbedding` 使用同一租户预算。拒绝时返回 `429` 与 `Retry-After`，并保留所有额度供其他操作使用。

## 考虑过的替代方案

等提供商响应后再扣费，会让并发调用重复使用同一份余额。固定分钟计数还允许在分钟边界前后连续用完两份额度。

## 后果

各实例在内存中统计准入时扣减的 Token，重启后清零。多副本共用限额需要共享计数。[配置](../../design/hidden-features-registry/feature-register/runtime-config-and-profiles.zh-CN.md)已在 `/add`、`/search`、`/delete` 上生效，`/admin/status` 通过 `tenantPolicer` 字段返回脱离内部状态的快照。
