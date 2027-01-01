# 按文档认领状态协调 HTTP 冷启动检索

[English](2027-01-01-http-cold-backfill.md) · [术语](2027-01-01-http-cold-backfill.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Relates to:** [HTTP 流水线测量](2026-12-31-http-pipeline-chaos.zh-CN.md)

## Problem

一个后台回填页可能跨越多次上游请求。首次搜索前认领整页，会遮住后续可用记录，并让首条向量的写入时间取决于最慢的请求。请求尚未发出，本地排队就可能耗尽单次请求的超时时间。

## Decision

[HTTP 回填服务](../../../src/host/http/http-vector-backfill.ts)用同一份文档认领状态防止重复计算，并协调冷查询等待首条向量。缩小首批能缩短没有空闲记录时的等待。[传输层](../../../src/providers/embedding-providers/http.ts)负责单次网络请求的超时，持续重试由后台排空任务负责。[设计文档](../../design/online-embeddings.zh-CN.md#本地-http-回填与冷启动检索)定义选择、等待与错误处理的边界。

## Alternatives considered

延长固定等待时间仍会拖慢能从已认领前缀之后取到记录的查询。重复嵌入会多消耗一份配额。在写入路径持续重试会延长服务故障期间的同步操作。

## Consequences

首批可能留有空槽，其他命名空间可以合批利用。等待写入的时间可能包含上游准入排队。认领和输入隔离只在进程内生效，重启后可能重试被拒输入。[路由测试](../../../tests/cli/local-memory-http.test.ts)分别覆盖前缀被占用和只能等待唯一批次两种情况。

[混沌脚本](../../../evals/concurrency/http-pipeline.ts)通过 `bin/nmg.mjs` 启动 `dist/` 中的服务，测量前需重新构建。
