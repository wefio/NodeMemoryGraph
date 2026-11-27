# 联想激活与实验性记忆图神经网络传播

[English](associative-activation.md) · [使用的术语](associative-activation.terms.yaml)

**Status:** current
**Authority:** [系统模型](design.zh-CN.md) · [统一记忆计算引擎](unified-architecture/compute-engine.zh-CN.md)

## 执行流水线与契约边界

联想检索在保持 `DEFAULT_ENGINE_SEARCH_GRAPH` 生产默认路径不变的前提下，通过 `memory.associative_activation` 逻辑契约挂载为可组合的 `ComputeGraphSpec` 扩展链路（`src/core/memory/associative-activation.ts`）：

```text
analyze_search_query -> recall_primary_candidates -> recall_temporal_window
  -> extract_associative_subgraph（SQLite 拓扑下推或便携扫描）
  -> propagate_*（world_info_recursive | weighted_spreading | stateful_cmr | associative_model）
  -> pack_associative_disclosure（阈值过滤、inclusionGroup 互斥与 ActiveGraphBudget 约束）
  -> assemble_search_context
```

- **后端降级等价性**：`extract_associative_subgraph` 声明 `relational_query`（`project_memories_with_topology`），允许 `SQLITE_BACKEND_ADAPTER` 下推为单快照查询，并在 `PORTABLE_BACKEND_ADAPTER` 上按相同可见性规则回退执行。
- **统一可披露信息模型**：通过既有的 `MemoryType`、`MemoryNodeKind`、`recall_trigger` 标记以及 `associative_meta` 元数据（`inclusionGroup`、`stickyTurns`、`cooldownTurns`、`delayTurns`、`requireAllTriggers`、`excludeTriggers`、`preventRecursion`、`toolRef`），在同一图中统一表达 `knowledge`、`experience`、`procedure`、`skill`、`tool` 与 `constraint`。
- **归纳式神经评分边界**：`src/core/memory/associative-activation.ts` 仅定义结构化接口 `AssociativeScorerLike`，`src/lab/associative-gnn.ts` 中的 `AssociativeGraphNetwork` 基于公共 `autodiff` 原语实现可微消息传递，不引入核心层对实验层的反向依赖。

## 四类状态分离

| 状态类别 | 所有权与生命周期 | 隔离与变更约束 |
| --- | --- | --- |
| 持久记忆内容 | STG/LTG 中的 `MemoryRecord` 与 `HistoryRecord` | 检索与联想传播期间严格只读 |
| 语义与结构关系 | `NodeRelation` 与 `MemoryRelationRecord`（`explicit`） | 激活传播绝不自动写入或提升因果／事实边权重 |
| 可学习参数与可塑性权重 | 共享归纳参数 `AssociativeGnnState` 与稀疏可塑性覆层 `AssociativePlasticityOverlay`（`epistemicKind: "associative_prior"`） | 与事实关系严格分表／分对象存放，仅在外部结果验证或显式训练时更新 |
| 临时会话激活状态 | `AssociativeSessionState`（单位范数 CMR 上下文向量、衰减节点迹、`sticky`/`cooldown`/`delay` 轮次台账） | 驻留内存，按会话与追踪上限有界淘汰 |

## 传播算子与竞争规则

- **确定性递归触发（`propagate_world_info_recursive`）**：基于关键词与 `recall_trigger` 进行多深度递归匹配，支持防循环停机、`AND`/`NOT` 门控、`sticky`/`cooldown`/`delay` 时序与 `preventRecursion` 截断。
- **加权合取扩散（`propagate_weighted_spreading`）**：沿 `conductive` 边执行带阻尼与出度扇出稀释（`1 + log(outDegree)`）的多轮扩散，采用饱和累积 $1 - \exp(-\kappa \cdot \text{condSum})$ 汇聚多线索交汇信号，并沿 `supersedes`、`contradicts`、`exception_to` 执行 `regulatory` 抑制。
- **带累积状态的 CMR 漂移（`propagate_stateful_cmr`）**：将当前查询向量与会话单位范数上下文漂移向量及衰减迹混合后再进行扩散传播。
- **有界披露打包（`pack_associative_disclosure`）**：执行 `inclusionGroup` 组内赢家通吃互斥竞争与 `ActiveGraphBudget` 预算截断，并在召回项上保留 `EdgePathStep[]` 溯源路径。

## 认识论与安全边界

- 激活 `skill`、`procedure` 或 `tool` 节点仅在 `MemoryContext` 中向 Agent 披露对应文本信息，绝不直接调用工具或执行命令。
- 激活分值不改变任何记忆的 `truthStatus`、`confidence`、`residence`、关系稳定性或访问权限，`searchableMemory` 的作用域与会话隔离约束始终在入图前执行。
- 所有联想图配方均作为显式 `opt-in` 实验变体注册在 `NMG_NAMED_RECIPES`（`src/integration/runtime-config.ts`）。
