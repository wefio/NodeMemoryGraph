# 收敛后的检索默认方案

[English](2026-12-09-converged-retrieval-architecture.md) | [简体中文](2026-12-09-converged-retrieval-architecture.zh-CN.md) · [术语](2026-12-09-converged-retrieval-architecture.terms.yaml)

**Status:** implemented
**Approved:** explicit

## 问题

前序检索实验表明，对快照中的完整候选池进行评估，能够利用词法、向量、结构和时间信号；但手工构造的单一目标函数都未能稳定成为可部署默认项。可部署评分器必须避免依赖某一种嵌入模型的原始分数尺度，也不能让无界残差压过明确的基线证据。

## 决策

- `memory.candidate_rerank` 默认使用 `converged-bidir-cross-v3`（详见[双视图残差重排](../../design/dual-view-reranking.zh-CN.md)）。回滚到 `converged-bidir-cross-v2` 可恢复带 `offset4From3` 的 32×48 `mlp_v1` 评分器，回滚到 `converged-bidir-cross-v1` 可恢复两个独立的 Offset 输入。
- `memory.search` 默认使用统一快照评估并延迟节点水合；被选候选沿用现有路径水合，保留来源与版本优先级。
- 4K 和 16K 字符预算的长度感知具名方案使用指数 0.75。单子句 HTTP 默认按相关性准入，只有显式设置 `searchLengthExponent` 才改用长度感知准入。
- `smooth-packed-lexical-v1` 与 `legacy-engine-search-v1` 保留作回滚方案。其他算子方案仍可复现研究实验，但不是生产默认项。
- 不新增嵌入模型、运行时训练、LLM 重排、索引或写入路径。数据集 category 与 gold 标签不进入实时评分。

v2 在平滑读出归一化前用 Offset3 替代 Offset4 输入，保留上游 Offset4。此近似允许排名变化。默认 MLP 加载时检查全部 48 个隐单元的前三列权重。全零时，局部读出跳过这三列的写入、归一化和乘加，每行首层乘法从 1536 次降至 1392 次。每组八个单元共享输入读取，保持各单元累加和最终求和顺序。上游统计与公开矩阵仍保留原始列。平滑读出也可接收逐候选的确定性 `smoothResidual`，拒绝非有限值并截断至 ±0.85，沿用原剪枝界。替代模型仅由[离线对照](../../../evals/retrieval/README.zh-CN.md#读出竞争)注入。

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

### 查询内超边联合匹配

`createConvergedRerankGraph` 可通过 `joint` 选择关系和联合响应。QKV 评价核在已有词项匹配时记录稀疏下标，先对合资格行计算组合响应，再执行 MLP 和 Top-K。去重词项是需求的词法近似。双行与三行模式把向量 Z 分数至少为 1 作为额外二值轴，桥接模式将其分配给独立的第三条记忆。没有新增持久化索引、写入或编码调用。

超边可来自非空会话、有效 UTC 事件日或会话内连续三轮窗口（仅两轮的连续段也可用于双行模式）。混合模式在轮次、日期、共享主证据 ID 和显式引用星形邻域间取最大值。未知端点、重复链接和自引用不能增加角色。缺失键不成组。会话或日期相同仅提示相关，成员资格与角色互异只约束该项贡献。控制标记和节点身份不能证明语义相同，不假设存在实体或 requires 类型的边。

设接收行 i 支持轴集 A，边大小 d。边内所有支持 A 以外轴的关联项 (j,b) 共 m 项，按轴和提供行分别计数为 f、h。双行用 m，三行要求两项来自不同记忆且补足不同轴，有序计数为 `m² − Σ f² − Σ h² + m`。桥接模式对每项统计 i、j 以外的强向量匹配行。乘以 |A| 后，双行除以 d−1，三角色除以 (d−1)(d−2)。将非负值 x 映射为 x/(1+x)，跨边取最大，在计算分差和评分前加入标准化基础通道。这会改变评分。读出时已知修正后的锚点，全部合资格行仍参与统计。联合通道本身的界不能约束 MLP 的变化。

三行模式直接跳过有效行或轴少于三个的边。其余按轴共现消去提供行，若有效轴数大于边大小或超过 128，则逐行统计缺失度，限制共现表内存。在安全整数范围内两者计数等价。见[实测](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.zh-CN.md#联合证据实验)。

会话三元响应配无学习残差的结构读出使用 `joint-anchor-v1`，关闭联合匹配的同读出对照使用 `converged-anchor-v1`。将配方 ID 加入 `allowedAlgorithmicVariants` 并绑定到 `memory.candidate_rerank`。移除覆盖即可回到 `converged-retrieval-v1`。两种结构配方在少于五行时保留原回退路径，正常池跳过 MLP 及其特征矩阵。结构对照与原图残差系数为零时一致。

当 `joint` 设置 `placement: "readout"`（可选 `weight` 钳位到 `[0, 2]`，默认 `1`）时，缩放后的联合响应不再写入 `zF0`，而是在特征构建后直接加到读出锚点上（`prefixAnchor`、`scoreConvergedCandidates` 及小池回退路径）。全部 32 维 MLP 特征与无联合基线完全一致，从而消除学习残差的分布偏移，且保持既有 `±0.85` 半径下的有界 Top-K 精确剪枝。可选配方 `joint-readout-v1` 绑定了 `weight: 0.35` 与 `execution: "bounded"` 的会话三元读出路径。

`createConvergedRerankGraph` 上新增的实验性选项 `smoothHypergraph`（`"sparse"`、`"semantic"`、`"semantic_entity"`、`"kda_2step"`、`"kda_ortho_2step"`、`"kda_tree"`、`"bidir_tail"`、`"bidir_tail_gated"`、`"bidir_tail_constrained"`、`"bidir_cross"`、`"bidir_cross_margin"`）与 `setHypergraph`（实现位于 `src/engine/operators/hypergraph-joint.ts` 与 `src/engine/operators/converged-scorer.ts` 的 `scoreSmoothHypergraphPrefix`）同样不改动任何 32 维 MLP 特征。`smoothHypergraph` 在全量合资格候选上计算二跳信号（`h2`），并在平滑槽位权重曲线 `lambda * sigmoid((slot - onsetK) / tau)` 上保持精确有界 Top-K 剪枝（`baseAnchor + maxW * h2 + R >= cutoff`）。其中 `kda_2step` / `kda_ortho_2step` 为无训练化的 `MemoryGraphReasoner` 阻尼状态转移，`kda_tree` 在此基础上加入单跳抑制与 Beam=3、Depth=2 闭环回溯剪枝，`bidir_tail` / `bidir_tail_gated` 将正交化锚点查询尾与同会话 `±1` 记忆尾传播对齐相遇，`bidir_tail_constrained` 按邻句余弦 `>= 0.25`、未满足词缺口闭环或 `zRaw >= 1.8` 约束 `±1` 传播（衰减 `0.75`），而 `bidir_cross` / `bidir_cross_margin` 进一步在 `TOP_ANCHORS = 5` 指数衰减加权锚点（`exp(-0.5 * (topScore - score))`）基础上引入跨会话强桥接节点尾部桥接（权重 `0.65`），并在 `zF0[0] - zF0[1] < 0.8` 时联合前二锚点检测缺口、通过 `extractTermsWithZhOov` 合并连续单字中文 OOV 实体词缺口，同时用平滑覆盖度门控 `1 - coverage^2 * (1 - marginFactor)` 抑制确定单跳噪声。`converged-bidir-cross-v2`（`lambda: 1.5, onsetK: 6, tau: 2.0, mode: "bidir_cross"`，`execution: "bounded"`）现已绑定为默认 `memory.candidate_rerank` 配方，`converged-retrieval-v1` 保留作为回滚对照。

### 平滑读出中的条件选择

列式读出用标量 `0` 表示已启用但没有信号的受约束桥接。缺少桥接字段会跳过平滑读出，因此直接省略零信号会改变槽位选择。稠密调用方仍收到与候选数等长的数组。评分器读取信号时才截断加分值，保留输入不变。只有私有缓冲区才能在最后一次读取原值后被覆盖，包括最终的倒数排名累加器和语义尾部响应。先前的排名快照保留独立存储。

默认配方 `converged-bidir-cross-v2` 将 `smoothHypergraph.selection` 设为 `{ sessionDecay: 0.04, unmetTailSlots: 1, neighborTailSlots: 1 }`。在 `createConvergedRerankGraph` 中省略该对象即可复现原双向图，单项设为零可关闭对应机制。非空会话不足两个时关闭整套选择，避免单靠稀缺词补位改变文档检索结果。

首槽保留原比较方式。后续普通槽将平移后的正分除以 `1 + sessionDecay × 同会话已选数`，缺失会话不衰减。补位只占用前五槽之后的预留尾槽。字面匹配核保留合资格行的稀疏命中，包括已映射到候选行的 CJK 倒排命中，无需再次扫描全库。候选须命中前五槽未覆盖的两个不同查询词，且各自文档频率不超过 3%，或命中一个未覆盖的 CJK 二元词，且文档数不超过 15、占比不超过 2%。最多八条未选行依次按 IDF 总和和槽位原始分竞争。邻域配额按会话次序考虑首选行的前一条和后一条，跳过已选行。无补位时回到普通选择。输出分数单调非增。

条件选择会改变排序。固定的 Top-K 门槛会误删衰减后可能胜出的候选。普通槽位用残差半径和非负桥接权重上限约束衰减前的评分。平移后分数为正，除数至少为一。按上界降序访问，下一行上界严格低于本槽当前最佳精确分时停止，保留平局。已算残差跨槽复用，尾部补位仍可直接访问任意合资格行。稀缺词的八行限制属于选择策略，不参与剪枝证明。

尾槽补位标记随证据装配保留。后续来源扩展只可使用最后一个已补槽位之后的空余配额，避免二次替换同一条证据。见[配对评测](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.zh-CN.md#条件尾槽选择)。

### 分块计算与查询临时内存

排查内存时，分开看单次查询的临时空间、同一快照内共享的计算和跨请求保留的投影。常驻预算无法直接推算进程 RSS。

需要全局统计的算子可以重读输入。把每块独立归一化会改变权重，合并浮点部分和也可能改变并列顺序。因此分块时沿候选顺序传递累加器，块大小沿用 SoA 的 512 行。候选顺序可以与物理存储顺序不同。

- [TensorIDF 读出](../../../src/engine/operators/response-readout.ts)先按列计算全局范围和权重，再分块把归一化值直接累加到输出。设有 N 行、D 列，额外存储包括 O(D) 的统计量和一列 O(N) 的输出，省去 O(ND) 的归一化副本。输入列仍在，复用单列坐标的调用方仍可按需生成该列。带掩码的统计只计入已观测行。
- [邻域卷积](../../../src/engine/operators/offset-response.ts)在同一会话的连续序号内计算，遇到缺口或重复序号就断开。固定窗口滚动保存前缀和，等右边界到达再输出，段尾排空。高斯卷积只暂存一块及两侧所需的邻居，指数核按正反两个方向递推。八列候选响应仍需保留，受限的是卷积临时空间。
- [融合特征](../../../src/engine/operators/converged-features.ts)从十列倒数排名累加过程中取出前两列的独立快照，避免重复排序。查询分差只需前 20 项和下一项，遇到 NaN 时保留原排序行为。

[算子边界测试](../../../tests/core/retrieval/retrieval-response-operators.test.ts)对照完整计算和直接卷积，并检查临时数组分配。判断常驻内存时还要单独核算下节的缓存和页副本。

### 分段 SoA 常驻向量投影

- 同一引擎中排队的根级混合查询可共用 SQLite 读事务。仅合并相邻且过滤条件、运行策略、向量索引和维度一致的默认查询。打开快照前冻结批次，依次选择 4、2、1 路，不额外等待。冷投影先执行一路。每多一路按每行 2 KiB 从常驻预算余额中预留，组内计算结束后释放。该估算不限制进程 RSS。标量向量匹配共享分量读取，五锚点归约仅在各路查找结果完整且物理行集合相同时共享行遍历，并恢复各自排序。查找不完整时独立评分，缺失行保持零分。稠密共享扫描可[打包查询矩阵](2026-12-03-numkong-vector-kernels.zh-CN.md)，其余已打包桶沿用独立 SIMD 调用。取消和失败按请求处理。评估计数器 `scanWidth`、`sharedVectorWidth` 和 `sharedAnchorWidth` 分别记录分组宽度与两阶段的实际共享宽度。
- 锚点为 5 个且维度能被 4 整除时，标量路径让五个点积共享每个记忆向量分量。保留 `dotStrided` 的四路求和顺序，每桶复用 20 个双精度数，逐行取中心化后的最大值。其余形状沿用通用标量循环，已打包的稠密桶沿用 SIMD。
- 封页时，尾页向量缓冲区按 32 行向上取整。封页时预留原生打包额度，首次使用该页打包内核的稠密读取才分配副本，连续 30 秒未使用后释放。容量预算仍为整页、打包和暂存空间保留额度，`byteLength` 扣除未分配的尾页空间、副本和暂存区。超图变换与稳健评分统计在查询内复用临时缓冲区。
- `SegmentedVectorSoa` 将归一化主向量按 512 行分页，初次加载时按 `m.event_time, v.id` 排序。默认 256 MiB 预算覆盖页内数组和可选的 `PackedVectorMatrix` 存储。新页或打包预留超出上限时，释放全部页打包副本及其预留，直到压缩重建或全部清空。共享查询打包仍可使用。未打包的页直接在连续数组上计算点积。预算不含分块向量、JS 对象和压缩期间的临时副本。
- 删除页内最后一行时立即释放整页，物理页号可复用。新行只追加到逻辑尾页。预算阻止追加且存在空洞时，`compact()` 按追加顺序复制存活的 Float32 行，重建分段和向量、时间范围及未知时间标记。修改后需重新解析 ID。同一次查询中，均值、打分、边最大值、跨会话边最大值和两两余弦计算共享 `SoaIdLookup` 的分段寻址结果。
- 对至少 128 维的向量，`SqliteMemoryVectors.scoresWithSoa` 在每个后端保留一份投影或一个建库失败标记。复用时要求 SQLite 连接、`PRAGMA data_version`、`total_changes()`、模型和维数均一致。命中失败标记时跳过建库，由 `scoresFor` 读取指定 ID。保存和删除时增量更新有效的写连接投影，或使缓存失效。增量保存经压缩重试仍失败时按最新版本记录失败。写事务绕过投影以保证回滚安全。关闭后端时清除两种状态。
- `LiveCandidateProjection`（`src/backends/sqlite/sqlite-candidate-projection.ts`，沿用 `fitsSnapshot` 容量上限并以 `(db, PRAGMA data_version, total_changes(), view.revision)` 校验版本，对 `cached-exact`、活跃写事务及 `exactText` / `consolidatedFrom` 等未投影谓词直接旁路）常驻有序候选记录、`sourceTurns`、`ftsRowidToId`（供 `readCrossBm25` 直接查 FTS5 游标并跳过 `json_each` 联表）、预归一化 `normalizedStatements` 以及精确的内存汉字 2-gram 倒排表 `CjkBigramPostings`（`buildCjkBigramPostings`），同时服务 `allHybridCandidates` 与 `scanIndexableMemories`（消除 `scanDueTodayCandidates` 的分页水合开销）。
- 每个 SQLite 后端仅保留一套绑定连接的投影。调度器在打开事务前按后端实例逐个放行根快照读取，排队期间不占全局读额度。不同后端即使命名空间同名也可并发。排队请求读取获准执行时的快照。
- 每个调度器默认同时放行四个根快照。16 个请求同时到达时，限制并行快照数量降低了多数抽样负载的中位延迟，吞吐量变化较小，尾延迟未稳定改善。显式配置优先，设为零可取消总上限。
- 调度器默认共享 256 MiB 的常驻投影软预算。`UnifiedRuntimeScheduler.runRead` 在实际执行快照读取期间保护后端缓存，未配置并发上限时同样生效。HTTP 后端池在整个请求期间保护缓存，包括条目被移出池后仍在执行的请求。最后一个使用者退出时回收闲置缓存。`scheduler.residentMemory.snapshot()` 提供各层字节数、合计、受保护的子集和预算上限。活跃请求可以暂时超额。该预算不限制进程工作集、计算临时空间、SQLite 映射或连接数。HTTP 池仍独立保留 64 个条目的上限。
- [运行时常驻预算](../../design/unified-architecture/compute-engine.zh-CN.md#运行策略与资源所有权)按层释放闲置的 SIMD 副本、候选缓存和向量缓存，每层在各后端之间按最久未使用顺序回收。只需重新打包就能满足预算时，可保留重建成本较高的投影。向量计费包括 SoA 存储、分块向量和已解码的快照页。候选记录、文本和索引在构建时估算。解除引用后，实际内存回收还取决于垃圾收集。
- 在构建投影时一次性冻结记录及其嵌套字段，计算图通过 `borrowFrozenRecords` 借用记录，避免给所有候选逐条复制。直接调用后端时默认返回独立副本。可索引记录扫描先对匹配行应用偏移量和页大小，再复制页内记录。全量评分不受分页参数限制。
- `SqliteMemoryBackend.allHybridCandidates`（`src/backends/sqlite/sqlite-backend.ts`）将 `MemoryHybridPage.vectorSoa`、`normalizedStatements` 与 `cjkPostings` 作为不可枚举计算句柄透传给 `src/engine/operators/hypergraph-joint.ts`（`computeConstrainedBidirTailSoa`）、`src/engine/operators/rerank-types.ts`（`getRerankCandidateIndex`）、`search-compute-graph.ts` 与 `piecewise-rerank.ts`，避免逐请求拷贝 `feedbackVectors` 与重复规范化文本，并在缺失时无缝回退至原有路径。`buildLiteralColumns`（`src/engine/operators/converged-features.ts`）基于最短倒排表定位（`pickShortestCjkPostings`）与可复用稀疏命中累加器（`SparseHitAccumulator`）替代逐词稠密数组分配，`src/engine/operators/response-readout.ts` 改为无闭包的类型化数组朴素循环，并在 `reciprocalRankResponse` 中为稀疏非负列加入非零快速路径与无回调下标快速排序。
