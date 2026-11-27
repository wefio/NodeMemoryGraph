# Frozen-primary associative evidence expansion

[简体中文](associative-evidence-expansion-2026-11-27.zh-CN.md) · [Terms](associative-evidence-expansion-2026-11-27.terms.yaml)

## Setup

Each synthetic case runs the default lexical search graph, including its neighborhood expansion, through explicit page fitting and Active Graph selection. All arms share the resulting ranked records and rendered page. The runner verifies both after each trial. Each supplement may use up to 24 candidates, eight discovery calls, three exact reads, three disclosed records, and 900 rendered characters.

The ordinary one-hop arm reads from default anchor neighborhoods. The fixed-subgraph arm builds a two-hop candidate pool and uses recursive trigger propagation before exact reads. The read-then-expand arm uses the same trigger operator and adds candidates after each successful exact read. It queries a scoped lookup key when the evidence provides one and uses the exact record as a neighborhood anchor otherwise.

The outcome check requires all labeled evidence and excludes cases that expose a forbidden record from success. The runner counts new evidence against the frozen primary IDs. Latency includes the in-process SQLite operations and rendering. The primary latency is shared by the matched arms.

## Results

The 48 held-out synthetic tasks cover six task archetypes across eight domains. Stable write operation IDs fix record identities and ranking tie breaks across independent rebuilds of each fixture database.

| Arm | New gold records per task | Diagnoses supported |
| --- | ---: | ---: |
| Frozen primary | 0.00 | 8/48 |
| Ordinary one-hop | 1.00 | 40/48 |
| Fixed subgraph | 0.71 | 26/48 |
| Read then expand | 0.56 | 19/48 |

The causal suite has eight fixtures with an explicit C–D edge and eight with D's lookup key inside C's exact evidence. Both recursive policies reached D in all eight graph-linked cases, and read-then-expand reached D in all eight locator cases. One-hop reached C in all 16 cases. Removing any of A, B, or C from the activation inputs blocked D for both recursive policies while preserving the frozen page. The locator case demonstrates the read-and-query path with explicit fixture keys. The broader held-out set favors ordinary one-hop under these budgets.

## Reproduce

```powershell
node --experimental-strip-types evals/associative-gnn/evidence-expansion.ts --out D:/Github/.benchmarks/results/associative-evidence-expansion --repeats 4
```

Use `--domains 1 --repeats 1` for an input and execution check. The JSON contains the original page fingerprints, per-task outcomes, and ordered exact-read/lookup traces. The Markdown output gives the task and ablation tables, including added and total p95. Timing repeats leave the quality denominator at one observation per distinct task.
