# 将联想激活与记忆 GAT 保留为按需启用的计算算子

[English](2026-11-27-associative-memory-gnn-experimental-operators.md) · [术语](2026-11-27-associative-memory-gnn-experimental-operators.terms.yaml)

**Status:** implemented
**Approved:** explicit

## 问题

NodeMemoryGraph 在 `DEFAULT_ENGINE_SEARCH_GRAPH` 中可高效召回直接语义、词法与单跳关系候选，但代理任务在以下场景仍容易失败：

1. 根因知识、历史经验、Skill、工具定义或操作约束与症状查询不存在词面重叠。
2. 正确激活依赖多线索合取汇聚、对过期旁路规则的抑制性门控或槽位互斥（`inclusionGroup`），而非单纯余弦相似度。
3. 未经验证的多跳消息传递仍可能在枢纽节点上过度扩散，或在松散对话转录上因分布外边噪声而退化。

若在完成拓扑敏感性验证前新建独立图存储、神经网络引擎或直接替换 L0 生产默认检索图，将割裂模块边界并回退开放域召回表现。

## 决策

1. **在统一计算引擎内组合算子**：将局部子图抽取、确定性世界书门控（`sticky`、`cooldown`、`delay`、`AND`/`NOT` 触发条件）、加权导电／抑制传播、有状态 CMR 工作上下文漂移、结构化模型打分与 `ActiveGraphBudget` 打包抽象为公共算子，归属 `MEMORY_COMPUTE_CONTRACTS["memory.associative_activation"]` 与 `ENGINE_SEARCH_REGISTRY`，接入 `project_memories_with_topology` 下推并在 `NMG_NAMED_RECIPES` 中注册四个按需配方（`associative-world-info-v1`、`associative-spreading-v1`、`associative-cmr-stateful-v1`、`associative-gnn-gat-v1`）。
2. **将可训练神经网络隔离在 `src/lab/`**：通过 `AssociativeScorerLike` 结构接口将 `AssociativeGraphNetwork`（基于 `src/core/autodiff.ts` 兼容 `COMPILED_OPS` 的 `Tensor` 关联矩阵构建的多层查询条件边感知 GAT）保留在 `src/lab/associative-gnn.ts`，满足 `tests/core/compute-architecture-guardrails.test.ts` 的零反向依赖护栏。
3. **严格执行四层认知状态分离**：将持久记忆内容、语义 `NodeRelation`／`MemoryRelationRecord` 边、外部结果验证的 `associative_prior` 可塑性覆盖层（`AssociativePlasticityOverlay`）与临时会话工作记忆（`AssociativeSessionState`）严格隔离；激活仅影响检索披露排序，不触发工具调用、不改写事实置信度、不突破作用域或会话可见性边界。
4. **保持 `DEFAULT_ENGINE_SEARCH_GRAPH` 作为 L0 默认路径**：结构化域知识图谱受益于可学习 GAT 传播，但在噪声共词对话语料（`LongMemEval`）上混合默认检索仍占优；未验证前只作为可选项配方暴露。

## 考虑过的替代方案

1. **将 `associative-gnn-gat-v1` 直接设为 `DEFAULT_ENGINE_SEARCH_GRAPH`**：已否决。在带启发式共词边的 `LongMemEval` 对话子集上，未经校准的扩散导致多证据覆盖率与召回率低于混合默认检索。
2. **引入独立 Python/PyTorch 边车服务或专用图存储表**：已否决。会破坏零额外模型调用、Windows 原生零容器执行与统一 `PLAN_CACHE`／`ComputeMemoCache` 前缀复用。
3. **采用无门控 Hebbian 共激活更新**：已否决。实验表明无门控共激活会把误导性干扰节点权重同步放大，需改为外部反事实结果监督的 Rescorla-Wagner 可塑性门控（`updateOutcomeVerifiedPlasticity`）。

## 后果

- 调用方可通过 `NMG_NAMED_RECIPES` 按需启用确定性世界书门控、有状态 CMR 或零样本归纳式 GAT 打分，无需修改底层表结构或影响 L0 默认路径。
- 现有 `HA` 与 `MGR` 原型保留为实验对照基线，可复用的有状态门控、抑制门控与有界披露能力由公共联想算子接管。

## 延后事项

- **真实多步 Agent 信用分配**：将多轮真实工具执行链的终局成败准确归因于中间联想跳步，替代合成反事实代理评估。
- **稠密向量特征漂移**：当外部嵌入模型升级或切换哈希与稠密向量通道时，考察归纳式 GAT 投影权重的迁移稳定性。
- **高密度枢纽自适应采样**：当个人记忆库出现数万条共现边时的分度分层有界邻居采样策略。
- **可塑性到正式关系的治理晋升**：定义长期稳定的 `associative_prior` 权重在矛盾校验后晋升为待审 `NodeRelation` 提案的规则边界。
