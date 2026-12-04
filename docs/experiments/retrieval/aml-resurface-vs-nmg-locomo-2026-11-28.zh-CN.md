# LoCoMo 检索标尺同场对比：Resurface（`01_lilysttail`）vs NMG HTTP（`@20` 与 `@100`）

[English](aml-resurface-vs-nmg-locomo-2026-11-28.md) · [术语](aml-resurface-vs-nmg-locomo-2026-11-28.terms.yaml)

在 `locomo10.json` 全部 10 段对话（`5,882` 轮、`1,528` 道含有效证据的 Cat 1–4 问题；已剔除 `8` 道引用缺失证据标签的题目）上，采用完全一致的 `/add` 分块（每批 `<= 20` 条消息且 `<= 2,000` 词）与完全一致的本地 CUDA `BAAI/bge-m3`（`1024d`）向量服务，**NMG 混合基线（`nmg_hybrid_base`）**在 `@20` 与 `@100` 全部检索指标上均显著领先 **Resurface（`01_lilysttail__aml-textual-memory`，`RECALL_PATHS=keyword,dense`、`NEIGHBOUR_CANDIDATES=1`）**：**`EvidenceRecall@20` `79.79%` vs `67.44%`（`+12.35pt`，配对 W/L/T = `286/40/1202`）**、**`AllEvidence@20` `73.76%` vs `61.13%`（`+12.63pt`，配对 W/L/T = `216/23/1289`）**、**`EvidenceRecall@100` `92.41%` vs `86.77%`（`+5.64pt`，配对 W/L/T = `173/25/1330`）**、**`AllEvidence@100` `87.63%` vs `80.24%`（`+7.39pt`，配对 W/L/T = `130/17/1381`）**，且全量入库耗时缩短近一半（`63.8s` vs `117.5s`）。

## 评测协议与公平性对齐

1. **统一语料与有效集：** 使用 `locomo10.json`（`conv-26`..`conv-50` 共 10 段对话），排除 Cat 5 对抗题及 `8` 道缺失 `dia_id` 的题目，保留 `1,528` 题（`Cat 1` 多跳 `279`、`Cat 2` 时序 `320`、`Cat 3` 开放推理 `89`、`Cat 4` 单跳事实 `840`）。
2. **统一入库与向量模型：** 双方均接收相同的 `POST /add` 载荷（`role`、`content`、毫秒级 `timestamp`），并连接同一本地 CUDA `BAAI/bge-m3`（`1024d`）离线服务（`HF_HUB_OFFLINE=1`）。
3. **五组对比臂（[aml-locomo-head-to-head.py](../../../evals/associative-gnn/aml-locomo-head-to-head.py)）：**
   - `resurface_lexical` / `resurface_hybrid`：`01_lilysttail__aml-textual-memory`（`app.main:app`、`NEIGHBOUR_CANDIDATES=1`、`RERANK_ENABLED=0`、`DASHSCOPE_DIM=1024`）。
   - `nmg_lexical`：纯词法 NMG HTTP（`preprocessMessages: true`）。
   - `nmg_hybrid_base`：默认混合检索 NMG HTTP（`preprocessMessages: true`、`associativeTail: false`）。
   - `nmg_hybrid_3tier`：开启单轮 HTTP 跨会话尾槽（`associativeTail: true`，在 `HttpMemoryService.appendCrossSessionTail` 中为 `@20` 预留 `2` 槽、为 `@100` 预留 `4` 槽）。
4. **范围说明：** 按用户要求跳过 QA 阶段，仅评测检索召回标尺。

## 全量检索对比结果（`n = 1,528` 题）

| 截断 | 对比臂 | Hit Rate | Evidence Recall | All-Evidence | MRR | 平均字符数 | 延迟 (ms) | 入库 (s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `@20` | `resurface_lexical` | 71.34% | 64.94% | 59.49% | 0.5261 | 3,310.5 | 24.50 | 8.5 |
| `@20` | **`nmg_lexical`** | **76.64%** | **70.13%** | **64.40%** | **0.6383** | 3,435.4 | **19.95** | 9.8 |
| `@20` | `resurface_hybrid` | 74.54% | 67.44% | 61.13% | 0.5090 | 2,980.3 | 116.64 | 117.5 |
| `@20` | **`nmg_hybrid_base`** | **86.45%** | **79.79%** | **73.76%** | 0.6149 | 3,202.9 | **87.40** | **63.8** |
| `@20` | `nmg_hybrid_3tier` | 85.08% | 78.21% | 72.12% | **0.6240** | 3,144.1 | 154.74 | 68.4 |
| `@100` | `resurface_lexical` | 82.40% | 75.65% | 68.98% | 0.3542 | 13,994.4 | **28.21** | 8.5 |
| `@100` | **`nmg_lexical`** | **87.57%** | **81.93%** | **75.98%** | **0.5617** | 14,816.6 | 31.10 | 9.8 |
| `@100` | `resurface_hybrid` | 92.34% | 86.77% | 80.24% | 0.3134 | 14,370.4 | **35.91** | 117.5 |
| `@100` | **`nmg_hybrid_base`** | **96.14%** | **92.41%** | **87.63%** | **0.5554** | 15,065.2 | 112.46 | **63.8** |
| `@100` | `nmg_hybrid_3tier` | 96.14% | 92.36% | 87.43% | 0.5554 | 15,025.9 | 158.92 | 68.4 |

## 分题型证据召回率（`@20` / `@100`）

| 对比臂 | Cat 1（多跳, n=279） | Cat 2（时序, n=320） | Cat 3（开放推理, n=89） | Cat 4（单跳事实, n=840） |
| --- | ---: | ---: | ---: | ---: |
| `resurface_lexical` | 35.36% / 49.23% | 74.87% / 85.60% | 35.51% / 47.62% | 74.11% / 83.61% |
| `nmg_lexical` | 46.67% / 64.37% | 77.84% / 88.54% | 37.53% / 52.17% | 78.43% / 88.39% |
| `resurface_hybrid` | 38.83% / 68.06% | 78.62% / 91.87% | 36.06% / 60.39% | 76.01% / 93.83% |
| **`nmg_hybrid_base`** | **53.80% / 81.99%** | **84.58% / 94.40%** | **48.42% / 71.59%** | **89.92% / 97.32%** |
| `nmg_hybrid_3tier` | 52.81% / 81.79% | 83.02% / 94.40% | 48.33% / 71.25% | 87.98% / 97.32% |

## 核心结论与架构取舍

1. **无重排前提下的全面领先：** 双方均关闭外部重排（`RERANK_ENABLED=0`）时，`nmg_hybrid_base` 在 `@20` 多跳题（`Cat 1`：`53.80%` vs `38.83%`，`+14.97pt`）与单跳事实题（`Cat 4`：`89.92%` vs `76.01%`，`+13.91pt`）均大幅领先，且 `@100` MRR 领先 `+0.2420`（`0.5554` vs `0.3134`）。
2. **`associativeTail` 在静态单轮 HTTP `data[]` 中保持 `default: false`：** 强行在静态 `POST /search` `data[]` 末尾替换第 `19–20` 名（`nmg_hybrid_3tier`）在单轮无交互场景下得失比为 `7` 胜 `43` 负（`ev_rec@20`：`78.21%` vs `79.79%`），因为单轮 `data[]` 缺少 `nmg_get` 交互与在线隐式协同过滤反馈；联想三档背包更适合放在 Agent Surface（`[assoc]`），静态 HTTP 默认继续保留校准完整的 `nmg_hybrid_base`。
3. **写策略误杀修复：** 评测暴露了 [write-policy.ts](../../../src/engine/write-policy.ts) 将对话陈述句 `"I don't remember..."`（`conv-48`）误判为拒绝记忆指令的问题，已通过主语否定后行断言与 `writeSource: "import"` 免除意图过滤（密钥扫描仍无条件生效）修复。
