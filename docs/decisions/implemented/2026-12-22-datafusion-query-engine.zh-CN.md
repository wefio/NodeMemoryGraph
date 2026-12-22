# DataFusion 查询引擎集成

[English](2026-12-22-datafusion-query-engine.md) | [简体中文](2026-12-22-datafusion-query-engine.zh-CN.md) · [Terms](2026-12-22-datafusion-query-engine.terms.yaml)

**Status:** implemented
**Approved:** explicit

## 问题

单线程 TypeScript 执行稠密向量扫描与会话窗口计算，迫使 NMG 手写并长期维护投影裁剪、谓词下推、窗口与并行 Top-K 设施。在 50k–200k 记忆规模（1024 维 FP32）下，精确扫描与多信号窗口查询需要多核列式执行能力，同时不能牺牲 ACID 存储保证、算法实验效率或内存上限可控性。

## 决策

采用四层混合架构，通过极薄 Rust N-API 原生包（`native/nmg-datafusion/`）引入 **Apache DataFusion 56.0.0** 作为可选嵌入式查询引擎：

1. **向量适配器能力声明（`src/providers/embedding-providers/types.ts`）**：`EmbeddingClient` 新增可选字段 `mrlPrefixDim?: number`（支持通过 `NMG_EMBED_MRL_PREFIX_DIM` 配置）。存储层与 DataFusion 仅读取该元数据字段，不感知任何模型名称。
2. **权威存储层（SQLite）**：继续负责 ACID 事务、WAL、单调事务版本号（`nmg_df_revision`）、真实 `nmg_memory_fts`（`-bm25()` + `LIMIT K`）以及显式遗忘真相源。
3. **外层编排与运行时（`src/compute/datafusion-backend.ts`、`src/compute/datafusion-search-bridge.ts`）**：负责准入并发控制（`DataFusionAdmissionGate`）、`AbortSignal` 取消传播、一等 `SearchSnapshot` 对象、可选双轨切换（`off` / `shadow` / `primary`）与带 telemetry 的整段静默回退，以及后端 `SelectionState` 贪心选择。
4. **内层查询引擎（`native/nmg-datafusion/`）**：通过 `napi-rs` 直接将 DataFusion 的 `LogicalPlanBuilder` 与 `Expr` 暴露给 TypeScript —— **不引入自定义 JSON IR、不拼接 SQL 字符串、本阶段不改动 `compute-lowering.ts`**。

### TS `LogicalPlanBuilder` / `Expr` API 白名单

| 类别 | 已暴露原语 |
|---|---|
| 表达式 | `dfCol`、`dfLitF64`、`dfLitI64`、`dfLitI32`、`dfLitStr`、`dfLitBool`、四则运算、`pow`、`exp`、`log`、`sqrt`、`abs`、比较、布尔、`dfWhen`、`dfCoalesce`、`fillNull`、`cast`、`clip`、`alias` |
| 聚合与窗口 | `dfAgg`（`max`、`min`、`sum`、`avg`、`count`）、`dfWindow`（`lag`、`lead`、`max`、`min`、`sum`、`avg`，支持 `partitionBy`、`orderBy` 与可选 `ROWS` / `RANGE BETWEEN`） |
| 关系计划算子 | `filter`、`withColumn`、`select`、`join`（`inner`、`left`、`right`、`semi`、`anti`）、`groupBy`、`sort`、`limit`、`explain`、`collect` |
| 物理原语 | `dfVecDot`、`dfVecDotBatch`、`batchVectorTopK`、稀疏 `dfFtsScatter(slots, scores)` |

### 混合架构三条第一性原理不变量

1. **排序与 4 KB 重向量解耦**：Growing 增量仅在写入时按受影响分区有序归并进规范 `batches: Arc<Vec<RecordBatch>>`（未改动分区共享 `Arc`），并且先执行列 `project` 再执行 `filter_visible`，确保有墓碑时纯窗口查询不拷贝向量列。
2. **大载荷单所有权生命周期**：冷启动采用 4,096 行分批流式注入（`beginLoad` / `appendLoadChunk` / `finishLoad`）并带 `O(1)` 非重叠有序块快路径；`maxRetainedRevisions` 默认为 `2`；每个 `NmgEngine` 共享一份 `Arc<RuntimeEnv>`（`FairSpillPool` + `DiskManager`）；增量 `compact()` 默认每次最多压实 4 个分区并立即释放旧快照引用。
3. **规约完成后再跨 FFI**：`batchVectorTopK` 在 Rust 侧直接完成每查询 Top-K 堆规约（仅回传 `Q × K` 行，内置便携运行时分发 AVX2+FMA 与 4 查询寄存器分块 `dot4_f32`）；FTS5 词法命中以稀疏 `(slots, scores)` 双数组注入。

### 版本锁定与升级策略

`native/nmg-datafusion/Cargo.toml` 精确锁定 `datafusion = "=56.0.0"`、`default-features = false` 并提交 `Cargo.lock`。通过 `.github/workflows/native-datafusion.yml` 在 Linux、macOS（arm64/x64）与 Windows 上构建便携发布包（禁用 `target-cpu=native`）。后续每次升级 DataFusion 主版本必须重跑分层测试与 M3.5 基准矩阵。

## 考虑过的替代方案

1. **DuckDB 单引擎**：因与 DataFusion 执行层职责重合、1024 维向量扫描慢 10–23 倍、不支持向优化器注入自定义物理算子，且 `@duckdb/node-api` 逐 float 装箱写入开销过高而放弃。
2. **MLIR 自定义编译器**：抽象错位且引入沉重的 LLVM 构建与维护负担，远不如嵌入式 Arrow 查询引擎务实。
3. **自定义 JSON IR + Rust 翻译器 + `compute-lowering.ts` 下推规则**：直接暴露 `LogicalPlanBuilder` 从根上消除了容易膨胀成第二套 planner 的翻译层。
4. **Milvus 分布式形态**：对本地优先的单工作区引擎过于沉重，仅吸收其存储模式（`Sealed` + `Growing`、版本化删除位图、`revision` 保证与会话分区）。

## 后果

- 便携发布构建（`.node` 体积 `76.12 MB`，较默认特性 `146.8 MB` 下降 48%）通过全部 M3.5 门禁：
  - 5k W1/W3/W4 P50：`1.37 / 3.12 / 1.50 ms`；500 行 N-API 往返 P95：`0.43 ms`。
  - 50k W1/W3/W4 P50：`4.60 / 7.15 / 2.35 ms`；Growing `0% / 1% / 10% / 30%` 持平为 `7.25 / 7.35 / 7.07 / 7.23 ms`；1% 墓碑 W4：`2.45 ms`。
  - 200k W1/W3/W4 P95：`15.78 / 25.14 / 4.79 ms`；稳态 RSS `955.4 MB`，压实峰值 RSS `1,131.1 MB`（低于 `1,536 MB`）。
  - 50k `batchVectorTopK` 16 并发：`12.80 ms`（`1,250 QPS`，较独立扫描加速 `3.95×`）。
  - SQLite 50k Arrow 流式建段：`106.7 ms`（`node:sqlite` 行/BLOB 读取仍为 `950.0 ms`）。
  - 5 项 0 改 Rust 算法演练（指数时间衰减、±2 跳窗口、会话归一化、两段 Top-K join、`RANGE BETWEEN`）全部通过。
- `DataFusionDualTrackBridge` 默认保持 `off`，不改变现网检索默认行为，直到影子模式在真实流量上完成对拍。
- `FairSpillPool` 在跨查询共享池下真实生效，已验证 150k 全排序在 `24 MB` 限额下可完成本地溢盘。
- 50k × 1024d（`mrlPrefixDim = 256`，3 轮中位数）标定后更新 `src/compute/datafusion-backend.ts` 默认参数：
  - `batchThreshold = 4`（维持：`3` 为 `1.02×`，`4` 为 `1.38×`，`32` 达 `4.76×` / `1,312 QPS`）。
  - `maxConcurrent = 16`（由 `4` 调整：16 并发 W1 吞吐 `322 → 417 QPS` `+30%`、W3 `216 → 303 QPS` `+40%`，W3 16 并发 P95 `74.0 → 52.8 ms` `-29%`）。
  - 默认 `partitionCount` 上限 `8`（由 `16` 调整：单查 W1 最快 `5.24 ms`、W3 `8.66 ms`，且 16 并发 W3 P95 更优 `68.8 ms` vs `71.7 ms`）。

## 延后事项

- 基于 `mrlPrefixDim` 自动启用的融合单遍物理算子 `MrlScanExec`（针对 `N >= 50k` 带宽受限场景）。
- 双轨影子验证稳定后评估退役 `js_v8_fused`。
- 通过 Rust 直读 SQLite 或 mmap Arrow IPC 快照消除 50k SQLite JS 行/BLOB 读取耗时（`950 ms`）。
- 在 `search-batch.ts` 与 `search-compute-graph.ts` 中默认接入 `DataFusionDualTrackBridge`。
