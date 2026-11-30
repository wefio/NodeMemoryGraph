# 联想激活与实验性记忆图神经网络传播

[English](associative-activation.md) · [使用的术语](associative-activation.terms.yaml)

**Status:** current
**Authority:** [系统模型](design.zh-CN.md) · [统一记忆计算引擎](unified-architecture/compute-engine.zh-CN.md)

## 执行流水线与契约边界

联想检索在保持 `DEFAULT_ENGINE_SEARCH_GRAPH` 生产默认路径不变的前提下，通过 `memory.associative_activation` 逻辑契约挂载为可组合的 `ComputeGraphSpec` 扩展链路（`src/core/memory/associative-activation.ts`）：

```text
analyze_search_query -> recall_primary_candidates -> recall_temporal_window
  -> extract_associative_subgraph（SQLite 拓扑下推或便携扫描 + vectorsForIds 稠密向量）
  -> propagate_*（world_info_recursive | weighted_spreading | stateful_cmr | associative_model）
  -> pack_associative_disclosure（阈值过滤、inclusionGroup 互斥与 ActiveGraphBudget 约束）
  -> assemble_search_context -> compactSearchContext（[assoc] 标记与 previewComplete）
```

- **后端降级等价性**：`extract_associative_subgraph` 声明 `relational_query`（`project_memories_with_topology`），允许 `SQLITE_BACKEND_ADAPTER` 下推单快照查询并通过 `MemorySnapshotPort.vectorEmbeddings`（`SqliteMemoryVectors.vectorsForIds`）批量读取稠密向量，并在 `PORTABLE_BACKEND_ADAPTER` 上按相同可见性规则回退执行。
- **维度无关的稠密几何特征**：当查询与文档稠密向量可用时，`buildAssociativeSubgraph` 在原生向量维度上计算查询余弦相似度与子图内部局部 z-score 裕量，补建稀疏 `semantic_knn` 导电边（余弦 $\ge 0.68$，Top-2），并将边语义一致性压成维度无关的 14 维节点／12 维边几何特征，确保 GAT 权重可跨嵌入维度（`384d`/`768d`/`1536d`）迁移。
- **统一可披露信息模型**：通过既有的 `MemoryType`、`MemoryNodeKind`、`recall_trigger` 标记以及 `associative_meta` 元数据（`inclusionGroup`、`stickyTurns`、`cooldownTurns`、`delayTurns`、`requireAllTriggers`、`excludeTriggers`、`preventRecursion`、`toolRef`），在同一图中统一表达 `knowledge`、`experience`、`procedure`、`skill`、`tool` 与 `constraint`。
- **归纳式神经评分边界**：`src/core/memory/associative-activation.ts` 仅定义结构化接口 `AssociativeScorerLike`，`src/lab/associative-gnn.ts` 中的 `AssociativeGraphNetwork` 基于公共 `autodiff` 原语实现可微消息传递，不引入核心层对实验层的反向依赖。

## 四类状态分离

| 状态类别 | 所有权与生命周期 | 隔离与变更约束 |
| --- | --- | --- |
| 持久记忆内容 | STG/LTG 中的 `MemoryRecord` 与 `HistoryRecord` | 检索与联想传播期间严格只读 |
| 语义与结构关系 | `NodeRelation` 与 `MemoryRelationRecord`（`explicit`） | 激活传播绝不自动写入或提升因果／事实边权重 |
| 可学习参数与可塑性权重 | 共享归纳参数 `AssociativeGnnState` 与稀疏可塑性覆层 `AssociativePlasticityOverlay`（`epistemicKind: "associative_prior"`） | 与事实关系严格隔离；仅在外部结果验证或截断感知 `get` 点击归因（`updateClickAttributionPlasticity`）时更新 |
| 临时会话激活状态 | `AssociativeSessionState`（有界单位范数哈希＋原生稠密 CMR 上下文向量、衰减迹、`sticky`/`cooldown`/`delay` 台账） | 驻留内存，按会话与追踪上限有界淘汰 |

## 传播算子与竞争规则

- **确定性递归触发（`propagate_world_info_recursive`）**：基于关键词与 `recall_trigger` 进行多深度递归匹配，支持防循环停机、`AND`/`NOT` 门控、`sticky`/`cooldown`/`delay` 时序与 `preventRecursion` 截断。
- **加权合取扩散（`propagate_weighted_spreading`）**：沿 `conductive` 边执行带阻尼与出度扇出稀释（`1 + log(outDegree)`）的多轮扩散，采用饱和累积 $1 - \exp(-\kappa \cdot \text{condSum})$ 汇聚多线索交汇信号，并沿 `supersedes`、`contradicts`、`exception_to` 执行 `regulatory` 抑制。
- **带累积状态的 CMR 漂移（`propagate_stateful_cmr`）**：优先在对齐的原生稠密空间执行单位范数泄漏上下文漂移，并与衰减迹混合后再进行扩散传播。
- **有界披露打包、独立线索出口与点击归因（`pack_associative_disclosure`、`updateClickAttributionPlasticity`）**：执行 `inclusionGroup` 互斥竞争并支持三种披露模式：（1）`ActiveGraphBudget` 预算重排；（2）类 SillyTavern 主检索保护残余预算（`residual_budget`，`associative-tavern-residual-v1`），不重排直接命中并在剩余字符额度内按跳数顺序追加短线索且溢出即止；（3）分类分槽独立出口（`dedicated_outlet`，`associative-outlet-slotted-v1`），在 `MemoryContext.associativeCues` 交替曝光知识／经验槽与技能／流程／工具／约束槽的极简 `[assoc:<class>]` 线索供按需 `nmg get`。点击归因仅对被跳过的**截断**末端边施加衰减，严格保护完整短摘要免受好放弃（Good Abandonment）误惩罚。

## 认识论与安全边界

- 子图抽取先为直接召回的种子保留容量，再从近期记忆窗口填入其余节点。
- 线索出口遵循检索的精确 `nodeName` 筛选。显式搜索页先为主结果和书签分配额度，再按顺序加入剩余额度容纳的线索。页面只有线索时也会渲染该出口。
- 激活 `skill`、`procedure` 或 `tool` 节点仅在 `MemoryContext` 中向 Agent 披露对应文本信息，绝不直接调用工具或执行命令。
- 激活分值不改变任何记忆的 `truthStatus`、`confidence`、`residence`、关系稳定性或访问权限，`searchableMemory` 的作用域与会话隔离约束始终在入图前执行。
- 所有联想图配方均作为显式 `opt-in` 实验变体注册在 `NMG_NAMED_RECIPES`（`src/integration/runtime-config.ts`）。
