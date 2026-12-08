# 分离检索评价与物理候选范围

[English](2026-12-08-unified-retrieval-execution.md)

**Status:** implemented
**Approved:** explicit

## 问题

SQLite 的混合响应读取固定依赖各通道的短名单，其他注册评价器无法覆盖该范围之外的记忆。

## 决策

混合检索绑定已注册的响应读取节点和共享评价节点。读取有两种物理范围。
`shortlist` 沿用索引短名单读法。`snapshot` 读取 SQLite 授权快照内
满足查询条件的全部可索引记忆，在排序前计算两个检索通道的响应。
两种范围共用生产评价器、时间和图装配以及结果数量限制。
全候选评价依赖后端提供完整快照能力。后端缺少该能力或请求显式提供证据短名单时，
沿用原有召回路径。最终返回数量仍由请求决定。

生产绑定采用 `unified-search-shortlist-v1`。英文 2,639 题和中文 628 题
均与 `legacy-engine-search-v1` 返回完全一致的有序记忆 ID。
全候选位置曲线路径的英文微 R@20 增加 0.12 个百分点，P95 增加 33.50 ms。
中文微 R@20 降低 0.51 个百分点，P95 增加 502.31 ms。
快照和旧实现回退均保留为显式配方。

在 `nmg.config.json` 中将 `memory.search` 绑定到对应配方，并按运行时策略
通过 `allowedAlgorithmicVariants` 授权。`smooth-static-mean-curve-v1`
作为独立的 `memory.candidate_rerank` 配方，可在选择前先使用位置曲线均值投影，再做固定排序。

回退配置示例。

```json
{
  "allowedAlgorithmicVariants": ["legacy-engine-search-v1"],
  "bindings": {
    "memory.search": { "recipeId": "legacy-engine-search-v1" }
  }
}
```

## 归属与边界

- `ENGINE_SEARCH_REGISTRY` 负责检索图，快照接口提供资格过滤和通道响应，
  SQLite 负责向量与词法精确读取，重排器负责评价及位置相关选择。
- 本次迁移复用现有写入、存储结构、协议与授权。引擎测试用相同查询验证两种物理范围。现有深尾补充适用于超过 80 的返回预算，保护第 1 至 80 位。
- 算子清单和实际测量见[生产评测](../../experiments/retrieval/unified-retrieval-frontier-2026-12-08.zh-CN.md)。

## 考虑过的替代方案

保留旧候选入口会继续绑定固定的索引筛选策略，立即默认快照则会增加实测尾延迟。共享评价器配合两种读取范围可以保留两种执行能力。

## 后果

SQLite 可用统一图直接评价合资格快照。生产默认依靠短名单读取和评价的一致性保持兼容。
