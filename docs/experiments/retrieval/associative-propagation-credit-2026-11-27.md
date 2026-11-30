# Learning associative propagation from delayed read value

[简体中文](associative-propagation-credit-2026-11-27.zh-CN.md) · [Terms](associative-propagation-credit-2026-11-27.terms.yaml)

Delayed read value trained the GAT to select useful bridge records in the paired synthetic tasks. Removing the edges reduced completion on solvable tasks from 80/80 to 45/80 at the default seed. At its fixed threshold, the learned scorer still opened bridges in states with insufficient clues.

## Setup

The runner builds 72 training cases in 12 SQLite domains and 48 held-out cases in eight other domains. The held-out domain names, field names, catalogue topics, and evidence phrasing differ from training. Each case has a joint-cue, single-cue, or joint-distractor structure and uses either a stored edge or a fresh scoped lookup. Each case has four matched activation states with both clues, A only, B only, or neither. The default page, display order, and initial candidates stay fixed across arms and clue interventions. C and its competitor have identical statement features at scoring time. The runner keeps their ordinary stored reference numbers for identity, then removes those numbers from the model input.

The schedule selects at most one bridge and one destination. A read can expose a catalogue heading and the fields needed for a qualified lookup. A deterministic reader extracts quoted phrases from the exact evidence and resolves the fields from the visible observations. It tries the bridge neighborhood first, then searches the scope if the heading is still missing. New lookup hits acquire an inferred, query-local association from the opened bridge. The destination pass scores the augmented graph. The runner uses the shared discovery, character, and candidate caps. The measurement includes the shared first hop and the actual scoring, reads, and queries.

The fixed rule sees the fixture's explicit field requirements. The GAT arms do not receive them before reading. Both GATs use the same two-layer architecture, initialization per seed, optimization settings, and epoch order. The gold target marks D only. The delayed target is the net value of reading a candidate versus stopping, including the best feasible second read. It rewards full evidence and new gold evidence and charges for reads, discovery calls, and supplemental characters. A sigmoid maps the net value to a soft target, with zero gain at 0.5. The edge ablation reuses the delayed checkpoint with every message-passing edge removed at inference.

## Held-out results at the default seed

| Arm | Stored edge | Read-triggered lookup | Unnecessary bridge reads in 112 unsolvable states | Exact reads per state |
| --- | ---: | ---: | ---: | ---: |
| Fixed rule | 40/40 | 40/40 | 0 | 0.83 |
| Immediate gold GAT | 0/40 | 0/40 | 0 | 0.00 |
| Delayed-value GAT | 40/40 | 40/40 | 64 | 1.17 |
| Delayed-value GAT with edges removed | 25/40 | 20/40 | 112 | 1.23 |

The immediate-gold arm stopped before reading a bridge because only D was labeled positive and D was absent from the initial graph. The delayed arm selected the useful bridge in all solvable states, including 32 where the joint distractor was present. It also read C in all 32 joint-cue states with exactly one clue. Neither scorer completed a case lacking the required lookup fields. The qualifier check blocked further retrieval in those states.

The fixed rule met all four clue conditions in all 16 paired joint cases. The delayed GAT met all four conditions in none of the 16. Its highest candidate score ranged from 0.683 to 0.805 on solvable states and up to 0.741 on unsolvable states. A single global threshold cannot separate those observed scores. The result shows topology-dependent ranking and incomplete stopping on the controlled fixtures. The relation patterns are shared between splits. The reader accepts a narrow quoted-catalogue convention, and the outcome measures disclosed evidence.

Two additional seeds repeated the comparison. Seed 42 completed 50/80 states with edges and 0/80 without them. Seed 12345 completed 80/80 with edges and 45/80 without them. No seed passed a complete four-condition joint case. In a pilot with different bridge previews and a fixed training order, the delayed model completed 40/80 with or without edges. The controlled run equalizes previews and permutes the training order each epoch.

## Reproduce

```powershell
node --experimental-strip-types evals/associative-gnn/propagation-credit.ts --out D:/Github/.benchmarks/results/nmg-propagation-credit-20261127 --epochs 12 --repeats 5
```

Use `--seed` to change the initialization and epoch order. `summary.md` gives task, route, clue mask, and latency tables. `report.json` contains the checkpoints, read-value labels, and traces of reads and temporary associations.
