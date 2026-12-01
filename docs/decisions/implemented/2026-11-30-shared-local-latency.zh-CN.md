# 测量并降低共享本地记忆路径延迟

[English](2026-11-30-shared-local-latency.md) · [所用术语](2026-11-30-shared-local-latency.terms.yaml)

**Status:** implemented
**Approved:** auto

## 问题

重复读取和评分增加多个本地入口的延迟。首次文档编码占据同步批量写入的主要时间。

## 决策

在 SQLite 后端复用写入语句、批量读取邻域，并在同一快照中复用重叠候选。
评分和候选选择继续使用现有契约。最低支持 Node 24.0，主要开发和 CI 使用 Node 26，
并运行单独的最低版本兼容检查。

本地 BGE 的精度与填充 token 预算按配置选择。默认使用 float32 与固定条数微批。
首次编码单独计时，新库回放按相同的实际编码输入复用向量。
参见[共享查询缓存](2026-11-30-shared-query-embedding-cache.zh-CN.md)和
[实验记录](../../experiments/runtime/shared-local-latency-2026-11-30.zh-CN.md)。

## 考虑过的替代方案

服务私有优化覆盖的消费者较少。默认改变精度可能影响排序。
在编码前返回写入回执会改变本次测量的完成点。

## 后果

共享 SQLite 路径减少重复工作。部分负载的首次文档编码仍超过 50 ms。
