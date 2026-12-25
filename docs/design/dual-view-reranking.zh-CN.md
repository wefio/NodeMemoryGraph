# 双视图残差重排（Dual-View Residual Reranking）

[English](dual-view-reranking.md) | [简体中文](dual-view-reranking.zh-CN.md) · [术语](dual-view-reranking.terms.yaml)

**Status:** current
**Related:** [收敛检索默认方案](../decisions/implemented/2026-12-09-converged-retrieval-architecture.zh-CN.md)

## 概述

`converged-bidir-cross-v3` 是 `memory.candidate_rerank` 的默认配方。它在平滑双向超图读出（`scoreSmoothHypergraphPrefix`）上接入了一个紧凑的有界残差 MLP（`converged-mlp-bounded-21x24-rocchio-white5-v3`，实现于 `src/engine/operators/dual-view-rerank.ts`）。

残差网络包含 21 维输入（19 维裁剪后基础特征 + 2 个单模型零重灌向量视图）、24 个 `tanh` 隐层单元和 1 维有界输出（共 553 个参数）：

\[
r(i) = 0.85 \cdot \tanh\!\left(W_2 \cdot \tanh(W_1 \cdot \tilde{x}_i + b_1) + b_2\right)
\]

每个输入特征在进入隐层前先按训练统计量标准化，并截断至 \([-4, 4]\)：

\[
\tilde{x}_{i,j} = \operatorname{clip}\!\left(\frac{\operatorname{finite}(x_{i,j}) - \mu_j}{\sigma_j},\,-4,\,4\right)
\]

两个新增向量视图均直接从当前单一嵌入模型在内存中的已有向量推导，无需第二个嵌入模型、无需重灌语料、也不增加持久化索引。

## 向量视图 1：语料级 PCA 白化（`zWhite5`）

单一模型的稠密向量通常存在各向异性：同一用户记忆库中的文本会共享显着的均值方向与前几个主成分（口癖、对话风格或领域背景）。`zWhite5` 采用 **All-but-the-Top** 白化（\(r = 5\) 个主成分），并通过**零拷贝抽样 2 遍随机块子空间迭代**求解（过采样 \(p = 5\)，块宽 \(k = \min(10, d, M - 1)\)，确定性等距抽样 \(M = \min(N, 4096)\)，再对 \(k \times k\) 投影协方差做 Jacobi 特征分解）：

1. **语料均值 \(\mu\)**：对抽样到的存活单位向量求均值，全程不分配 \(N \times d\) 中心化矩阵。
2. **前 5 主成分 \(\{u_1, \dots, u_5\}\)**：固定正弦初值草图 \(Q^{(0)}\)，执行 2 遍流式协方差乘法 \((X - \mathbf{1}\mu^\top)^\top (X - \mathbf{1}\mu^\top) Q\) 与 Gram-Schmidt 正交化，再从 \(k \times k\) 投影协方差矩阵的特征向量回升得到前 5 个主方向。
3. **精确代数化简恒等式**：由于正交投影 \(P = I - U U^\top\) 对称且幂等（\(P^\top = P, P^2 = P\)），白化查询 \(q_w = \operatorname{normalize}(P(q - \mu))\) 满足 \(P q_w = q_w\)，因此：
   \[
   q_w^\top \operatorname{whiten}(v_i) = \frac{q_w^\top v_i - q_w^\top \mu}{\|P(v_i - \mu)\|_2}
   \]
   与查询无关的分母倒数 \(1 / \|P(v_i - \mu)\|_2\) 按槽位存为单个 `f32`（50k 行约 200 KB）。
4. **DataFusion 白化共享扫描**。Rust 投影层在 `SegmentSnapshot` 上缓存 `(mu, pcs, inv_norms)`。一次 `vecDotBatch([q, q_w], 2)` 计算两个查询内积，计划通过 `withWhiteInvNorm` 挂载 `white_inv_norm`。重排器直接使用 `precomputedWhiteScores`，白化步骤无需取回候选向量。

   默认 v3 图在具备本地 SoA 或 DataFusion 白化分数时，通过 [readFeedbackVectors](../../src/engine/search-compute-graph.ts) 跳过全量向量映射。Rust 逐批消费 DataFusion 返回的 Arrow 数据，按原生槽位写入原始分数和可选白化分数，缺失槽位保留 NaN。完整候选投影按版本复用行号到槽位的映射，过滤后的读取单独对齐。调度器按每列每个物理槽位 8 字节、每个候选的映射 4 字节预留工作空间，读任务结束后归还。这部分预算限制并发扫描宽度，不含 DataFusion 临时批次及其他 JS 分配。全局校准使用各通道正分的均值和总体标准差。各段可先归并计数、均值和离均差平方和，再统一打分。常量通道的缩放因子取 1。向量无正分时，仅对正 BM25 分数取 log1p。只有 Rocchio 探查列表限制长度，全部合格候选均可参与最终排名。反馈阶段固定扫描版本并重新检查实时可见性。[Rocchio](../../src/engine/operators/dual-view-rerank.ts) 每批取 5 行，最多探查 20 行以选出 5 个有效锚点，并在桥接扫描前构造探查查询。写入时每个槽位保存两个 FP64 逆范数，分别保留 Rocchio 和桥接原有的累加顺序。原生快照惰性缓存物理槽位地址表（`feedback_locations`，计入 256 MiB 常驻缓存预算），每次调用仍实时检查删除位图与 `forget_fence`。原生反馈归约（`feedbackMean`、`feedbackMax`、`scoreQueryForSlots`）使用 `std::thread::scope` 按互不重叠的输出区间并行（并发上限 `min(partitions, cores, 8)`）。首轮 `feedbackMax` 将可选的 Rocchio 探查查询融合进同一次向量扫描，在输出缓冲中连续写入桥接最大值与 Rocchio 分数，消除独立的 `scoreQueryForSlots` 扫描。当 `k` 个不同会话提供下界见证时，`prepareOrdinaryPrefix` 在进入边际选择循环前用严格上界预筛普通竞争候选，同时保留全部行供补充规则使用。查询内的边缓冲区复用。原生插件需与 TypeScript 客户端同步构建。明确依赖向量映射的算子仍会请求映射。

   延迟物化路径保留合格记录的证据顺序。全局校准后，每批直接完成打分并生成重排输入。与机器相关的执行阈值（`optimization.nativeTopologyMinRows`、`optimization.physicalOrderMinRows`）统一收在调度器配置层（[capability-config.ts](../../src/scheduler/config/capability-config.ts) / [parameter-config.ts](../../src/scheduler/config/parameter-config.ts)，均标记 `affectsResult: false`）：`nativeTopologyMinRows` 默认按宿主 CPU 核数自适应（`<= 2` 核：`4,096`，`<= 6` 核：`2,048`，`>= 7` 核：`1,024`，可通过 `NMG_NATIVE_TOPOLOGY_MIN_ROWS` 覆盖）；`physicalOrderMinRows` 默认 `2,048`（可通过 `NMG_PHYSICAL_ORDER_MIN_ROWS` 覆盖），让小规模候选池仍保持预排序以维持原有平局行为。异步 DataFusion 延迟路径上的 `MemoryHybridPage.columns` 列式直通与惰性 `page.candidates` getter 无条件生效，不再绑定行数阈值；当候选 ID 顺序对齐时，`resolveSlots` 直接复用已校验的槽位数组。窄/宽高斯偏移合并为单遍融合循环（权重低于 `1e-17` 截断）并复用有界临时缓冲；词法扫描仅在含 CJK 词项时构建行号映射，原生拓扑跳过 `RankScratch` 时复用有界命中缓冲，且 `mlp_v3` 跳过未被消费的 `litSatTurnProp`、`qGap20` 与 `qHeadStd`。选定结果后才组装返回对象和图证据。对于超过全量投影上限的命名空间（`100k < N <= 500k` 且正文 `<= 64 MiB`），SQLite 构建 TAO 风格常驻轻量投影（`buildLiteCandidateProjection`，由 `ResidentMemoryBudget` 统一管理回收），仅保留排序标量壳、原始过滤列、轮次元数据、归一化语句和 FTS rowid 映射；非延迟调用方仍回退全量 SQLite 读取，超出轻量上限时按查询流式调用 `readLiteHybridCandidates`。最终选定 ID 通过 `hydrateMemoriesByIds` 批量水化完整 `MemoryRecord`。词法与邻域特征仍从快照读取正文和元数据。未过滤的 SQLite 投影按行号累加 BM25。混合检索 FTS5 BM25 过滤纯语法停用词（保留时间/否定线索），并对相邻实词对叠加 `0.25` 权重的 `NEAR(..., 3)` 邻近度加分。

   共享缓存的 256 MiB 软预算计入 DataFusion 保留的向量批次、白化数组和反馈系数，不含查询临时空间和分配器开销。仅有一个缓存持有者超预算时，空闲一秒后回收。有其他持有者竞争或显式要求回收时，立即清理未被读者占用的缓存。托管查询在完成或失败时释放计划快照。SQLite 每批组装 1,024 条候选记录，在读事务结束后解除冷加载向量的文件映射。关闭后端时立即释放其原生缓存，失去引用的 JavaScript 对象由 V8 择时回收。
5. **变更阈值惰性刷新**：Rust 投影与 TS `SegmentedVectorSoa` 回退路径仅在首次加载、`compact` 或累计变更达到 \(\max(64, \lfloor 0.05 \cdot N_{\text{basis}} \rfloor)\) 时重算 PCA（\(N_{\text{basis}} < 64\) 的小库在任意变更时刷新）；低于阈值的增量写入仅以 \(O(m \cdot r \cdot d)\) 补充新行的逆范数。
6. **标准化**：在具有有效向量的候选集合内做 z-score 标准化；缺失向量、\(d \le 5\) 或 \(N \le 6\)（中心化后秩 \(\le 5\)，消除前 5 主成分会坍缩为 \(0/0\)）时统一记为 `0`。

## 向量视图 2：Rocchio 伪相关反馈查询扩展（`zRocchio`）

`zRocchio` 取具有有效单位向量的 Top-5 `f0` 候选（按 `combinedScore` 降序，平局按候选下标升序）构造查询局部的伪相关反馈视图：

1. **Softmax 锚点权重**：
   \[
   w_k = \frac{\exp(s_k - s_{\max})}{\sum_{j=1}^{K} \exp(s_j - s_{\max})}, \qquad K \le 5
   \]
2. **反馈质心与扩展查询**（\(\beta = 0.35\)）：
   \[
   \mu_{\mathrm{prf}} = \sum_{k=1}^{K} w_k v_k, \qquad q_{\mathrm{prf}} = \operatorname{normalize}(q + 0.35 \cdot \mu_{\mathrm{prf}})
   \]
3. **打分与标准化**：对每个有效候选计算 \(q_{\mathrm{prf}}^\top v_i\)，并在有效候选集合内做 z-score 标准化。

该视图不依赖会话结构，可直接迁移到非对话文档检索场景。

## 21 维特征定义

从 `CONVERGED_FEATURE_NAMES` 中保留的 19 个基础特征下标为 `[3, 4, 5, 6, 7, 8, 11, 14, 16, 17, 18, 19, 20, 21, 23, 24, 25, 27, 28]`：

| 槽位 | 特征 | 作用 |
| ---: | --- | --- |
| 0–4 | `zBm25`, `zVector`, `zF0`, `rrf2`, `isHybrid` | 词法、稠密、融合、倒数排名与双路重叠信号 |
| 5–7 | `offset0`, `offset3`, `offset6` | 稀疏对话偏移信号 |
| 8–9 | `topoBTidf`, `topoBRank` | Topology B 结构信号 |
| 10–13 | `litIdf`, `litSatTfIdf`, `litFrac`, `litTurnProp` | 字面词覆盖率与轮次传播 |
| 14–16 | `yearMatch`, `dateCueMatch`, `numCueMatch` | 时间与数值线索匹配 |
| 17–18 | `recencyNorm`, `logLen` | 时效性与候选长度 |
| 19 | `zWhite5` | All-but-the-Top 语料级 PCA 白化余弦（z-score） |
| 20 | `zRocchio` | Top-5 `f0` Softmax Rocchio 扩展余弦（z-score） |

冗余噪点偏移列（`offset1`、`offset2`、`offset4`、`offset5`、`offset7`）、未归一化原始分数（`bm25`、`vectorScore`、`combinedScore`）以及 `linkDense` / 查询边际统计列均已剔除。

## 接入与降级策略

- `SmoothHypergraphOptions.residualModel` 支持 `"mlp_v1"` 与 `"mlp_v3"`。
- `CONVERGED_BIDIR_CROSS_V3_GRAPH` 配置 `residualModel: "mlp_v3"`、`offset4From3: false`、`speakerPrior: true`、`sessionScatter: true`、`selection: { sessionDecay: 0.04, unmetTailSlots: 1, neighborTailSlots: 1 }`。
- `runMatrixReadout`（`src/engine/operators/converged-rerank.ts`）在 `"mlp_v3"` 模式下将 `createMlpV3Residual(matrix, context)` 注入为 `smoothResidual`。平滑前缀读出将残差截断在 \([-0.85, +0.85]\) 并拒绝非有限值，保持精确有界 Top-K 剪枝。
- **纯词法查询**：当 `context.queryVector` 缺失或为空（或有效向量不足 2 条无法白化）时，`zWhite5` 与 `zRocchio` 统一安全降级为全 `0`，无额外开销。
- **回滚**：将 `memory.candidate_rerank` 绑定到 `converged-bidir-cross-v2`（保留 32×48 的 `mlp_v1` 与 `offset4From3: true`）或 `converged-bidir-cross-v1`。

## 验证摘要

权重使用多编码器 listwise 交叉熵（`AdamW`、`lr = 0.015`、`weight_decay = 0.03`、`temp = 0.5`、余弦退火、5 折最佳 epoch 中位数 `20`），在严格 5 折交叉验证（LoCoMo / LongMemEval / BEAM / PersonaMem 按用户分组，HaluMem 按问题分层，同题双编码器同折）上训练，共 **5,164 个查询实例 / 2,676,242 行**（`BAAI/bge-small-en-v1.5` 与 `Qwen/Qwen3-Embedding-0.6B`）：

| 模型 | 参数量 | Avg R@20 (5 折 OOF) | Avg MRR(Q) | Avg nDCG@20 | BGE R@20 | Qwen3 R@20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `no_mlp` | 0 | 69.13% | 0.5787 | 0.5641 | 67.20% | 71.06% |
| `baseline_old_mlp` (`v2`) | 1,600 | 70.70% | 0.5840 | 0.5770 | 69.87% | 71.54% |
| `mlp24_v3` (`plus_rocchio`) | 553 | **71.45%** | **0.5982** | **0.5899** | **70.44%** | **72.46%** |

BEIR 零样本 OOD 验证（`nfcorpus`、`scifact`、`bright-pony`）：

| 模型 | Avg nDCG@10 | Avg R@20 | BGE nDCG@10 | Qwen3 nDCG@10 |
| --- | ---: | ---: | ---: | ---: |
| `no_mlp` | 0.3839 | 39.86% | 0.3903 | **0.3774** |
| `baseline_old_mlp` (`v2`) | 0.3831 | 39.79% | 0.3899 | 0.3763 |
| `mlp24_v3` (`plus_rocchio`) | **0.3852** | **40.25%** | **0.3945** | 0.3758 |
