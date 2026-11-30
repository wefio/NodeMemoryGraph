# Associative Activation and Memory GNN Evaluation, 2026-11-27

[中文](associative-memory-gnn-2026-11-27.zh-CN.md) · [Terms used](associative-memory-gnn-2026-11-27.terms.yaml)

## Result

Under matched storage, zero extra LLM calls, and bounded disclosure (`limit=6`, `maxTokens=650`), composable [associative activation](../../design/associative-activation.md) operators raise held-out multi-hop resolution on structured operational graphs from `0.1667` first-try success (`M0:default-search`) to `0.6042` (`M1:world-info-recursive`), `0.6667` (`M2:weighted-spreading`, `M3a:stateful-cmr`), and `1.0000` (`M4b:gnn-gat-trained`), while preserving zero-shot generalization after 100% graph growth. On `16` held-out real `LongMemEval` multi-session/knowledge-update cases, wiring `bge-small-en-v1.5` (`384d`) dense vectors doubles hybrid multi-evidence coverage (`0.3361 -> 0.6986`), and joint operational+conversational GAT training (`M4f`) eliminates single-domain GNN OOD degradation (`0.4128 -> 0.6986` coverage, `1.0000` Recall@8) per [the decision record](../../decisions/implemented/2026-11-27-associative-memory-gnn-experimental-operators.md).

## Held-out structured world comparison

Split: `12` training worlds (`72` counterfactual training samples, `24` epochs, loss `1.2749 -> 0.2762`), `8` held-out unseen worlds (`48` tasks across six archetypes).

| Arm | First-try | Resolved | Non-sim recall | Conjunctive win | Skill/Tool | Exc/Stale leak | Irrel rate | Extra steps | p50 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `M0:default-search` | 0.1667 | 0.5000 | 0.4167 | 0.0000 | 0.7500 | 0.1667 | 0.2333 | 1.1667 | 1.743 |
| `M1:world-info-recursive` | 0.6042 | 0.8333 | 0.8646 | 0.7500 | 0.9792 | 0.1667 | 0.2153 | 0.3958 | 3.174 |
| `M2:weighted-spreading` | 0.6667 | 0.8333 | 0.8333 | 1.0000 | 1.0000 | 0.1667 | 0.1111 | 0.3333 | 3.028 |
| `M3a:stateful-cmr` | 0.6667 | 0.8333 | 0.8333 | 1.0000 | 1.0000 | 0.1667 | 0.1111 | 0.3333 | 3.038 |
| `M4a:gnn-gat-untrained` | 0.6667 | 0.8542 | 0.6771 | 0.0000 | 0.8542 | 0.0000 | 0.1944 | 0.4792 | 3.306 |
| `M4b:gnn-gat-trained` | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.0000 | 0.1406 | 0.0000 | 3.379 |
| `M4c:ablate-no-edge-feat` | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.0000 | 0.1326 | 0.0000 | 3.400 |
| `M4d:ablate-no-reg-gate` | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.0000 | 0.1271 | 0.0000 | 3.635 |
| `Ref-HA:hierarchical-activation` | 0.1042 | 0.4583 | 0.3542 | 0.5000 | 0.5729 | 0.1667 | 0.4826 | 1.3333 | 3.224 |
| `Ref-MGR:mgr-greedy` | 0.0625 | 0.6667 | 0.1563 | 0.3750 | 0.6042 | 0.1667 | 0.2681 | 1.2708 | 3.517 |

- **Why legacy references lag:** `Ref-HA` lacks edge topology (`irrelevantActivationRate: 0.4826`), while `Ref-MGR` uses a greedy beam-1 walk that misses conjunctive branches (`nonSimilarRecall: 0.1563`).
- **Session state footprint:** `M3a:stateful-cmr` keeps bounded per-session state at `647` bytes.

## Post-growth, sequential experience, click attribution, and real corpus

### Zero-shot post-growth generalization (`+100%` new subgraph, `48` tasks)

With frozen weights after doubling every held-out store:
- `M0:default-search`: `0.1667` first-try, `0.4167` non-similar recall, `0.1667` leak (`2.189 ms`).
- `M1`/`M2`/`M3a`: `0.2708`/`0.2917`/`0.2917` first-try, `0.0556` irrelevant rate on `M2`/`M3a`.
- `M4a` vs `M4b`: `0.3333 -> 1.0000` first-try, `0.5833 -> 1.0000` non-similar recall, `0.1667 -> 0.0000` leak, `0.1944 -> 0.0000` irrelevant rate (`4.368 ms`).

### Sequential plasticity (`32` episodes) and click attribution (`Good Abandonment`)

| Arm | Unseen first-try | Avg steps | Misleading rate | End state (bytes) |
| --- | ---: | ---: | ---: | ---: |
| `M0:default-search` | 0.0000 | 2.7500 | 0.3333 | 0 |
| `M1:world-info-sticky` | 0.0000 | 2.0313 | 0.3542 | 1086 |
| `M3a:cmr-static` | 0.0000 | 2.2188 | 0.0833 | 1086 |
| `M3b:cmr-hebbian-ungated` | 0.1250 | 2.0625 | 0.0833 | 1470 |
| `M3c:cmr-rw-verified` | 0.2500 | 1.9688 | 0.0000 | 1398 |
| `M4e:gnn-trained-plus-rw` | 1.0000 | 1.0000 | 0.0000 | 1470 |

| Click attribution arm | Good-Abandonment retention | Bridge recall@K | Unseen first-try | Misleading rate |
| --- | ---: | ---: | ---: | ---: |
| `C0:no-click-feedback` | 1.0000 | 0.1250 | 0.1250 | 0.1458 |
| `C1:naive-ctr-punish-unclicked` | 0.0000 | 0.0000 | 0.0000 | 0.1667 |
| `C2:truncation-cascade-ctr` | 1.0000 | 0.0000 | 0.0000 | 0.1667 |

Naive CTR (`C1`) corrupts `100%` of complete concise bridges via false negative penalties (`1.0000 -> 0.0000` retention); `C2` fully protects concise Good-Abandonment bridges (`1.0000`), while showing that click signals alone still favor frequently inspected skills over unclicked short answers unless paired with downstream outcome signals.

### Real `LongMemEval` slice (`16` held-out cases): Lexical vs Dense `bge-small-en-v1.5` (`384d`)

Disjoint split: `8` training conversations (used for `M4f`), `16` held-out test conversations:

| Arm | Embedding mode | Recall@8 | Multi-evidence coverage | p50 (ms) |
| --- | --- | ---: | ---: | ---: |
| `M0:default-search` | Lexical baseline | 0.8125 | 0.3361 | 1.660 |
| `M2:weighted-spreading` | Lexical baseline | 1.0000 | 0.2847 | 4.660 |
| `M4b:gnn-struct-trained` | Lexical baseline (OOD) | 0.5000 | 0.1028 | 8.169 |
| `M0:default-hybrid-bge` | Dense `bge-small-en-v1.5` | 1.0000 | 0.6986 | 6.599 |
| `M1:world-info-recursive` | Dense `bge-small-en-v1.5` | 1.0000 | 0.6986 | 14.036 |
| `M2:weighted-spreading` | Dense `bge-small-en-v1.5` | 1.0000 | 0.6986 | 11.765 |
| `M3a:stateful-cmr` | Dense `bge-small-en-v1.5` | 1.0000 | 0.6986 | 12.335 |
| `M4b:gnn-struct-trained` | Dense `bge-small-en-v1.5` (OOD) | 0.9375 | 0.4128 | 17.679 |
| `M4f:gnn-joint-dense-trained` | Dense `bge-small-en-v1.5` (joint) | 1.0000 | 0.6986 | 18.326 |

Real `384d` dense embeddings double `M0` multi-evidence coverage (`0.3361 -> 0.6986`), and joint operational + dense-conversational supervision (`M4f`) completely heals `M4b`'s OOD coverage drop (`0.4128 -> 0.6986`), tying `M0` accuracy while keeping `M0` faster on plain conversations (`6.599 ms` vs `18.707 ms` / `17.711 ms`).

### Priority-protected residual budget vs dedicated slotted `[assoc:<class>]` cue outlet (`A` / `B` / `C1` / `C2` / `R0`)

Comparing unmodified primary hits (`A`), SillyTavern greedy round-priority residual (`B`, `900c` total ceiling, stop on overflow), NMG slotted context/action `[assoc:<class>]` outlet (`C1: 160c` spreading, `C2: 320c` GNN), and global pool reranking (`R0`) across both held-out structured tasks (`48`) and `LongMemEval` dense BGE conversations (`16`):

| Dataset & Arm | Primary kept | First-try / Recall@8 | Combined / Coverage | Cue chars | Useful `get` | Wasted `get` | Total tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Structured `A:baseline-primary-only` | 1.0000 | 0.1667 | 0.3333 | 0.0 | 0.0000 | 0.0000 | 333 |
| Structured `B:tavern-residual-spread` | 1.0000 | 0.1667 | 0.5833 | 281.3 | 0.0000 | 0.7083 | 512 |
| Structured `C1:outlet-slotted-160c-spread` | 1.0000 | 0.2292 | 0.5625 | 122.1 | 0.3958 | 0.1042 | 405 |
| Structured `C2:outlet-slotted-320c-gnn` | 1.0000 | 0.4167 | 0.7917 | 235.9 | 0.5208 | 0.7500 | 470 |
| Structured `R0:global-pool-rerank-gnn` | 0.0000 | 0.9375 | 0.9688 | 0.0 | 0.0000 | 0.0000 | 252 |
| `LongMemEval` `A:baseline-hybrid-bge` | 1.0000 | 1.0000 | 0.7267 | 0.0 | 0.0000 | 0.0000 | 527 |
| `LongMemEval` `B:tavern-residual-900c` | 1.0000 | 1.0000 | 0.7267 | 0.0 | 0.0000 | 0.0000 | 527 |
| `LongMemEval` `C1:outlet-slotted-160c` | 1.0000 | 1.0000 | 0.7458 | 128.9 | 0.1875 | 0.8125 | 668 |
| `LongMemEval` `C2:outlet-slotted-320c` | 1.0000 | 1.0000 | 0.7771 | 309.0 | 0.4375 | 2.5000 | 889 |
| `LongMemEval` `R0:global-rerank-struct-ood` | 0.0000 | 0.6875 | 0.1528 | 0.0 | 0.0000 | 0.0000 | 131 |

Key trade-offs established:
- **Zero OOD eviction under `B`/`C1`/`C2`:** Unlike `R0` (which drops `LongMemEval` multi-evidence coverage from `0.7267` to `0.1528`), keeping primary hits frozen lets `C1` (`+128.9c`) and `C2` (`+309.0c`) strictly improve real conversational coverage (`0.7267 -> 0.7458 -> 0.7771`) with zero primary loss, trading extra `get` follow-ups (`0.81`–`2.50` wasted `get`s -> `668`–`889` total tokens).
- **Slotted `[assoc:<class>]` cures Tavern hop-1 hub starvation:** Under `B`, greedy hop-1 admission spends `281.3` chars on 1-hop partial/hub decoys (`0.0000` useful skill `get`s); slotting context + action queues in `C1` (`122.1` chars, `0.1042` wasted `get`s) and `C2` (`235.9` chars, `0.4167` first-try success) preserves room for multi-hop skills. Conversely, when primary top-K itself surfaces an active `exception_to` trap (`0.1667` baseline interference), only explicit regulatory suppression (`R0`) suppresses it.

## Attribution and reproduction

- **Algorithmic effect:** Zero-training `M1`/`M2`/`M3a` cut irrelevant activation (`0.2153 -> 0.1111`) and win `100%` of conjunctive synergies.
- **Learning effect:** Counterfactual GAT lifts `M4a -> M4b` (`0.6667 -> 1.0000` first-try), Rescorla-Wagner cuts sequential misleading rate (`0.0833 -> 0.0000`), and joint dense supervision recovers conversational coverage (`0.4128 -> 0.6986`).
- **Engineering effect:** `SQLite` pushdown (`3.845 ms`) matches portable scan (`5.401 ms`) identically (`sqliteVsPortableParity: true`); multi-recipe prefix memoization achieves `12` cache hits with `7` executed nodes.

```powershell
node --experimental-strip-types evals/associative-gnn/run.ts --out docs/experiments/retrieval/artifacts/associative-memory-gnn-2026-11-27/report.json --real-cases 24
```

Raw output: [benchmark report](artifacts/associative-memory-gnn-2026-11-27/report.json).
