# 收敛后的检索默认方案

[English](2026-12-09-converged-retrieval-architecture.md) | [简体中文](2026-12-09-converged-retrieval-architecture.zh-CN.md) · [术语](2026-12-09-converged-retrieval-architecture.terms.yaml)

**Status:** implemented
**Approved:** explicit

## 问题

前序检索实验表明，对快照中的完整候选池进行评估，能够利用词法、向量、结构和时间信号；但手工构造的单一目标函数都未能稳定成为可部署默认项。可部署评分器必须避免依赖某一种嵌入模型的原始分数尺度，也不能让无界残差压过明确的基线证据。

## 决策

- `memory.candidate_rerank` 默认使用 `converged-retrieval-v1`。
- `memory.search` 默认使用统一快照评估并延迟节点水合；被选候选沿用现有路径水合，保留来源与版本优先级。
- 4K 和 16K 字符预算的长度感知具名方案使用指数 0.75。单子句 HTTP 默认按相关性准入，只有显式设置 `searchLengthExponent` 才改用长度感知准入。
- `smooth-packed-lexical-v1` 与 `legacy-engine-search-v1` 保留作回滚方案。其他算子方案仍可复现研究实验，但不是生产默认项。
- 不新增嵌入模型、运行时训练、LLM 重排、索引或写入路径。数据集 category 与 gold 标签不进入实时评分。

## 考虑过的替代方案

1. 继续默认使用 packed lexical 图。它是可靠的回滚基线，但本次全引擎英文评测中延迟明显更高。
2. 单独使用 Topology B。其成本更低，在中文重复检查上的迁移略好，但本次英文召回较低。
3. 使用无界 MLP 残差。它在离线训练候选池上得到更高 R@20，但在嵌入器尺度和候选池分布变化时，会错误移动明确的精确/混合命中与来源邻居样例。
4. 直接使用全量训练评分器且不设留出协议。因无法可信估计可部署召回而拒绝。

## HTTP 预算与 QKV 执行

Converged 图将匹配、轮次寻址、特征核和有界评分拆为独立节点。只在 Converged
读出中要求 32 列。自适应融合复用匹配列数组，两套读出都可以将带分排序交给图
滤波节点，再由轮次寻址决定传播边界。

单子句 HTTP 默认按相关性准入。设置正数 `searchLengthExponent` 后，全量快照路径
先用正文长度选入候选，再装配证据。设置 `searchBudgetAdmission: "rendered"` 可
切回装配后按实测行长选择的对照路径。两种模式都由合成器执行同一实际字符与条数上限。

## 后果

- 评分器固化为 TypeScript 模型参数；实时搜索不进行训练，也不调用外部模型。
- 有界残差限制分数扰动，Topology B 锚点保留已验证的结构信号。
- 32 特征提取仍有实际计算与复杂度成本；实现拆分为小型辅助函数，候选路径除逐查询词项扫描外保持 O(N)。
- 默认方案仍取决于链接报告中的真实引擎质量与延迟对照。最终事后组合公式尚未重新做对应的 OOF 训练；报告会将其与模型家族的交叉验证结果分开。
- packed lexical 与 legacy 执行方案保留作为回滚路径。
