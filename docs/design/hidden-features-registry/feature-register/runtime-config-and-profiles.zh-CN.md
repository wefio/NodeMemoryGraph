# 运行时配置与调度策略档位

[English](runtime-config-and-profiles.md) · [使用的术语](runtime-config-and-profiles.terms.yaml)

**Related:** [功能注册表](../feature-register.zh-CN.md)

## 已注册选项

| 功能 | Gate／选项 | 默认值 | 含义 | owner | 状态 |
| --- | --- | --- | --- | --- | --- |
| HTTP 过载保护 | `maxInFlightRequests` / `NMG_HTTP_MAX_IN_FLIGHT_REQUESTS` 和 `egressBytesPerSecond` / `NMG_HTTP_EGRESS_BYTES_PER_SECOND`，可选 `egressBurstBytes` / `NMG_HTTP_EGRESS_BURST_BYTES` | 均关闭 | 每个监听器独立限制在途请求和搜索响应字节数。[配置](../../../../onlion/README.zh-CN.md#http-过载保护) | [HTTP 准入](../../../../src/host/http/http-overload.ts) | 已实现（`503`、`Retry-After` 和 `shed` 汇总计数） |
| HTTP 租户限额 | `tenantPolicer` | 关闭 | 租户可设 `tenantRpm` 或 `tenantRps`，用户可设 `userRpm` 或 `userRps`。令牌桶初始满载，容量默认为相应周期的配额，可用 `tenantBurst` 或 `userBurst` 指定。`embeddingTokensPerWindow` 限制最近 `embeddingWindowMs`（默认 60,000 毫秒）内的用量，`embeddingTokensPerDay` 在 UTC 零点重置。 | [独立模块](../../../../src/host/http/tenant-policer.ts) · [HTTP 配置](../../../../src/host/http/local-memory-http-config.ts) | 已实现（在 `/add`、`/search`、`/delete` 返回 `429` + `Retry-After`，`/admin/status` 输出快照） |
| 共享 L1 能力与策略 | `NMG_CONFIG_PATH`、`<dataDir>/nmg.config.json` 或 Onlion `NMG_CAPABILITY_CONFIG` JSON | 可选（使用 L0 默认） | 图配方及参数绑定、`allowedAlgorithmicVariants` 策略和结果身份 | `src/config/runtime-config.ts`，[统一记忆计算引擎](../../unified-architecture/compute-engine.zh-CN.md) | 已实现 |
| 统一检索执行及回退 | `memory.search` 配方 `unified-search-shortlist-v1`、`unified-search-snapshot-v1`、`legacy-engine-search-v1`；`memory.candidate_rerank` 配方 `smooth-static-mean-curve-v1` | 默认 SQLite 快照 | SQLite 快照可在截断前评价，可选择旧路径回退及曲线均值排序 | [决策](../../../decisions/implemented/2026-12-08-unified-retrieval-execution.zh-CN.md) | 已实现 |
| QKV 检索 | `memory.search` (`unified-cached-exact-v1`, `unified-row-memo-v1`, `unified-search-mmr-v1`), `memory.candidate_rerank` (`converged-bounded-v1`, `converged-columns-v1`, `converged-floor-v1`, `structure-router-v1`, `late-needs-v1`, `ppr-after-v1`, `ppr-session-v1`, `ppr-day-v1`, `ppr-reference-v1`, `ppr-multi-v1`, `ppr-offset-v1`, `ppr-anchor-v1`, `late-turn-v1`, `late-relation-v1`, `late-project-v1`, `rrf-residual-v1`, `entropy-v1`, `match-ppr-v1`, `match-heat-v1`, `offset-heat-v1`, `final-heat-v1`) | 可选 | 精确缓存、剪枝和替代读出 | `src/config/runtime-config.ts` | 已实现 |
| 实时检索响应与读出 | `memory.search` 绑定通道、预算及物理方案，`memory.candidate_rerank` 绑定倍率混合、分组 RankNorm、TensorIDF 及偏移 | 全候选 SQLite 快照及紧凑词项 | 配方及回退见[执行决策](../../../decisions/implemented/2026-12-08-live-retrieval-operators.zh-CN.md) | `src/config/runtime-config.ts` | 已实现 |
| 统一运行时调度 | `NMG_RUNTIME_PROFILE` 或三级配置中的 `runtime.profile` | `balanced` | 负载档位、放置目标和容量、后台准入和 CPU 额度 | `src/compute/runtime/scheduler.ts`，[运行策略](../../unified-architecture/compute-engine.zh-CN.md#运行策略与资源所有权) | 已实现 |
| 后端优化委托策略 | `NMG_OPTIMIZATION_BACKEND`、`NMG_NATIVE_TOPOLOGY_MIN_ROWS`、`NMG_PHYSICAL_ORDER_MIN_ROWS` 或三级配置中的 `optimization.*`（`backend`、`enableRegionLowering`、`enableLinearFusion`、`enableSyncKernel`、`costRatioThreshold`、`nativeTopologyMinRows`、`physicalOrderMinRows`） | `auto` / 开启 / `1.0` / `0`（按核数自动） / `2048` | 跨 L0/L1/L2 选择 SQLite、portable 或 JS/V8 下推与融合开关、成本阈值及宿主自适应行数阈值，不影响 `resultIdentityHash` | `src/compute/compute-lowering.ts`、`src/config/capability-config.ts`、`src/config/parameter-config.ts`，[后端优化委托](../../unified-architecture/compute-engine.zh-CN.md#后端优化委托与降级转换) | 已实现 |
| 实验性联想检索配方 | `NMG_NAMED_RECIPES` 中的 `bindings["memory.search"].recipeId`（`associative-world-info-v1`、`associative-spreading-v1`、`associative-cmr-stateful-v1`、`associative-gnn-gat-v1`、`associative-tavern-residual-v1`、`associative-outlet-slotted-v1`） | 显式启用（不改变 `DEFAULT_ENGINE_SEARCH_GRAPH`） | 可组合的世界书递归触发、加权扩散、CMR 状态漂移、Lab GAT、主检索保护残余预算与分槽 `[assoc:<class>]` 线索出口变体 | `src/engine/operators/associative-activation.ts`、`src/lab/associative-gnn.ts`、`src/config/runtime-config.ts` | 实验阶段 |
| 紧凑文档向量 | `NMG_EMBED_DOCUMENT_ENCODING=base64` | 协商或数字数组 | 从兼容端点请求紧凑 Float32 文档向量 | [共享 Embedding 客户端](../../online-embeddings.zh-CN.md#本地响应格式协商) | 可选 |
| 本地 BGE 精度与 token 组批 | `--dtype`、`--max-padded-tokens`、`BGE_MAX_PADDED_TOKENS` | float32、0 | CUDA 半精度及模型微批的填充 token 预算 | [本地评测提供方](../../../../evals/omnimemeval/README.zh-CN.md#集成边界) | 可选 |
