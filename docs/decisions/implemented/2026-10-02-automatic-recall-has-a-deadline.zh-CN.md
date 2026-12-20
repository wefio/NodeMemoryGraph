# 自动召回有总等待期限

[English](2026-10-02-automatic-recall-has-a-deadline.md) · [术语](2026-10-02-automatic-recall-has-a-deadline.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Relates to:** [会话记忆钩子](../../design/session-memory-lifecycle-hooks-2026-08-10.md)

## 问题

自动召回位于用户等待的关键路径。连接与搜索、查询嵌入、会话披露和可选控制器操作逐项等待，会累积无界延迟。单次 RPC 超时不能约束整条链路；后续阶段超时时清空所有结果，还会丢掉及时返回的候选。

## 决策

用户选定总等待预算五秒。共享的绝对 `RecallBudget` 覆盖 Pi 的 agent 前上下文钩子（包括可选准备），以及 WorkBuddy 的自动召回流程。各阶段共用同一个取消信号，新 RPC 不重新计时。HTTP 取消涵盖响应体读取，已取消调用不触发重连。

搜索完成后，在可选重排、披露和遥测之前保存候选头检查点。到期返回已获得的上下文，忽略迟到数据。如果搜索本身未返回，其之后返回的候选不再注入。披露账本超过期限时，尽力披露可能重复候选头。

daemon 自动搜索接收钩子剩余预算，最多 4.5 秒，并为传输和渲染留余量。两条本地记忆路径都使用调用方传入的预算。查询嵌入在项目与共享库之间共用这一期限。到期保留词法结果，共享 Agent Surface 为每批自动召回显示一次 `automatic_recall_embedding_deadline`。供应商失败使用单独的诊断代码。显式搜索不受自动召回期限影响。

Pi 将阶段耗时与结果写入消息的 `details.recallTiming`；`/nmg recall timing` 显示最近一次耗时，不记录提示或凭据。规范契约位于[会话记忆钩子](../../design/session-memory-lifecycle-hooks-2026-08-10.md#自动召回等待预算)。

## 考虑过的替代方案

- **每次 RPC 五秒。** 拒绝：串行阶段仍可让总等待很长。
- **任何阶段超时就丢弃全部召回。** 拒绝：可选阶段会拖掉及时返回的搜索结果。
- **关闭语义召回。** 拒绝：及时返回的语义信息仍可用，只放弃超预算等待。
- **只优化猜测的慢阶段。** 不足：尚无自然慢轮次测量证明单一根因，其他阶段仍可卡住。

## 后果

以放弃迟到语义信息换取及时开始用户轮次。取消会停止等待并中止支持取消的 HTTP 操作，不能抢占同步 JavaScript/SQLite 工作，也不保证供应商取消已经发出的嵌入请求。迟到向量不能替换已返回图。回归不新增真实供应商调用或基准支出。

[钩子回归](../../../tests/extensions/nmg/recall-budget.test.ts)以慢搜索和慢披露驱动实际 Pi handler；[共享回归](https://github.com/wefio/NodeMemoryGraph/blob/3cf3bec2147925f49545775f2ff8aa25e00404f0/tests/integration/recall-budget.test.ts)验证词法保留、迟到向量隔离与显式搜索行为。
[供应商请求合同](../../../tests/core/embedding/embedding-provider.test.ts)在传输前验证 HTTP 请求并提供模拟响应。限流、地区权限和供应商可用性由运行环境决定。

## 延后

合成延迟没有证明用户自然慢轮次的根因。阶段耗时供后续诊断。WorkBuddy 的在线身份登记和黑板唤醒轮询独立于召回函数；本文不声称所有 hook 活动总和都有五秒上限。
