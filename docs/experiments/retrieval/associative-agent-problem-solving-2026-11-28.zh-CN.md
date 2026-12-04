# 联想机制作为外部注意力：对真实 Agent 问题求解能力的实证评估

[English](associative-agent-problem-solving-2026-11-28.md) · [术语](associative-agent-problem-solving-2026-11-28.terms.yaml)

在 44 道可程序化验证的故障排查、配置修复与工具选择任务中，固定基础模型（`deepseek-chat`，`temperature = 0`）、本地 `BAAI/bge-small-en-v1.5`（`384d`）向量、统一工具权限（`inspect_workspace`、`memory_get`、`memory_search`、`submit_remediation`）与冻结的初始前 2 条主检索结果下，我们完成了跨越 5 档预算点的 7 组对比（总计 `1,540` 轮完整 Agent 执行、`0` 条 API/运行时错误）。在 `260` 字符独立补充预算（`extra_260`）下，**全状态聚合 + 独立多线索协同 + 冲突与早停门控（`3_full_state`）**将最终任务成功率从基线 `0_none` 的 **`40/44`（`90.9%`）**提升至 **`43/44`（`97.7%`，新增完成 `+4` / 退步 `-1`）**，正例任务解决率从 **`84.0%`（`21/25`）**升至 **`96.0%`（`24/25`）**，同时将平均 LLM 调用次数从 **`4.11` 降至 `3.80`**、总 Token 消耗从 **`6,858` 降至 `6,404`（`-6.6%`）**。**普通一跳规则（`1_rule_1hop`）**也达到 **`42/44`（`95.5%`，`+2 / -0`）** 与最低总 Token（**`6,236`，`-9.1%`**）。相反，将补充预算放宽到 `440` 字符（`extra_440`）时，无冲突门控的规则+向量（`90.9%`、`9,605` Token）与持续读后扩展（`86.4%`）因联想分心触发 `turn = 6` 超时，反而发生净退步。

## 实验方法与隔离划分

1. **核心算子复用（零额外 LLM 调用）：** 在 [associative-attention.ts](../../../src/engine/operators/associative-attention.ts) 中实现可独立组合的算子：`aggregateActiveAttentionState`、`generateAttentionCandidates`、`computeConjunctiveSynergy`、`extractNaturalReadCues`、`expandPostReadCandidates`、`propagateExternalAttention`、`computeAttentionObservation`、`decideAttentionStep` 与双体制预算打包器 `packAttentionDisclosure`，保持生产 `L0` 默认图 `DEFAULT_ENGINE_SEARCH_GRAPH` 不变。可学习控制器 [associative-attention-policy.ts](../../../src/lab/associative-attention-policy.ts) 基于 `autodiff.ts` 构建，仅在 3 个独立训练域（`media-transcode`、`billing-ledger`、`iot-telemetry`，共 27 题）的反事实净收益轨迹上训练。
2. **完全留出的测试集（`44` 题，零合成触发标记）：**
   - **Track A（受控机制留出集，4 个未见域共 `36` 题：** `columnar-export`、`tls-ingress`、`raft-kv`、`container-scheduler` **）：** 覆盖低词面根因复用（`C1`）、合取双线索 vs 单线索对照（`C2_pair` / `C2_single`）、零显式边读后自然线索扩展（`C3`）、两跳 Skill/工具激活（`C4`），以及四类负例与压力场景（`N1` 无有效联想、`N2` 高相似闲聊干扰、`N3` 未退场过期 `v1` 方案、`N4` 同系非生产持久性陷阱）。
   - **Track B（真实工程迁移集，2 个未见代码库共 `8` 题：** `sqlite-sync-daemon`、`webhook-delivery-runtime` **）：** 事后复盘、ADR 安全约束、CLI 手册与日常噪音混合记忆。
3. **7 组对比与双预算体制：**
   - `0_none`：无联想补充；`1_rule_1hop`：普通规则一跳；`2_rule_vector`：规则 + BGE 向量；`3_full_state`：全活跃状态聚合 + 独立多线索协同 + 过期/冲突门控 + 启发式早停；`4_multi_round_topo`：最多 3 轮拓扑传播；`5_post_read_expand`：`memory_get` 后零 LLM 自然文本线索抽取与候选池外扩展；`6_learned_policy`：训练集拟合的反事实选优与停止策略。
   - 分别测量**固定总信息预算（`fixed_640`、`fixed_920`）**与**冻结主检索 + 有界补充预算（`extra_120`、`extra_260`、`extra_440`）**。

## 5 档预算对比总表与帕累托前沿（`n = 44` 留出题）

| 预算体制 | 实验组 | 成功率 | 正例 | 负例 | 新增/退步 (`vs 0_none`) | 池外有效发现 | 无效联想率 | 负例早停率 | 额外披露字符 | LLM 调用 | 工具调用 | 总 Token |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `fixed_640` | `0_none` | 40/44 (90.9%) | 84.0% | 100.0% | +0/-0 | 0% | 0.0% | 100.0% | 0.0 | 4.11 | 6.80 | 6,858 |
| `fixed_640` | `1_rule_1hop` | 42/44 (95.5%) | 92.0% | 100.0% | +2/-0 | 28% | 18.2% | 0.0% | 47.5 | 3.77 | 6.43 | 6,236 |
| `fixed_640` | `2_rule_vector` | 40/44 (90.9%) | 88.0% | 94.7% | +3/-3 | 40% | 77.3% | 0.0% | 242.0 | 3.95 | 9.36 | 8,219 |
| `fixed_640` | `3_full_state` | 42/44 (95.5%) | 96.0% | 94.7% | +4/-2 | 32% | 36.4% | 73.7% | 91.2 | 3.84 | 6.93 | 6,626 |
| `fixed_640` | `4_multi_round_topo` | 42/44 (95.5%) | 96.0% | 94.7% | +4/-2 | 32% | 36.4% | 73.7% | 91.2 | 3.84 | 7.02 | 6,672 |
| `fixed_640` | `5_post_read_expand` | 42/44 (95.5%) | 96.0% | 94.7% | +4/-2 | 32% | 54.5% | 57.9% | 119.5 | 3.95 | 7.14 | 6,950 |
| `fixed_640` | `6_learned_policy` | 42/44 (95.5%) | 96.0% | 94.7% | +4/-2 | 44% | 54.5% | 47.4% | 144.8 | 4.00 | 7.14 | 7,033 |
| `extra_120` | `0_none`..`4_multi_round` | 40/44 (90.9%) | 84.0% | 100.0% | +0/-0 | 0% | 0.0–15.9% | — | 0–17.2 | 4.11–4.20 | 6.80–7.36 | 6,858–7,356 |
| `extra_120` | `5_post_read_expand` | 39/44 (88.6%) | 80.0% | 100.0% | +0/-1 | 0% | 13.6% | 68.4% | 13.9 | 4.20 | 6.89 | 7,058 |
| `extra_120` | `6_learned_policy` | 38/44 (86.4%) | 76.0% | 100.0% | +0/-2 | 0% | 18.2% | 52.6% | 17.3 | 4.25 | 7.27 | 7,353 |
| `extra_260` | `0_none` | 40/44 (90.9%) | 84.0% | 100.0% | +0/-0 | 0% | 0.0% | 100.0% | 0.0 | 4.11 | 6.80 | 6,858 |
| `extra_260` | `1_rule_1hop` | 42/44 (95.5%) | 92.0% | 100.0% | +2/-0 | 28% | 18.2% | 0.0% | 47.5 | 3.77 | 6.43 | 6,236 |
| `extra_260` | `2_rule_vector` | 42/44 (95.5%) | 92.0% | 100.0% | +4/-2 | 28% | 84.1% | 0.0% | 153.8 | 3.93 | 8.34 | 7,573 |
| `extra_260` | **`3_full_state`** | **43/44 (97.7%)** | **96.0%** | **100.0%** | **+4/-1** | **28%** | **38.6%** | **73.7%** | **75.4** | **3.80** | **6.68** | **6,404** |
| `extra_260` | `4_multi_round_topo` | 43/44 (97.7%) | 96.0% | 100.0% | +4/-1 | 28% | 38.6% | 73.7% | 75.4 | 3.84 | 6.77 | 6,501 |
| `extra_260` | `5_post_read_expand` | 43/44 (97.7%) | 96.0% | 100.0% | +4/-1 | 28% | 56.8% | 57.9% | 115.2 | 3.93 | 6.93 | 6,758 |
| `extra_260` | `6_learned_policy` | 43/44 (97.7%) | 96.0% | 100.0% | +4/-1 | 36% | 59.1% | 47.4% | 126.3 | 3.98 | 7.16 | 6,940 |
| `extra_440` | `2_rule_vector` | 40/44 (90.9%) | 84.0% | 100.0% | +4/-4 | 48% | 72.7% | 0.0% | 353.3 | 4.18 | 11.02 | 9,605 |
| `extra_440` | `3_full_state` | 42/44 (95.5%) | 96.0% | 94.7% | +4/-2 | 32% | 36.4% | 73.7% | 91.2 | 3.84 | 6.93 | 6,626 |
| `extra_440` | `5_post_read_expand` | 38/44 (86.4%) | 80.0% | 94.7% | +2/-4 | 52% | 43.2% | 57.9% | 281.1 | 4.18 | 8.09 | 7,929 |
| `extra_440` | `6_learned_policy` | 37/44 (84.1%) | 76.0% | 94.7% | +2/-5 | 44% | 54.5% | 47.4% | 306.3 | 4.16 | 7.91 | 7,718 |

*注：全部 `1,540` 轮执行中，错误/过期干扰率均为 `0.0%`，持久化 `MemoryRecord` 与关系计数变化均为 `0`；核心联想 CPU 开销在 `1.54–3.88 ms`（读后重检索为 `13–77 ms`）。*

## 真实轨迹中的典型失败与分心案例

1. **过量预算诱导读后“逐线索迷失”（`extra_440`，`5_post_read_expand` 退步案例 `columnar-export:C1` / `tls-ingress:C1`）：** 首轮已经命中正确根因 `c1-root`，但 Agent 精读 `c1` 后 `expandPostReadCandidates` 提取出技术标识并在宽松预算下接连给出跨任务的 `c3-runbook` / `c2-joint` 线索，使 `deepseek-chat` 连续发起 `12` 次工具调用并耗尽 `6` 轮上限（`no_submission`），净退步 `-4` 题。
2. **同一节点噪音复读挤占预算（`6_learned_policy` 失败案例 `W1_conj`）：** 当多条日志共用同一个 `nodeName`（`webhook-delivery-runtime-notes`）时，未按节点去重的 `packAttentionDisclosure` 连续吐出 3 条相同节点的噪音线索，占满预算并干扰最终提交。
3. **120 字符硬阈值下限（`extra_120`）：** 单条带类别与编号的 `[assoc]` 线索约需 `130–145` 字符，导致 `extra_120` 无法容纳完整线索，验证了极小预算下外部注意力存在物理可读性下限。

## 四类明确研究结论

### 1. 已经验证的能力
- **低词面重叠根因与单线索边界纠偏（`C1` 与 `C2_single`）：** 在 `extra_260` 下，`C1` 从 `4/6` 升至 `6/6`，`C2_single` 从 `2/4` 升至 `4/4`，使正例成功率从 `84.0%` 提高到 `92.0%–96.0%`。
- **适度补充反而降低总体推理开销：** `1_rule_1hop`（总 Token `-9.1%`，LLM 调用 `3.77` vs `4.11`）和 `3_full_state` @ `extra_260`（`-6.6%` Token，`3.80` 次 LLM 调用）减少的盲目搜索开销大于联想线索本身长度；即使在 `fixed_640` 严格压缩主检索尾部时，`3_full_state` 仍维持 `95.5%` 成功率。
- **零侵入式冲突过滤与负例早停：** `3_full_state` 在负例上的早停率为 **`73.7%`**（vs 无门控 `2_rule_vector` 的 `0.0%`），把平均额外披露压缩在 `75.4` 字符，同时严格保证持久层与工具权限不被修改。

### 2. 尚未转化为整体任务收益的能力
- **无条件读后动态扩展（`5_post_read_expand`）：** 虽能零 LLM 地把池外发现率从 `28%` 推高到 `52%`，但在配备 `memory_search` 的强工具调用模型上（`0_none` 已靠自主检索拿到 `C3` `5/5`），每次 `memory_get` 后继续推送间接线索会在预算宽裕（`extra_440`）时把成功率拉低到 `86.4%`。
- **多轮拓扑传播（`4_multi_round_topo` vs `3_full_state`）：** 5 个预算点与 `3_full_state` 结果高度重合（`extra_260` 均为 `43/44`）；面对能主动搜索和精读的 LLM，2 跳拓扑尚未带来额外任务收益。
- **训练集拟合的策略选择器（`6_learned_policy`）：** 在 `extra_260` 下是唯一在 Track A 达到 `36/36`（`100%`）的组，但泛化到 Track B 与 `extra_440` 时因噪音容忍过宽、负例早停率仅 `47.4%`（低于启发式的 `73.7%`），整体并未超越 `3_full_state`。

### 3. 受数据、初始检索或预算限制的能力
- **`120` 字符以内无法有效承载结构化线索（`extra_120`）：** 真正稳定的工作甜点区在 `200–280` 字符（1 至 2 条高信息密度线索）。
- **强基线 Agent 工具代偿效应：** 在约 `35` 条记忆的单一工程域内，模型可通过多轮 `memory_search` 自救达到 `84%` 正例成功率，压缩了多跳机制的上行空间。
- **节点级冗余抑制不足：** 当共用节点聚合多条低价值日常日志时，缺乏按 `MemoryNode` 唯一性去重会消耗宝贵披露槽位。

### 4. 不值得继续增加复杂度的方向
- **将联想披露预算扩大至 `>320` 字符（如 `extra_440`）：** 在全指标上被 `extra_260` 帕累托支配，只会显著拉高 Token 与工具调用并在已可解任务上诱发超时退步。
- **无冲突门控、无噪音早停的纯向量扩展（`2_rule_vector`）：** 无效联想率高达 `72.7%–84.1%`，不值得不加选择地直接开启。
- **每次 `memory_get` 后无条件触发读后联想推送：** 仅当模型尚未定位关键约束或明确缺失未知标识时才值得补充；无条件续推只会干扰已接近收尾的推理链。

## 生产落地补充：三档配额背包与隐式协同过滤图（auto/deepseek-v4-flash + 盲评 Judge）

我们已将两项生产机制默认接入检索与服务主链路：

1. **三档配额与跨档去重（`tiered-associative-cues.ts`、`explicit-search-page.ts`、`portable-recall.ts`）：**
   - **Tier 1** 保护直接命中；**Tier 2** 保留规则邻接（`expand_search_neighbors`）；**Tier 3** 在页面预算 `>= 600` 字符时预留 `min(240, floor(chars * 0.18))` 字符，最多披露 2 条 `[assoc:<class>]` 线索，与 Tier 1/2 严格去重，并按「根因槽 + 动作槽」平衡、同一 `MemoryNode` / `inclusionGroup` 最多出 1 条。
   - `portableRecallGraph` 将披露的 `[assoc]` 线索 ID 纳入 `activeGraph.memoryIds`，保证按需 `nmg_get` 授权与使用记录闭环。
2. **推荐系统式隐式协同过滤图（`implicit-cf-graph.ts`、`sqlite-implicit-cf.ts`、`service.ts`）：**
   - 在独立非事实辅助表（`nmg_associative_cf_items`、`nmg_associative_cf_pairs`、`nmg_associative_cf_baskets`）中记录会话去重的 `co_get`、先读后写 `remember_closure` 以及 `recordFeedback` / `recordClaimOutcomes` 的 `helpful` / `contradicted` 信号，采用收缩正则与热门压制打分（`shrinkage = 2.5`、`hubAlpha = 0.75`），并在披露时受 `supersedes` / `contradicts` 符号冲突门控硬压制。

### 全量实测（`auto/deepseek-v4-flash`，792 局 + 792 次盲评 Judge）

通过 Magpie（`http://127.0.0.1:3425/v1`）对全部 `44` 个留出任务 × `9` 个实验臂 × `2` 组核心预算（`fixed_640` 与 `extra_260`）完成端到端实测，记录完整 Agent 回答、截断检测（`finish_reason === "length"`）、确定性 Verifier 与盲评 LLM Judge（`0–10` 分制）。792 局全部实现 **0 报错（`err = 0`）与 0 截断（`trunc = 0`）**。

| 预算 | 实验臂 | Verifier | Judge 通过率 | Judge 均分 | 一致率 | 池外发现率 | 技能激活率 | 额外字符 | LLM 轮次 | 总 Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `fixed_640` | `0_none` | 95.45% | 93.18% | 9.64 | 97.73% | 0.00% | 0.00% | 0.0 | 4.61 | 10,204 |
| `fixed_640` | `1_rule_1hop` | 97.73% | 95.45% | 9.75 | 97.73% | 28.00% | 0.00% | 47.5 | 4.61 | 10,785 |
| `fixed_640` | `3_full_state` | 97.73% | 86.36% | 9.50 | 88.64% | 32.00% | 20.00% | 91.2 | 4.43 | 11,165 |
| `fixed_640` | `5_post_read_expand` | 100.00% | 86.36% | 9.27 | 86.36% | 32.00% | 20.00% | 126.9 | 4.48 | 10,651 |
| `fixed_640` | `6_learned_policy` | 100.00% | 93.18% | 9.70 | 93.18% | 44.00% | 40.00% | 157.2 | 4.48 | 10,287 |
| `fixed_640` | `7_tiered_3slot_cold` | 97.73% | 86.36% | 9.41 | 88.64% | 24.00% | 0.00% | 65.7 | 4.55 | 11,623 |
| `fixed_640` | `8_tiered_implicit_cf` | 95.45% | 93.18% | 9.64 | 97.73% | 48.00% | 100.00% | 62.3 | 4.18 | 9,992 |
| `extra_260` | `0_none` | 95.45% | 93.18% | 9.64 | 97.73% | 0.00% | 0.00% | 0.0 | 4.61 | 10,204 |
| `extra_260` | `1_rule_1hop` | 97.73% | 95.45% | 9.75 | 97.73% | 28.00% | 0.00% | 47.5 | 4.61 | 10,785 |
| `extra_260` | `3_full_state` | 97.73% | 86.36% | 9.36 | 88.64% | 28.00% | 20.00% | 75.4 | 4.43 | 10,293 |
| `extra_260` | `5_post_read_expand` | 100.00% | 84.09% | 9.20 | 84.09% | 28.00% | 20.00% | 124.1 | 4.48 | 10,408 |
| `extra_260` | `6_learned_policy` | 100.00% | 93.18% | 9.70 | 93.18% | 36.00% | 20.00% | 138.6 | 4.48 | 9,818 |
| `extra_260` | `7_tiered_3slot_cold` | 95.45% | 86.36% | 9.30 | 90.91% | 24.00% | 0.00% | 65.7 | 4.55 | 11,711 |
| `extra_260` | `8_tiered_implicit_cf` | 95.45% | 93.18% | 9.61 | 97.73% | 48.00% | 100.00% | 62.3 | 4.18 | 10,252 |

Verifier 与盲评 Judge 对比的核心发现：

- **盲评 Judge 暴露的过改风险：** 在 `C3_post_read_natural_discovery` 上，`3_full_state` 和 `5_post_read_expand` 误披露了不相关的 `C2` 交互手册，导致模型在正确配置外多改了无关配置键（如 `stripe_offset_index_mode`、`anti_replay_bloom_window_ms`）；仅看 `requiredConfig` 的 Verifier 给出 `100%`，而盲评 Judge 准确识别出多余风险修改（`84.09%–86.36%`）。
- **`8_tiered_implicit_cf` 的表现：** 仅用 `62.3` 字符额外预算即取得最高的 **池外证据发现率（`48.0%`）** 与 **100% 技能/工具激活率**（其余臂 `0%–40%`）、**最少 LLM 交互轮次（`4.18` vs `4.61`）** 与 `97.73%` 裁决一致率；在注入热门 Hub、刷读、过期 `v1` 与负面反馈噪声的情况下，仍在 `N3_stale_superseded` 和 `N4_misleading_trap` 上保持 **100% 免疫**。

```bash
node --experimental-strip-types evals/associative-gnn/agent-problem-solving.ts --headlineOnly --base-url http://127.0.0.1:3425/v1 --api-key magpie --model auto/deepseek-v4-flash --concurrency 8 --out .benchmarks/results/nmg-associative-v4flash-20261128
```powershell
node --experimental-strip-types evals/associative-gnn/agent-problem-solving.ts --concurrency 4 --out .benchmarks/results/nmg-associative-agent-20261128
```

## 生产落地补充：三档配额背包与隐式协同过滤图（auto/deepseek-v4-flash + 盲评 Judge）

我们已将两项生产机制默认接入检索与服务主链路：

1. **三档配额与跨档去重（`tiered-associative-cues.ts`、`explicit-search-page.ts`、`portable-recall.ts`）：**
   - **Tier 1** 保护直接命中；**Tier 2** 保留规则邻接（`expand_search_neighbors`）；**Tier 3** 在页面预算 `>= 600` 字符时预留 `min(240, floor(chars * 0.18))` 字符，最多披露 2 条 `[assoc:<class>]` 线索，与 Tier 1/2 严格去重，并按「根因槽 + 动作槽」平衡、同一 `MemoryNode` / `inclusionGroup` 最多出 1 条。
   - `portableRecallGraph` 将披露的 `[assoc]` 线索 ID 纳入 `activeGraph.memoryIds`，保证按需 `nmg_get` 授权与使用记录闭环。
2. **推荐系统式隐式协同过滤图（`implicit-cf-graph.ts`、`sqlite-implicit-cf.ts`、`service.ts`）：**
   - 在独立非事实辅助表（`nmg_associative_cf_items`、`nmg_associative_cf_pairs`、`nmg_associative_cf_baskets`）中记录会话去重的 `co_get`、先读后写 `remember_closure` 以及 `recordFeedback` / `recordClaimOutcomes` 的 `helpful` / `contradicted` 信号，采用收缩正则与热门压制打分（`shrinkage = 2.5`、`hubAlpha = 0.75`），并在披露时受 `supersedes` / `contradicts` 符号冲突门控硬压制。

### 全量实测（`auto/deepseek-v4-flash`，792 局 + 792 次盲评 Judge）

通过 Magpie（`http://127.0.0.1:3425/v1`）对全部 `44` 个留出任务 × `9` 个实验臂 × `2` 组核心预算（`fixed_640` 与 `extra_260`）完成端到端实测，记录完整 Agent 回答、截断检测（`finish_reason === "length"`）、确定性 Verifier 与盲评 LLM Judge（`0–10` 分制）。792 局全部实现 **0 报错（`err = 0`）与 0 截断（`trunc = 0`）**。

| 预算 | 实验臂 | Verifier | Judge 通过率 | Judge 均分 | 一致率 | 池外发现率 | 技能激活率 | 额外字符 | LLM 轮次 | 总 Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `fixed_640` | `0_none` | 95.45% | 93.18% | 9.64 | 97.73% | 0.00% | 0.00% | 0.0 | 4.61 | 10,204 |
| `fixed_640` | `1_rule_1hop` | 97.73% | 95.45% | 9.75 | 97.73% | 28.00% | 0.00% | 47.5 | 4.61 | 10,785 |
| `fixed_640` | `3_full_state` | 97.73% | 86.36% | 9.50 | 88.64% | 32.00% | 20.00% | 91.2 | 4.43 | 11,165 |
| `fixed_640` | `5_post_read_expand` | 100.00% | 86.36% | 9.27 | 86.36% | 32.00% | 20.00% | 126.9 | 4.48 | 10,651 |
| `fixed_640` | `6_learned_policy` | 100.00% | 93.18% | 9.70 | 93.18% | 44.00% | 40.00% | 157.2 | 4.48 | 10,287 |
| `fixed_640` | `7_tiered_3slot_cold` | 97.73% | 86.36% | 9.41 | 88.64% | 24.00% | 0.00% | 65.7 | 4.55 | 11,623 |
| `fixed_640` | `8_tiered_implicit_cf` | 95.45% | 93.18% | 9.64 | 97.73% | 48.00% | 100.00% | 62.3 | 4.18 | 9,992 |
| `extra_260` | `0_none` | 95.45% | 93.18% | 9.64 | 97.73% | 0.00% | 0.00% | 0.0 | 4.61 | 10,204 |
| `extra_260` | `1_rule_1hop` | 97.73% | 95.45% | 9.75 | 97.73% | 28.00% | 0.00% | 47.5 | 4.61 | 10,785 |
| `extra_260` | `3_full_state` | 97.73% | 86.36% | 9.36 | 88.64% | 28.00% | 20.00% | 75.4 | 4.43 | 10,293 |
| `extra_260` | `5_post_read_expand` | 100.00% | 84.09% | 9.20 | 84.09% | 28.00% | 20.00% | 124.1 | 4.48 | 10,408 |
| `extra_260` | `6_learned_policy` | 100.00% | 93.18% | 9.70 | 93.18% | 36.00% | 20.00% | 138.6 | 4.48 | 9,818 |
| `extra_260` | `7_tiered_3slot_cold` | 95.45% | 86.36% | 9.30 | 90.91% | 24.00% | 0.00% | 65.7 | 4.55 | 11,711 |
| `extra_260` | `8_tiered_implicit_cf` | 95.45% | 93.18% | 9.61 | 97.73% | 48.00% | 100.00% | 62.3 | 4.18 | 10,252 |

Verifier 与盲评 Judge 对比的核心发现：

- **盲评 Judge 暴露的过改风险：** 在 `C3_post_read_natural_discovery` 上，`3_full_state` 和 `5_post_read_expand` 误披露了不相关的 `C2` 交互手册，导致模型在正确配置外多改了无关配置键（如 `stripe_offset_index_mode`、`anti_replay_bloom_window_ms`）；仅看 `requiredConfig` 的 Verifier 给出 `100%`，而盲评 Judge 准确识别出多余风险修改（`84.09%–86.36%`）。
- **`8_tiered_implicit_cf` 的表现：** 仅用 `62.3` 字符额外预算即取得最高的 **池外证据发现率（`48.0%`）** 与 **100% 技能/工具激活率**（其余臂 `0%–40%`）、**最少 LLM 交互轮次（`4.18` vs `4.61`）** 与 `97.73%` 裁决一致率；在注入热门 Hub、刷读、过期 `v1` 与负面反馈噪声的情况下，仍在 `N3_stale_superseded` 和 `N4_misleading_trap` 上保持 **100% 免疫**。

```bash
node --experimental-strip-types evals/associative-gnn/agent-problem-solving.ts --headlineOnly --base-url http://127.0.0.1:3425/v1 --api-key magpie --model auto/deepseek-v4-flash --concurrency 8 --out .benchmarks/results/nmg-associative-v4flash-20261128
```
