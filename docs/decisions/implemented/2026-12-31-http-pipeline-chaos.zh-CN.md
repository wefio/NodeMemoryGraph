# 通过本地嵌入服务测量 HTTP 回填

[English](2026-12-31-http-pipeline-chaos.md) · [术语](2026-12-31-http-pipeline-chaos.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

准入模拟单独检验调度策略。搜索成功也可能只用了词法检索，同一条落盘向量可能对应两次回填完成。只看状态码或队列计数无法区分这些情况。

## Decision

[压测脚本](../../../evals/concurrency/http-pipeline-chaos.ts)启动 CLI HTTP 监听器，使用独立租户密钥和隔离数据库，只模拟嵌入服务。将上游批次与检索模式、HTTP 遥测和独立读取的落盘记录交叉核对。服务确认删除后才发起用于判定删除可见性的读取。

## Alternatives considered

虚拟时钟可以跑更多轮次，却会遗漏真实 I/O 中的竞争。在线 API 消耗配额，也难以复现指定故障序列。本地回环保留进程和存储边界，且能控制故障。

## Consequences

[小规模测试](../../../tests/chaos/chaos-http-pipeline.test.ts)随混沌任务检查脚本。完整负载和已知失败用例按需运行。[实测结果](../../experiments/runtime/http-pipeline-chaos-2026-12-31.zh-CN.md)受本机调度和合成向量影响，无法据此承诺时延或语义准确率。
