# 一次写入两条消息可能导致 HTTP 删除失败

[English](0009-fts-delete-rowid.md) · [术语](0009-fts-delete-rowid.terms.yaml)

**Status:** open

## Executive summary

在 Node 26.13.0 上，删除同批导入的两条消息返回 HTTP 500。FTS5 产生了超过安全整数范围的内部行号。调用方虽未使用删除结果，Node 仍会转换这个行号。原有路由测试把消息拆成多次写入，遗漏了这种索引布局。

## Summary

新建 HTTP 数据库，一次 `/add` 写入两个不同文本，随后按这次的 `request_id` 删除。[复现脚本](../experiments/runtime/http-pipeline-chaos-2026-12-31.zh-CN.md)在保留 HTTP 错误响应的同时捕获底层异常。

## Impact

事务回滚，调用方不能认定对应数据已擦除。探针只写合成数据。受影响的 Node 和 SQLite 版本范围尚未确定。

## Timeline

预热搜索后并发删除失败，改成按记忆 ID 串行删除仍失败。移除搜索、其他租户和并发客户端后，剩下两个请求即可复现。独立的内存 FTS5 实验得到相同数值。

## Root cause

[deleteMemoryTextIndex](../../src/backends/sqlite/sqlite-text-index.ts)使用映射表中的小行号删除记录。在带有 `content=''` 和 `contentless_delete=1` 的 FTS5 表中，同一事务插入两行，再用两条语句依次删除。第二次删除时，用 BigInt 读出 `last_insert_rowid()` 为 `9007336693694464`。默认的 `StatementSync.run` 在转换 `lastInsertRowid` 时抛出 `ERR_OUT_OF_RANGE`。同一连接上后续无关的删除语句也能读到这个值。

## Guardrails added

[脚本](../../evals/concurrency/http-pipeline-chaos.ts)的独立 `fts` 用例会在受影响的服务上失败。问题尚未修复，当前没有阻断式回归检查。

## Lessons

测试同批导入的多条记录连续删除，并检查该连接上的下一次写入。仅改变单条语句的返回值模式，仍会保留连接上的最后行号。
