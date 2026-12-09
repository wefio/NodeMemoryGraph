# Lucene 式查询期 `avgdl` 归一化消除 `483/483` 写放大实验报告

[English](query-time-postings-write-amplification-2026-12-07.md) · **简体中文**

## 1. 根因精准定位

针对 [scorecard-unified-tensor-2026-12-06.zh-CN.md](scorecard-unified-tensor-2026-12-06.zh-CN.md) 中记录的“一次词频编辑修改 482/483 行、全量重建耗时 22.4 ms”现象，核查 [tensor_operators.py](../../../evals/retrieval/scorecard-study/tensor_operators.py#L110-L138) 后确认：

1. `idf` 原本已经在 `Content.weights(ids)` 中按查询期现算。
2. 引发整表写放大的真正根因，是将依赖全库均长 `avgdl = self.length.mean()` 的文档长度归一化

$$\text{norm}_i = 1 - B + B \cdot \frac{\text{length}_i}{\text{avgdl}}$$

提前乘进并饱和写入了全库 `self.tf`、`self.x`、`self.turn_content` 与 `self.neighbors` 稀疏矩阵。因此只要单条文档词频变化 +1、`avgdl` 改变，全库所有非空行均同时失效（在 `['longmemeval', 'lme_577d4d32']` 上为 `483 / 483` 行；30 库平均受影响比例 `99.97%`）。

---

## 2. Lucene 式查期归一化索引（`QueryTimePostingsIndex`）

在 [write_amplification_study.py](../../../evals/retrieval/ranking-study/write_amplification_study.py) 与单元测试 [test_write_amplification.py](../../../evals/retrieval/ranking-study/test_write_amplification.py) 中实现如下解耦：

- **索引持久化状态**：仅保存原始词频倒排（`postings_docs` / `csc`）、文档长度向量 `lengths`、文档频次向量 `df`、标量总词数 `total_length` 与 `turn` 图邻接，不再物化预归一化 `tf`、`x`、`turn_content` 与 `neighbors`。
- **单文档写入**：`edit_term_count` 仅改动 **`1` 条文档**（复杂度 $O(|\text{terms}(d)|)$，零全表失效）。
- **查询期现算**：仅对匹配的 `|Q|` 个查询词列及其相邻图边实时计算 `norm(avgdl)`、BM25 饱和与全部 4 路邻域交互（`pooled`、`pairMean1`、`termMax1`、`pairMax1`）。

全量数据：[query-time-postings-write-amplification-2026-12-07.json](query-time-postings-write-amplification-2026-12-07.json)。

---

## 3. 全量实测对比（151 存储库、2,639 查询）

### 3.1 483 条记录库精确复现（`['longmemeval', 'lme_577d4d32']`）

| 指标 | 原 `Content`（预烘 `avgdl`） | `QueryTimePostingsIndex` | 对比结论 |
| :--- | ---: | ---: | :--- |
| 单次词频编辑受影响文档行数 | **483 / 483**（`tf` 与 `x`） | **1 / 483** | 写放大降至 **`1/483`** |
| 单次编辑 / 重建耗时 | `21.233 ms` | **`0.0049 ms`** | 提速 **`> 4,300×`** |
| 改写后与全量重算最大误差（Direct / Neighbor） | 真值基准 | **`2.78e-17` / `2.78e-17`** | 机器精度完全一致 |

### 3.2 151 库 / 2,639 题全量汇总

| 指标 | 原 `Content` | `QueryTimePostingsIndex` | 备注 |
| :--- | ---: | ---: | :--- |
| 单次编辑行失效比例（30 库均值） | `99.97%` | **`0.192%`**（恒为 1 行） | 彻底消除 $O(N)$ 级联更新 |
| 单次编辑延迟（mean / P50 / P95） | `19.41 ms` 重建（151 库均值） | **`0.0057 / 0.0052 / 0.0096 ms`** | P95 不足 `10 µs` |
| 单库均值稀疏内存 | `4,614,026 B`（`4.40 MB`） | **`455,409 B`**（`0.43 MB`） | 内存降至 **`1/10.1`** |
| 建库耗时（mean / P50 / P95） | `19.41 / 20.06 / 27.47 ms` | **`12.31 / 13.50 / 17.20 ms`** | 建库提速 `1.58×` |
| 查询 Direct 打分 P50 / P95 | `0.0235 / 0.0592 ms` | `0.0689 / 0.1706 ms` | P50 增量 `+0.045 ms` |
| 查询 Direct + 4 路邻域 P50 / P95 | `0.0738 / 0.1934 ms` | `0.1451 / 0.2882 ms` | P50 增量 `+0.071 ms` |
| 全量 2,639 题最大数值误差 | — | **`1.11e-16` / `1.11e-16`** | Direct 与 Neighbor 均零损失 |

### 3.3 短暂冻结 `avgdl_0` 对照（前 20 库）

当在段内短暂冻结初始 `avgdl_0`、仅单行更新时，经历 `1 / 10 / 50` 次词频编辑后的得分最大绝对漂移均值分别为 `0.00020 / 0.00189 / 0.00956`，Top-20 集合重合度保持 `1.0000 / 0.9967 / 0.9792`。而直接采用 `QueryTimePostingsIndex` 查期归一化，可在仅增加 `+0.045–0.071 ms` 查询 P50 的代价下，同时实现 **`1` 行零写放大、`1.11e-16` 零误差与 `10.1×` 内存压缩**。
