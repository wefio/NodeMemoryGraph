# HTTP 冷查询看不到可用的待处理记录

[English](0010-http-backfill-ownership.md) · [术语](0010-http-backfill-ownership.terms.yaml)

**Status:** resolved

## Executive summary

HTTP 回填可能在一次超时后停止，队列仍有积压。冷查询也可能看不到后台认领范围之后的可用文档，只返回词法结果。原有测试分别覆盖各条路径，没有强制后台在查询之前认领首页。

## Summary

共享上游容量时，排队中的请求可能在本地过期。回填任务记录 `23` 后退出。前台查询在有限的候选窗口内只看见已认领的 ID，转而等待整页完成。

## Impact

已提交的记忆仍可通过词法检索读取。混合检索与额度释放可能停滞，直到其他操作重新调度回填。

## Timeline

前台补算测试从无人认领的冷索引开始。[负载脚本](../../evals/concurrency/http-pipeline-chaos.ts)还覆盖了异步写入后立即查询的顺序。通过阻塞后台页面和单独注入传输故障，分别复现了两条路径。

## Root cause

后台用同一个返回值表示空闲与失败。单次请求计时包含本地准入时间。前台先限制前缀长度再过滤，当前服务的批次 Promise 也无法观察另一个命名空间发起的合批。

## Guardrails added

[传输层测试](../../tests/core/embedding/embedding-provider.test.ts)占用许可直到超过下一次请求的超时时间。[服务测试](../../tests/integration/memory-http-service.test.ts)检查重试、输入隔离和额度。[路由测试](../../tests/cli/local-memory-http.test.ts)与[跨命名空间测试](../../tests/core/embedding-piggyback-batcher.test.ts)控制认领顺序。

## Lessons

联合检查检索模式和数据库剩余记录。HTTP 响应成功时可能缺少向量，工作线程空闲时存储中也可能仍有积压。
