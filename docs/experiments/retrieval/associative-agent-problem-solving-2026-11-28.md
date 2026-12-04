# Does associative memory act as effective external attention for live Agent problem-solving?

[简体中文](associative-agent-problem-solving-2026-11-28.zh-CN.md) · [Terms](associative-agent-problem-solving-2026-11-28.terms.yaml)

Across 44 verifiable troubleshooting, configuration, and tool-selection tasks evaluated with a fixed base LLM (`deepseek-chat`, `temperature = 0`), local `BAAI/bge-small-en-v1.5` (`384d`) dense embeddings, identical tool permissions (`inspect_workspace`, `memory_get`, `memory_search`, `submit_remediation`), and frozen top-2 primary search results (`1,540` completed episodes, `0` API/runtime errors), **conflict- and synergy-gated full-state aggregation (`3_full_state`)** improved end-to-end task success from **`40/44` (`90.9%`)** (`0_none`) to **`43/44` (`97.7%`, `+4` newly solved / `-1` regressed)** under a `260`-char supplemental budget (`extra_260`), raising positive-task solve rate from **`84.0%` (`21/25`)** to **`96.0%` (`24/25`)** while **reducing average LLM calls (`4.11 -> 3.80`), tool calls (`6.80 -> 6.68`), and total prompt/completion tokens (`6,858 -> 6,404`, `-6.6%`)**. Even simpler **ordinary 1-hop rule expansion (`1_rule_1hop`)** reached **`42/44` (`95.5%`, `+2 / -0` regressions)** with **`6,236` tokens (`-9.1%`)**. Conversely, widening disclosure budget to `440` chars (`extra_440`) degraded vector-expanded (`2_rule_vector`: `90.9%`, `+4/-4`, `9,605` tokens) and post-read/learned arms (`86.4%` / `84.1%`) due to Agent distraction and `turn = 6` exhaustion.

## Method and Holdout Protocol

1. **Architecture reuse (`0` extra LLM calls inside NMG):** Composable external-attention primitives live in [associative-attention.ts](../../../src/engine/operators/associative-attention.ts) (`aggregateActiveAttentionState`, `generateAttentionCandidates`, `computeConjunctiveSynergy`, `extractNaturalReadCues`, `expandPostReadCandidates`, `propagateExternalAttention`, `computeAttentionObservation`, `decideAttentionStep`, `packAttentionDisclosure`) and reuse `associative-activation.ts`, `qpp.ts`, and `ComputeRegistry`. The learnable counterfactual controller (`LearnedAttentionController` in [associative-attention-policy.ts](../../../src/lab/associative-attention-policy.ts)) uses `autodiff.ts` and is trained **exclusively** on 3 disjoint training domains (`media-transcode`, `billing-ledger`, `iot-telemetry`, 27 tasks). Default `L0` production search (`DEFAULT_ENGINE_SEARCH_GRAPH`) is untouched.
2. **Disjoint Held-Out Suites (`44` tasks, zero synthetic trigger tags):**
   - **Track A — Controlled Domain Holdout (`36` tasks across 4 unseen domains:** `columnar-export`, `tls-ingress`, `raft-kv`, `container-scheduler`**):** `C1` low-lexical root cause, `C2_pair` vs `C2_single` conjunctive control, `C3` post-read natural identifier discovery (zero explicit edges from primary incident to runbook), `C4` 2-hop skill/tool selection, plus four negative/stress classes (`N1` no valid association, `N2` high-similarity chatter, `N3` unretired stale `v1` config superseded by `v2`, `N4` sibling-service durability trap).
   - **Track B — Realistic Repo Generalization (`8` tasks across 2 unseen codebases:** `sqlite-sync-daemon`, `webhook-delivery-runtime`**):** hand-written postmortems, ADRs, CLI manuals, and background notes.
3. **Seven Compared Arms:** `0_none` (frozen primary only), `1_rule_1hop` (1-hop explicit/structural rules), `2_rule_vector` (rules + BGE dense vectors), `3_full_state` (full active state + independent multi-clue synergy + stale/contradiction gate + heuristic early stop), `4_multi_round_topo` (`3_full_state` with up to 3 propagation rounds), `5_post_read_expand` (adds zero-LLM natural-text post-read cue extraction + secondary lookup after `memory_get`), `6_learned_policy` (train-world counterfactual MLP controller governing stopping and candidate selection).
4. **Dual Budget Regimes & Pareto Sweep:**
   - **Fixed Total Budget (`fixed_640`, `fixed_920`):** associative `[assoc]` cues share the same total character ceiling with primary search previews (`len(primary + cues) <= B`).
   - **Bounded Extra Disclosure (`extra_120`, `extra_260`, `extra_440`):** primary search is frozen identically (`900c` cap) and `[assoc]` cues use only supplemental budget.

## Headline Results & Dual-Budget Pareto Frontier (`n = 44` Held-Out Tasks)

| Budget Regime | Arm | Solved | Positive | Negative | +/- vs `0_none` | Out-Pool Disc. | Inv. Assoc | Early Stop (Neg) | Extra Chars | LLM Calls | Tool Calls | Total Tokens |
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

*Zero interference (`0.0%` forbidden/stale configs applied) and zero durable store mutations (`MemoryRecord`/`MemoryRelationRecord` counts unchanged) were observed across all `1,540` episodes. Mean associative CPU time stayed `1.54–3.88 ms` (`13–77 ms` with post-read re-querying).*

## Track & Archetype Breakdown (`extra_260`)

- **Track A (`36` controlled holdout tasks):** `0_none`: `32/36` (`16/20` pos), `1_rule_1hop`: `34/36` (`18/20` pos), `2_rule_vector`..`5_post_read_expand`: `35/36` (`19/20` pos), `6_learned_policy`: **`36/36` (`20/20` pos)**.
- **Track B (`8` realistic repo tasks):** `0_none`, `1_rule_1hop`, `3_full_state`, `4_multi_round_topo`, `5_post_read_expand` all scored **`8/8` (`100%`)**; `2_rule_vector` (`7/8`, missed `R2_post_read`) and `6_learned_policy` (`7/8`, timed out on `W1_conj` due to 3 repeated `webhook-delivery-runtime-notes` cues).
- **By Archetype (`extra_260`):** `C1_low_lexical_root_cause` rose from **`4/6` (`0_none`) -> `6/6` (all 6 associative arms)**; `C2_single_clue_control` rose from **`2/4` -> `4/4` (`2_rule_vector`..`6_learned_policy`)**; `C4`, `N1`–`N4` scored `100%` across `0_none`, `1_rule_1hop`, and `3_full_state`–`6_learned_policy`.

## Concrete Failure & Interference Patterns Observed in Live Traces

1. **Over-budget Associative Distraction (`extra_440`, `5_post_read_expand` on `columnar-export:C1` / `tls-ingress:C1`):** Even after `c1-root` was already supplied upfront, reading `c1` triggered `expandPostReadCandidates`, which found unrelated `c3-runbook` / `c2-joint` notes within `440c`. Because `deepseek-chat` diligently inspected every newly surfaced `[assoc]` hint (`12` tool calls), it hit `maxTurns = 6` (`no_submission`), causing `-4` regressions vs `0_none`.
2. **Clique Noise Amplification in `6_learned_policy` (`W1_conj`, `R4_trap`):** Without per-canonical-node deduplication in `packAttentionDisclosure`, the learned dense scorer filled `extra_260`/`fixed_640` slots with repeated `notes` records sharing one node (`webhook-delivery-runtime-notes` × 3), crowding out turn focus and exhausting `maxTurns = 6`.
3. **Budget Floor Cutoff (`extra_120`):** A single `[assoc:<class>]` line costs ~`130–145` chars (`cueCodePoints=108` + metadata). Under `extra_120`, zero rule/state cues fit, collapsing `1_rule_1hop`..`4_multi_round` identically to `0_none` (`90.9%`), whereas partial post-read spillover trimmed precision slightly (`88.6%` / `86.4%`).

## Four-Category Capability Conclusions

### 1. Verified capabilities
- **Low-lexical root-cause & control recovery (`C1`, `C2_single`):** Surfacing concise (`47–91c`) `[assoc]` pointers lifted positive solve rate from `84.0%` (`0_none`) to `92.0%` (`1_rule_1hop`) and `96.0%–100.0%` (`3_full_state` @ `extra_260` / `fixed_640`).
- **Simultaneous latency/token reduction at the `260c` Pareto sweet spot:** `1_rule_1hop` (`-9.1%` total tokens, `3.77` vs `4.11` LLM calls) and `3_full_state` (`-6.6%` total tokens, `3.80` LLM calls) saved more tokens in follow-up search avoidance than the `[assoc]` cues spent.
- **Chatter/conflict early stopping & fixed-budget resilience:** Heuristic gating in `3_full_state` stopped on `73.7%` of negative tasks (`vs 0%` in `2_rule_vector`), keeping `fixed_640` at `95.5%` even without adding net prompt budget.

### 2. Capabilities not yet translating into aggregate task gains
- **Post-read dynamic expansion (`5_post_read_expand`):** Raised zero-LLM `outsidePoolDiscoveryRate` (`0.28 -> 0.52`), proving natural prose identifier extraction works without synthetic tags. Yet on a capable tool-calling LLM (`deepseek-chat` with `memory_search`, already `5/5` on `C3` in `0_none`), unconditional post-read cues hurt `extra_440` (`86.4%` vs `95.5%`).
- **Multi-round topology (`4_multi_round_topo` vs `3_full_state`):** Tied `3_full_state` across all 5 budget points (`43/44` @ `extra_260`, `42/44` elsewhere); explicit `C4` 2-hop skill paths were already resolved in fewer hops by LLM `memory_search` + BGE embeddings.
- **Train-only counterfactual policy (`6_learned_policy`):** Achieved `36/36` (`100%`) on Track A at `extra_260`, yet did not surpass deterministic `3_full_state` overall (`97.7%` @ `extra_260`, weaker at `fixed_920` and `extra_440`) and had lower negative early-stop precision (`47.4%` vs `73.7%`).

### 3. Capabilities bottlenecked by data, initial retrieval, or budget
- **Sub-cue budget truncation (`extra_120`):** Budgets below `~140` chars cannot carry one readable `[assoc]` snippet; `200–280c` is the practical operating floor.
- **Strong base LLM tool compensation:** When `0_none` has `memory_search` + `memory_get` over small/clean stores (`~35` records), the LLM can brute-force `84%` of positives over extra turns, compressing headroom above `95%` primarily to opaque low-overlap links (`C1`, `C2_single`) and token savings.
- **Per-node uniqueness in disclosure packing:** Repeated chatter entries sharing one `MemoryNode` stole cue slots in `6_learned_policy`.

### 4. Directions not worth further complexity
- **Raising extra associative disclosure past `~260–320` chars (`extra_440`):** Strictly Pareto-dominated (`9,605` tokens, `11.02` tool calls, more regressions than wins).
- **Unconditional vector supplementation (`2_rule_vector`) or un-gated post-read injection after every `memory_get`:** Without conflict/early-stop gating, vector neighbors introduce `73–84%` invalid associations and distract the Agent into `maxTurns` timeouts.

## Production Follow-up: 3-Tier Quota Knapsack & Implicit CF Graph (auto/deepseek-v4-flash + Blinded Judge)

We shipped the two production mechanisms into the default search & service pipeline:

1. **3-Tier Quota Knapsack & Cross-Tier Deduplication (`tiered-associative-cues.ts`, `explicit-search-page.ts`, `portable-recall.ts`):**
   - **Tier 1** protects direct lexical/hybrid hits; **Tier 2** preserves rule-based continuity neighbors (`expand_search_neighbors`); **Tier 3** reserves up to `min(240, floor(chars * 0.18))` characters (when page budget `>= 600`) for at most 2 `[assoc:<class>]` cues, strictly deduplicated against Tier 1/2 and capped at 1 cue per `MemoryNode` / `inclusionGroup` across a root-cause slot (`experience`/`knowledge`) and an action slot (`constraint`/`procedure`/`skill`/`tool`).
   - `portableRecallGraph` authorizes disclosed `[assoc]` IDs in `activeGraph.memoryIds` so `nmg_get` works seamlessly.
2. **Recommender-Style Implicit Collaborative Filtering Graph (`implicit-cf-graph.ts`, `sqlite-implicit-cf.ts`, `service.ts`):**
   - Non-factual auxiliary SQLite tables (`nmg_associative_cf_items`, `nmg_associative_cf_pairs`, `nmg_associative_cf_baskets`) track session-deduplicated `co_get`, `remember_closure` (read-then-remember within one session), and RPC `recordFeedback` / `recordClaimOutcomes` (`helpful` / `contradicted`) signals using shrinkage-regularized, hub-squashed scoring (`shrinkage = 2.5`, `hubAlpha = 0.75`), gated at disclosure time by symbolic `supersedes` / `contradicts` suppression.

### Full Live Evaluation (`auto/deepseek-v4-flash`, 792 Episodes + 792 Blinded Judge Calls)

Evaluated across all `44` held-out tasks (`Track A` + `Track B`) x `9` arms x `2` headline budget regimes (`fixed_640` and `extra_260`) via Magpie (`http://127.0.0.1:3425/v1`), recording full Agent answers, truncation (`finish_reason === "length"`), deterministic Verifier pass rate, and a blinded LLM Judge (`0–10` rubric). Zero API errors (`err = 0`) and zero truncations (`trunc = 0`) occurred across all `792` episodes.

| Budget | Arm | Verifier | Judge Pass | Judge Score | Agree | Out-of-Pool | Skill/Tool | Extra Chars | LLM Calls | Tokens |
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

Key takeaways from comparing the Verifier and the blinded Judge:

- **What the blinded Judge caught:** On `C3_post_read_natural_discovery`, `3_full_state` and `5_post_read_expand` leaked an irrelevant `C2` interaction runbook into `[assoc]`, causing the model to inject extra unrequested config keys (`stripe_offset_index_mode`, `anti_replay_bloom_window_ms`) alongside the real fix; the Verifier passed them (`100%`), whereas the Judge flagged the over-editing (`84.09%–86.36%`).
- **Strength of `8_tiered_implicit_cf`:** With only `62.3` extra characters, Implicit CF achieved the highest **outside-pool discovery (`48.0%`)**, **`100%` skill/tool activation** (vs `0%`–`20%` on other arms), **fewest LLM turns (`4.18` vs `4.61`)**, `97.73%` Verifier–Judge agreement, and **`100%` immunity** on `N3_stale_superseded` and `N4_misleading_trap` despite injected hub, spam, stale `v1`, and contradicted CF noise.

```bash
node --experimental-strip-types evals/associative-gnn/agent-problem-solving.ts --headlineOnly --base-url http://127.0.0.1:3425/v1 --api-key magpie --model auto/deepseek-v4-flash --concurrency 8 --out .benchmarks/results/nmg-associative-v4flash-20261128
```powershell
node --experimental-strip-types evals/associative-gnn/agent-problem-solving.ts --concurrency 4 --out .benchmarks/results/nmg-associative-agent-20261128
```

## Production Follow-up: 3-Tier Quota Knapsack & Implicit CF Graph (auto/deepseek-v4-flash + Blinded Judge)

We shipped the two production mechanisms into the default search & service pipeline:

1. **3-Tier Quota Knapsack & Cross-Tier Deduplication (`tiered-associative-cues.ts`, `explicit-search-page.ts`, `portable-recall.ts`):**
   - **Tier 1** protects direct lexical/hybrid hits; **Tier 2** preserves rule-based continuity neighbors (`expand_search_neighbors`); **Tier 3** reserves up to `min(240, floor(chars * 0.18))` characters (when page budget `>= 600`) for at most 2 `[assoc:<class>]` cues, strictly deduplicated against Tier 1/2 and capped at 1 cue per `MemoryNode` / `inclusionGroup` across a root-cause slot (`experience`/`knowledge`) and an action slot (`constraint`/`procedure`/`skill`/`tool`).
   - `portableRecallGraph` authorizes disclosed `[assoc]` IDs in `activeGraph.memoryIds` so `nmg_get` works seamlessly.
2. **Recommender-Style Implicit Collaborative Filtering Graph (`implicit-cf-graph.ts`, `sqlite-implicit-cf.ts`, `service.ts`):**
   - Non-factual auxiliary SQLite tables (`nmg_associative_cf_items`, `nmg_associative_cf_pairs`, `nmg_associative_cf_baskets`) track session-deduplicated `co_get`, `remember_closure` (read-then-remember within one session), and RPC `recordFeedback` / `recordClaimOutcomes` (`helpful` / `contradicted`) signals using shrinkage-regularized, hub-squashed scoring (`shrinkage = 2.5`, `hubAlpha = 0.75`), gated at disclosure time by symbolic `supersedes` / `contradicts` suppression.

### Full Live Evaluation (`auto/deepseek-v4-flash`, 792 Episodes + 792 Blinded Judge Calls)

Evaluated across all `44` held-out tasks (`Track A` + `Track B`) x `9` arms x `2` headline budget regimes (`fixed_640` and `extra_260`) via Magpie (`http://127.0.0.1:3425/v1`), recording full Agent answers, truncation (`finish_reason === "length"`), deterministic Verifier pass rate, and a blinded LLM Judge (`0–10` rubric). Zero API errors (`err = 0`) and zero truncations (`trunc = 0`) occurred across all `792` episodes.

| Budget | Arm | Verifier | Judge Pass | Judge Score | Agree | Out-of-Pool | Skill/Tool | Extra Chars | LLM Calls | Tokens |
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

Key takeaways from comparing the Verifier and the blinded Judge:

- **What the blinded Judge caught:** On `C3_post_read_natural_discovery`, `3_full_state` and `5_post_read_expand` leaked an irrelevant `C2` interaction runbook into `[assoc]`, causing the model to inject extra unrequested config keys (`stripe_offset_index_mode`, `anti_replay_bloom_window_ms`) alongside the real fix; the Verifier passed them (`100%`), whereas the Judge flagged the over-editing (`84.09%–86.36%`).
- **Strength of `8_tiered_implicit_cf`:** With only `62.3` extra characters, Implicit CF achieved the highest **outside-pool discovery (`48.0%`)**, **`100%` skill/tool activation** (vs `0%`–`20%` on other arms), **fewest LLM turns (`4.18` vs `4.61`)**, `97.73%` Verifier–Judge agreement, and **`100%` immunity** on `N3_stale_superseded` and `N4_misleading_trap` despite injected hub, spam, stale `v1`, and contradicted CF noise.

```bash
node --experimental-strip-types evals/associative-gnn/agent-problem-solving.ts --headlineOnly --base-url http://127.0.0.1:3425/v1 --api-key magpie --model auto/deepseek-v4-flash --concurrency 8 --out .benchmarks/results/nmg-associative-v4flash-20261128
```
