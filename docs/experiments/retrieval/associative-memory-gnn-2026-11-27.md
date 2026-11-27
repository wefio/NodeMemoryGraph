# Associative Activation and Memory GNN Evaluation, 2026-11-27

[中文](associative-memory-gnn-2026-11-27.zh-CN.md) · [Terms used](associative-memory-gnn-2026-11-27.terms.yaml)

## Result

Under matched storage, zero extra LLM calls, and bounded disclosure (`limit=6`, `maxTokens=650`), composable [associative activation](../../design/associative-activation.md) operators raise held-out multi-hop resolution on structured operational graphs from `0.1667` first-try success (`M0:default-search`) to `0.5625` (`M1:world-info-recursive`), `0.6667` (`M2:weighted-spreading`, `M3a:stateful-cmr`), and `1.0000` (`M4b:gnn-gat-trained`), while preserving zero-shot generalization after 100% graph growth. On noisy heuristic co-token graphs built from real `LongMemEval` conversational sessions, `M0:default-search` retains higher multi-evidence coverage (`0.4278`) and recall (`0.90` vs `0.70` for `M4b`), confirming that associative recipes must stay opt-in per [the decision record](../../decisions/implemented/2026-11-27-associative-memory-gnn-experimental-operators.md).

## Held-out structured world comparison

Split: `12` training worlds (`72` counterfactual training samples, `24` epochs, training loss `1.2837 -> 0.4126`), `8` held-out unseen worlds (`48` tasks across non-similar bridge, conjunctive synergy, skill/tool disclosure, active-exception suppression, hub/cycle resistance, and procedural constraint archetypes).

| Arm | First-try | Resolved | Non-sim recall | Conjunctive win | Skill/Tool | Exc/Stale leak | Irrel rate | Extra steps | p50 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `M0:default-search` | 0.1667 | 0.5000 | 0.4167 | 0.0000 | 0.7500 | 0.1667 | 0.2333 | 1.1667 | 1.686 |
| `M1:world-info-recursive` | 0.5625 | 0.8125 | 0.8542 | 0.6250 | 0.9792 | 0.1667 | 0.2396 | 0.4583 | 3.143 |
| `M2:weighted-spreading` | 0.6667 | 0.8333 | 0.8333 | 1.0000 | 1.0000 | 0.1667 | 0.1111 | 0.3333 | 2.997 |
| `M3a:stateful-cmr` | 0.6667 | 0.8333 | 0.8333 | 1.0000 | 1.0000 | 0.1667 | 0.1111 | 0.3333 | 2.970 |
| `M4a:gnn-gat-untrained` | 0.6667 | 0.7083 | 0.8542 | 0.0000 | 0.8333 | 0.1667 | 0.2222 | 0.4583 | 3.253 |
| `M4b:gnn-gat-trained` | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.0000 | 0.1118 | 0.0000 | 3.193 |
| `M4c:ablate-no-edge-feat` | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.0000 | 0.1049 | 0.0000 | 3.319 |
| `M4d:ablate-no-reg-gate` | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.0000 | 0.1014 | 0.0000 | 3.287 |
| `Ref-HA:hierarchical-activation` | 0.1042 | 0.4583 | 0.3542 | 0.5000 | 0.5729 | 0.1667 | 0.4826 | 1.3333 | 3.211 |
| `Ref-MGR:mgr-greedy` | 0.0625 | 0.6667 | 0.1563 | 0.3750 | 0.6042 | 0.1667 | 0.2681 | 1.2708 | 3.210 |

- **Why legacy references lag:** `Ref-HA` operates over an un-topological candidate pool with global cross-attention (`irrelevantActivationRate: 0.4826`), while `Ref-MGR` follows a beam-1 greedy single walk that drops parallel conjunctive branches (`nonSimilarRecall: 0.1563`).
- **Session state footprint:** `M3a:stateful-cmr` keeps bounded per-session state at `647` bytes across single-turn worlds.

## Post-growth, sequential experience, and real corpus

### Zero-shot post-growth generalization (`+100%` new subgraph, `48` tasks)

Adding a fresh `100%` parallel subgraph (`_g2`) into each held-out store with frozen parameters yields zero-shot generalization:

- `M0:default-search`: first-try `0.1667`, non-similar recall `0.4167`, exception leak `0.1667`.
- `M1:world-info-recursive`: first-try `0.3542`, conjunctive `1.0000`, skill/tool `0.9167`, irrelevant rate `0.1875`.
- `M2:weighted-spreading` and `M3a:stateful-cmr`: first-try `0.2917`, resolved `0.8333`, skill/tool `1.0000`, irrelevant rate `0.0556`.
- `M4a:gnn-gat-untrained` vs `M4b:gnn-gat-trained`: `0.2083 -> 1.0000` first-try, `0.4583 -> 1.0000` non-similar recall, `0.1667 -> 0.0000` exception leak, `0.2153 -> 0.0000` irrelevant rate (`4.373 ms` p50).

### Sequential experience and plasticity (`32` episodes, unseen query)

After three training episodes per held-out world, an unseen lexical-gap query (`ERR_<DOMAIN>_91 incident triage`) tests whether accumulated experience bridges `symptom -> bridge -> activeProc -> skillCard -> safeTool` without misleading decoy reinforcement:

| Arm | Unseen first-try | Avg steps | Misleading rate | End state (bytes) |
| --- | ---: | ---: | ---: | ---: |
| `M0:default-search` | 0.0000 | 2.7500 | 0.3333 | 0 |
| `M1:world-info-sticky` | 0.0000 | 2.0313 | 0.3542 | 1086 |
| `M3a:cmr-static` | 0.0000 | 2.2188 | 0.0833 | 1086 |
| `M3b:cmr-hebbian-ungated` | 0.1250 | 2.0625 | 0.0833 | 1470 |
| `M3c:cmr-rw-verified` | 0.2500 | 1.9688 | 0.0000 | 1398 |
| `M4e:gnn-trained-plus-rw` | 1.0000 | 1.0000 | 0.0000 | 1326 |

Outcome-verified Rescorla-Wagner LTP/LTD (`M3c`) doubles unseen deterministic success over ungated Hebbian (`M3b`, `0.2500` vs `0.1250`) while suppressing misleading distractor propagation from `0.0833` to `0.0000`.

### Real conversational slice (`LongMemEval`, `10` cases)

On natural conversational timelines connected via sequential + co-token edges (`real-corpus-slice.ts`):

| Arm | Cases | Answer session recall@8 | Multi-evidence coverage | p50 (ms) |
| --- | ---: | ---: | ---: | ---: |
| `M0:default-search` | 10 | 0.9000 | 0.4278 | 1.723 |
| `M1:world-info-recursive` | 10 | 0.9000 | 0.3444 | 5.710 |
| `M2:weighted-spreading` | 10 | 0.9000 | 0.2111 | 4.193 |
| `M3a:stateful-cmr` | 10 | 0.9000 | 0.2111 | 3.949 |
| `M4b:gnn-gat-trained` | 10 | 0.7000 | 0.1417 | 8.293 |

Heuristic co-token graphs contain dense off-topic edges where structured-domain GAT weights drop OOD recall (`0.90 -> 0.70`), directly preventing premature replacement of `DEFAULT_ENGINE_SEARCH_GRAPH`.

## Attribution and reproduction

- **Algorithmic effect:** Multi-hop recursive expansion (`M1`), hub degree normalization plus `ActiveGraphBudget` (`M2`), and CMR statefulness (`M3a`) cut irrelevant propagation from `0.2396` (`M1`) to `0.1111` (`M2`/`M3a`) and raise conjunctive wins from `0.0000` (`M0`) to `1.0000` with zero learned weights.
- **Learning effect:** On frozen held-out tasks, counterfactual GAT supervision separates `M4a` (`0.6667` first-try, `0.1667` exception leak, `0.0000` conjunctive win) from `M4b` (`1.0000` first-try, `0.0000` leak, `1.0000` conjunctive win). On sequential unseen queries, Rescorla-Wagner error gating eliminates misleading plasticity (`0.0833 -> 0.0000`).
- **Engineering effect:** Lowering `extract_associative_subgraph` onto SQLite `project_memories_with_topology` preserves exact parity with portable scan (`sqliteVsPortableParity: true`) while trimming median latency from `4.513 ms` to `3.485 ms`; shared `ComputeMemoCache` prefixes across four recipes record `12` cache hits with `7` executed nodes.

```powershell
node --experimental-strip-types evals/associative-gnn/run.ts --out docs/experiments/retrieval/artifacts/associative-memory-gnn-2026-11-27/report.json
```

Raw machine-readable output: [benchmark report](artifacts/associative-memory-gnn-2026-11-27/report.json).
