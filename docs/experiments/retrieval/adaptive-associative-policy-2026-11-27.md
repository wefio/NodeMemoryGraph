# Learning when to expand associative retrieval

[简体中文](adaptive-associative-policy-2026-11-27.zh-CN.md) · [Terms](adaptive-associative-policy-2026-11-27.terms.yaml)

A learned action policy matched the fixed cascade on evidence sufficiency and used fewer exact reads on the held-out synthetic tasks. Ordinary one-hop was sufficient for the operational tasks. Multistep actions were needed for the constructed A+B→C→D chains.

## Setup

The runner builds isolated SQLite worlds for 12 training domains and eight held-out domains. Domains use shared task templates. Each case runs the default search with the engine's visibility and supersession rules. A fixture marker adds a query condition to the active bypass procedure. The runner filters the default page and its supplements against the same condition, then freezes the remaining primary records in order without refilling excluded slots. The positive control asks for the approved bypass and keeps it visible.

All supplement arms start with the same one-hop candidate pool. Each may use eight discovery calls, 24 candidates, three exact reads, three supplemental records, and 900 rendered characters. The fixed cascade prioritizes an explicit locator after an exact read and propagation when multiple visible clues satisfy a gate. It otherwise reads ordinary neighbors and escalates when they run out. Both policies use the same actions and trigger checks. The propagation action extends the candidate pool by one hop and applies deterministic recursive propagation. The follow action searches for a locator extracted from the latest exact evidence or expands that record's neighborhood.

The trainer tries each allowed action and its possible continuations from the same training state. The objective rewards complete evidence and additional gold records, with penalties for each exact read, discovery call, topology read, and supplemental character. Shallow decision trees learn from the resulting action values. Their inputs include visible candidate counts, remaining budget, satisfied triggers, and the presence of a locator in already-read evidence. On the held-out cases each policy executes a single timed path from the same primary page. The evidence-sufficiency check requires all labeled records and no forbidden record. Five timing repeats count each task once for quality.

## Held-out results

| Task group | Frozen primary | Ordinary one-hop | Fixed cascade | Learned |
| --- | ---: | ---: | ---: | ---: |
| Six operational archetypes | 16/48 | 48/48 | 48/48 | 48/48 |
| A+B→C→D with a stored C–D edge | 0/8 | 0/8 | 8/8 | 8/8 |
| A+B→C→D with a locator in C | 0/8 | 0/8 | 8/8 | 8/8 |

Every supplement arm added one gold record per operational task on average. Ordinary one-hop, fixed cascade, and learned used 2.67, 3.00, and 2.17 exact reads per operational task, respectively. The learned policy skipped exact reads on all eight procedural-constraint tasks, whose primary pages already supplied the required records. In the locator chain, it read two records per task versus three for the cascade. Removing any one of A, B, or C from activation blocked D for both controllers in both chain groups, with the primary page fixed. All eight stale-supersession queries omitted the inapplicable bypass. All eight positive controls retained it.

These results measure routing and stopping on shared synthetic templates. The conjunction and locator format come from the fixtures, and the propagation weights are fixed. A language-model evaluation would need evidence that follow-up queries work when the clues come from ordinary prose, along with evidence that cheaper routing preserves answer quality.

## Reproduce

```powershell
node --experimental-strip-types evals/associative-gnn/adaptive-policy.ts --out D:/Github/.benchmarks/results/nmg-associative-policy-20261127 --repeats 5
```

`summary.md` gives per-task and ablation tables with added latency. `report.json` includes total latency, fitted trees, grouped training counts, frozen-page fingerprints, and ordered disclosure traces. Use `--train 2 --heldout 1 --repeats 1` to check the runner on a small split.
