# 将联想激活与记忆 GAT 保留为按需启用的计算算子

[English](2026-11-27-associative-memory-gnn-experimental-operators.md) · [术语](2026-11-27-associative-memory-gnn-experimental-operators.terms.yaml)

**Status:** implemented
**Approved:** explicit

## 问题

NodeMemoryGraph 在 `DEFAULT_ENGINE_SEARCH_GRAPH` 中可高效召回直接语义、词法与单跳关系候选，但代理任务在以下场景仍容易失败：

1. 根因知识、历史经验、Skill、工具定义或操作约束与症状查询不存在词面重叠。
2. 正确激活依赖多线索合取汇聚、对过期旁路规则的抑制性门控或槽位互斥（`inclusionGroup`），而非单纯余弦相似度。
3. 若缺少真实稠密向量或跨分布训练，多跳传播在带噪声的对话共词图（`LongMemEval`）上会因分布外漂移掉点；同时若采用朴素点击率反馈，则会把 Agent 直接从摘要读完而未点 `get` 的高质量短答案（“好放弃 / Good Abandonment”）误判为负样本。

若在解决上述问题前新建独立图存储、把 GNN 权重锁死到固定向量维度或直接替换 L0 生产默认检索图，将割裂边界并拖慢常态检索。

## 决策

1. **在统一计算引擎内组合算子**：将局部子图抽取、原生稠密向量几何抽取（`MemorySnapshotPort.vectorEmbeddings` ＋ `semantic_knn`）、确定性世界书门控、加权扩散、有状态 CMR 漂移、结构化模型打分与 `ActiveGraphBudget` 打包归属 `MEMORY_COMPUTE_CONTRACTS["memory.associative_activation"]` 与 `NMG_NAMED_RECIPES`。将稠密余弦、局部 z-score 与边一致性编码为维度无关的 `14` 维节点／`12` 维边特征，使训练后的 GAT 跨嵌入模型维度通用。
2. **将可训练神经网络隔离在 `src/lab/`**：通过 `AssociativeScorerLike` 结构接口将 `AssociativeGraphNetwork`（基于 `src/core/autodiff.ts` 的多层查询条件边感知 GAT）保留在 `src/lab/associative-gnn.ts`，满足 `tests/core/compute-architecture-guardrails.test.ts` 零反向依赖护栏。
3. **四层状态分离、主检索保护独立出口与截断感知点击归因**：严格隔离持久内容、语义关系、`associative_prior` 可塑性覆层与临时 `AssociativeSessionState`。通过解耦内部图计算、激活阈值与短线索披露（支持 SillyTavern 式主检索保护残余预算 `associative-tavern-residual-v1` 与分类分槽 `[assoc:<class>]` 独立出口 `associative-outlet-slotted-v1`），保证主检索结果零挤出并交由 `nmg get` 按需读取全文；保护 `previewComplete` 短摘要免受好放弃误惩罚。
4. **保持 `DEFAULT_ENGINE_SEARCH_GRAPH` 作为 L0 默认路径**：联合稠密训练（`M4f`）修复分布外覆盖率回退，且分槽出口（`C1-160c`、`C2-320c`）在主检索零损失前提下把 `LongMemEval` 多证据覆盖率由 `0.7267` 进一步抬升至 `0.7458`／`0.7771`，但需权衡 `+129c~+309c` 额外上下文及下游误点 `get` 开销（总 token `527 -> 668/889`），因此保留为按需配方。

## 考虑过的替代方案

1. **将 `associative-gnn-gat-v1` 直接设为 `DEFAULT_ENGINE_SEARCH_GRAPH`**：已否决。即便联合稠密训练追平精度，在日常普通对话查询上仍需付出额外近 12 ms 传播成本，不应默认替代快速混合检索。
2. **将 `384d`/`1536d` 原始向量直接送入 GAT 第一层线性权重**：已否决。每次更换嵌入模型维度都会让既有模型检查点失效；采用原生空间计算标量几何的方案保持完全跨维度可迁移。
3. **采用无门控 Hebbian 或朴素点击率负反馈**：已否决。实验表明无门控 Hebbian 会强化干扰枢纽，而朴素 CTR 会将 `100%` 的完整短摘要好放弃样本误打成负权（保留率 `0.0000` vs 截断保护机制的 `1.0000`）。

## 后果

- 有界证据扩展实验冻结完整默认检索页，在共同的额度下比较普通一跳发现、固定子图传播与读取原始证据后的扩展。
- [自适应策略实验](../../experiments/retrieval/adaptive-associative-policy-2026-11-27.zh-CN.md)在评估工具内训练动作选择。学习策略与固定基线共用经适用性过滤并冻结的主结果，并使用确定性传播算子。
- [延迟读取收益实验](../../experiments/retrieval/associative-propagation-credit-2026-11-27.zh-CN.md)用连续候选目标训练 Lab GAT。打分器也可在活跃子图中沿调用方提供的查询内临时检索关联传播。
- [LoCoMo 邻接实验](../../experiments/retrieval/learned-adjacency-locomo-2026-11-27.zh-CN.md)在留出对话上分别测量已知邻接的恢复和规则漏掉的证据发现。
- [PersonaMem v2 邻接实验](../../experiments/retrieval/learned-adjacency-personamem-2026-11-27.zh-CN.md)把同样的比较用于对齐的偏好片段，并覆盖冻结主结果里完全没有证据的情形。
- [活跃状态选择实验](../../experiments/retrieval/task-state-selection-2026-11-27.zh-CN.md)在离线工具中比较规则组合及问句、锚点、冻结状态和读后更新四种打分条件。
- 五库实验可用独立注册表扩大排名窗口，并在显式搜索页应用预算前计算排名，使 @50 和 @100 能覆盖候选列表的对应位置。

- 子图优先纳入直接命中，使较早的直接命中在近期窗口满载时仍可参与传播。显式搜索页在主结果和书签之后才分配线索额度，线索与主结果遵循相同的节点名称筛选。

- 调用方可通过 `NMG_NAMED_RECIPES` 按需配合任意已索引稠密向量模型启用递归门控、有状态 CMR 或零样本归纳 GAT，无需修改表结构或影响 L0 默认路径。
- 紧凑搜索页面向 Agent 明确提示 `[assoc]` 联想来源而不增加讨好偏置或额外打标工具轮次。

## 延后事项

- **实时多步 Agent 混合信用分配**：将截断感知 `get` 点击信号与客观下游成败信号联合建模，防止频繁被点开的流程卡片反向压低只看不点的完整根因短句。
- **大规模跨分布联合校准**：在万级以上异构混合记忆库上验证多域联合稠密 GAT 的耗时与边界。
- **高密度枢纽自适应采样**：当个人记忆库出现数万条共现边时的分度分层有界邻居采样策略。
- **可塑性到正式关系的治理晋升**：定义长期稳定的 `associative_prior` 权重在矛盾校验后晋升为待审 `NodeRelation` 提案的规则边界。
