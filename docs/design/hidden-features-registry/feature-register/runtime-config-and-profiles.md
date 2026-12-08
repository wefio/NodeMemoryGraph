# Runtime configuration and scheduling profiles

[简体中文](runtime-config-and-profiles.zh-CN.md) · [Terms](runtime-config-and-profiles.terms.yaml)

**Related:** [Feature register](../feature-register.md)

## Registered options

| Feature | Gate / option | Default | Meaning | Owner | Status |
| --- | --- | --- | --- | --- | --- |
| Shared L1 capability & policy config | `NMG_CONFIG_PATH`, `<dataDir>/nmg.config.json`, or Onlion `NMG_CAPABILITY_CONFIG` JSON | optional (L0 defaults) | Graph recipe and parameter bindings, `allowedAlgorithmicVariants` policy and result identity | `src/integration/runtime-config.ts`; [compute engine](../../unified-architecture/compute-engine.md) | implemented |
| Unified search execution and rollback | `memory.search` recipes `unified-search-shortlist-v1`, `unified-search-snapshot-v1`, `legacy-engine-search-v1`; `memory.candidate_rerank` recipe `smooth-static-mean-curve-v1` | SQLite snapshot default | SQLite snapshot can evaluate before truncation; legacy rollback and mean-curve ordering are selectable | [decision](../../../decisions/implemented/2026-12-08-unified-retrieval-execution.md) | implemented |
| Unified runtime scheduling | `NMG_RUNTIME_PROFILE` or `runtime.profile` in layered configuration | `balanced` | Profile, placement objective and capacity, background admission and CPU allowance | `src/core/runtime/scheduler.ts`; [runtime policy](../../unified-architecture/compute-engine.md#runtime-policy-and-resource-ownership) | implemented |
| Backend optimization delegation | `NMG_OPTIMIZATION_BACKEND` or `optimization.*` (`backend`, `enableRegionLowering`, `enableLinearFusion`, `enableSyncKernel`, `costRatioThreshold`) | `auto` / enabled / `1.0` | Selects SQLite, portable, or JS/V8 lowering policies and cost-ratio threshold across L0/L1/L2 without altering `resultIdentityHash` | `src/core/compute-lowering.ts`; `src/core/capability-config.ts`; [backend delegation](../../unified-architecture/compute-engine.md#backend-optimization-delegation-and-lowering) | implemented |
| Experimental associative search recipes | `bindings["memory.search"].recipeId` in `NMG_NAMED_RECIPES` (`associative-world-info-v1`, `associative-spreading-v1`, `associative-cmr-stateful-v1`, `associative-gnn-gat-v1`, `associative-tavern-residual-v1`, `associative-outlet-slotted-v1`) | opt-in (`DEFAULT_ENGINE_SEARCH_GRAPH` unchanged) | Composable recursive World Info, weighted spreading, CMR drift, Lab GAT, priority-protected residual budget, and slotted `[assoc:<class>]` cue outlet variants | `src/core/memory/associative-activation.ts`; `src/lab/associative-gnn.ts`; `src/integration/runtime-config.ts` | experimental |
| Packed document vectors | `NMG_EMBED_DOCUMENT_ENCODING=base64` | negotiated or numeric | Request packed Float32 documents from a compatible endpoint | [Shared embedding client](../../online-embeddings.md#local-response-format-negotiation) | opt-in |
| Local BGE precision and token grouping | `--dtype`, `--max-padded-tokens`, `BGE_MAX_PADDED_TOKENS` | float32, 0 | CUDA float16 and padded-token budget for model microbatches | [Local benchmark provider](../../../../evals/omnimemeval/README.md#integration-boundary) | opt-in |
