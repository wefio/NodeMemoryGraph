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

### 可选物理执行与替代读出

- `memory.candidate_rerank` 的 `converged-bounded-v1` 保留全池匹配、寻址与统计。算出结构项后，逐行锚点为 Z(F0) + 0.15 clip(T, −4, 4)，半径为 0.85 乘以残差倍率的绝对值。按下界升序计算到剩余行都无法降低全局最小值，再按上界降序求值。有 K 个精确见证后，只有平移后的上界严格小于见证门槛才可停止。小池、稠密请求与异常倍率回退全量。独立的 `converged-floor-v1` 允许平移量改变，舍入平局也可能变化。
- `memory.search` 的 `unified-cached-exact-v1` 只复用同一后端、同一只读连接、同一 SQLite data_version 和记忆版本的快照。SQL 过滤与参数必须相同，向量另核对模型、维数和有序 ID。每次重新创建可变对象并精确计算所有向量。每个后端只留一组记录和一组向量。最多 10 万条记录、正文和扩展合计 64 Mi 个 UTF-16 单元、15 万个向量及 256 MiB 向量载荷。对象、关系和多命名空间另占内存。写入或读连接轮换会降低命中率。
- `structure-router-v1` 依据连续轮次或显式关系选择有界 Converged，否则选择 Topology B。该策略、词项最大交互、扩散、熵权、RRF 残差与 MMR 都可改变排名。恢复 `unified-search-converged-v1` 和 `converged-retrieval-v1` 即回滚，关闭后端释放缓存。无索引迁移。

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

- 可选 unified-row-memo-v1 用引擎内的独立 32 MiB 估算预算和 65,536 条上限复用 Converged 的 NFKC 文本归一化。候选池统计、评分和寻址仍按查询执行。全量延迟未见改善，故保持可选。unified-cached-exact-v1 在同一只读快照内保留高维向量平方范数，沿用原有点积和分块归约顺序。
- 可选 budget 按调用方提供的键值字节估算限制保留量。固定条目不可淘汰，空间不足时放弃写入。RowMemo 在单个引擎的单一纯算子内以完整字符串索引各行，输入必须涵盖所有依赖。调用时按当前顺序收集结果，改写的行独立重算。跟踪开启时记录命中、未命中、淘汰、拒绝、估算字节变化及查找映射、计算、写入耗时。

- 精确快照方案在 SQLite 返回主向量和分块向量时完成一次分组。V8 的 Float32Array 视图共享按需分配的页，目标页大小 1 MiB，受原向量预算限制。首次读取同时对原游标评分。后续复用分组、组内顺序和范数，点积交给 NumKong 或可移植回退。改变归约顺序或使用 vec0 截断候选需要单独验证一致性。

- 可选的 `memory.candidate_rerank` 配方 `converged-columns-v1` 在独立的末端 Top-K 中保留 QKV 响应列，直接用 zF0 和已标准化的拓扑 TensorIDF 计算原有残差界。按全局最低分及 Top-K 见证所需装配特征，所有 MLP 调用复用一行缓冲区。日期、数字和出边按行读取，关系目标索引仍覆盖所有合资格候选。先读出前两列竞争排名的归约结果，再追加其余八列，不原地标准化部分和，复用两次排序。总体统计、排名及传播不使用输出掩码。存在融合、预算选择、小池或边界不适用时可恢复完整矩阵。回滚到 `converged-bounded-v1` 使用稠密输入，或用 `converged-retrieval-v1` 全量评分。

- QKV 寻址类型保留候选轴长度，可携带排好序的连续轮次区间。Converged 的 Offset 和两个字面匹配通道共享这些区间。断点与重复序号切断区间，未寻址行保留自身字面响应。图滤波按需展开邻域。高斯与指数核在发布结果前原地归一化私有累加器。

### 可选证据反馈

默认延迟装配的全量混合检索中，`feedback_direction` 读取完整 Converged 排序与同一快照中的单位化主向量。取前三条均值作为第二个查询方向，可减去全体均值。对全体点积响应做标准化，`feedback_readout` 将其截断至 ±3 后乘 0.5 加回原分。中心化为 `evidence-feedback-v1`，不中心化为 `evidence-raw-v1`，中心化且权重 0.25 为 `evidence-light-v1`。同分保持输入顺序。完整排序依赖阻止终端剪枝。候选少于八条或主向量缺失、维度不一致、零范数、非有限时沿用原序。SQLite 可在评分时复制主向量，分块仍只参与原排序。无新增编码、持久索引或跨请求缓存。

将配方 ID 加入 `allowedAlgorithmicVariants`，并将 `bindings["memory.candidate_rerank"].recipeId` 设为同一 ID。移除覆盖即恢复 `converged-retrieval-v1`。[配对评测](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.zh-CN.md#证据反馈)中迁移表现不一致且延迟上升，保留默认。

### 显式搜索与自动召回的证据准入

按 [#232](https://github.com/wefio/NodeMemoryGraph/issues/232) 在显式搜索与自动召回中统一围绕查询词裁剪预览。`MemoryContext` 与 `CompactSearchContext` 直接将 `query` 传入 Surface 渲染器（取代原先的码点偏移旁路表），在有查询词时于 `flat` 搜索及 `context` 自动召回内容区顶部输出单行 `query=...`（最多 120 码点）。`sliceFocusedPreview` 在当前窗口宽度内优先定位命中最多不同查询词的密集区间，按 ASCII 词边界对齐并以 `…` 标记截断处；命中词已处于开头前缀时保持原样，移动窗口不超出原句界前缀的 UTF-16 成本，且展示前先执行 `[forget]` 撤回保护。

显式搜索、自动召回、共享宿主合帧入口（`prepareContextSurface`）及 HTTP `/search` 默认统一按候选正文计费（`searchBodyOnly`，仅统计展示正文的 UTF-16 长度，ID、标签、`query=...`、chrome 提示、信封及 `omitted=N` 不占正文预算；HTTP 可传 `"rendered"` 恢复完整渲染总字符硬上限）。自动召回经济模式改为按条数预算（`3 | 5 | 10`）配合 160 码点聚焦预览准入，长度感知重排直接基于纯正文长度（`bodyLength`）。详见 [HTTP 配置](../../../onlion/README.zh-CN.md#围绕命中词预览与正文预算)。多子句响应投影使用 HTTP 命名，包入口保留原 AML 别名，持久化标识保持不变。

### 两阶段反馈读出

可选配方 `evidence-bounded-v1` 复用 Converged 的匹配、寻址与响应算子。它按候选输入顺序归约全部合资格主向量，计算中心化反馈。原 `evidence-feedback-v1` 按初始分数顺序归约，两者的浮点舍入可能不同。无损一致性的对照是同一候选顺序配方的完整执行。

终端仅需前 K 名且 ID 唯一时，先用已有边界算出初始前三名和全局最低分，请求内复用已算的 MLP。设锚点为 A、残差半径为 R、正分平移量为 S、已知反馈修正为 B，最终区间按 `((A ± R) + S) + B` 的顺序逐步舍入。已算行改用精确分。只有上界严格低于第 K 大下界时才排除输出资格。同分依次按平移后的初始读出分、输入下标决定。统计域保留全部合资格行。主向量缺失或异常时关闭反馈。完整排序需求、依赖全体的选择器、小池及不支持的边界保留完整执行。见[配对测量](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.zh-CN.md#第二条证据与两阶段读出)。

使用 `unified-cached-exact-v1` 时，SQL 先应用显式事件时间上下限，再加载向量 BLOB。固定读快照只需为新 ID 读取主向量和分块向量。同一后端在读连接、数据版本、记忆修订号、模型和维数均相同时，允许重叠窗口共享不可变向量页。每次只对本次 ID 评分，需要主向量时交付独立副本。版本变化或填充失败时放弃复用，写连接绕过复用。256 MiB 限制针对向量和范数载荷，未计对象开销。
