# Does the active task state improve the next read?

[简体中文](task-state-selection-2026-11-27.zh-CN.md) · [Terms](task-state-selection-2026-11-27.terms.yaml)

Aggregating the frozen active state improved the number of new gold turns over a single anchor in all four corpus and starting-point combinations. The gains were small and often concentrated in a few held-out conversations. Recomputing after each read had a mixed effect with a known anchor. Under the same three-read cap, the rule-plus-vector policy led on LoCoMo, and rules alone led on PersonaMem v2.

## Method

The runner uses the 331 cross-session LoCoMo questions and 444 aligned PersonaMem v2 questions from the respective [LoCoMo](learned-adjacency-locomo-2026-11-27.md) and [PersonaMem v2](learned-adjacency-personamem-2026-11-27.md) probes. Five folds hold out whole conversations or personas. The actual starting point freezes the top three BGE search results. The known-anchor diagnostic puts the earliest annotated turn first and keeps at most two other original results. The latter supplies privileged evidence to all arms through the frozen page. The A arm uses the query alone to score the remaining candidates.

For each starting point, all arms share one window of at most 50 unread turns. The first half comes from vector retrieval and the second half from the highest-ranked positive NMG pivot boosts, with overlaps filled from the remaining vector results. PersonaMem supplements are user turns. The window stays fixed throughout the three reads. The rule-only arm ranks candidates with a positive pivot boost by question cosine plus the sum of their boosts. Each hybrid spends the first read on the same top rule candidate, if available. The rest of its three-read budget uses either the question and anchor cosine blend or a learned relation score from the best matching primary anchor.

The state arms share one train-only model and training trajectories. The teacher consumes turns in query-vector order. For each training state, the model sees the same remaining candidates and next-read gold labels four times with different masks. A receives query similarity. B can also use the first frozen anchor. C can use the full frozen page. D adds the embeddings of previously read supplements to that page. The features summarize candidate affinity to the visible set using the largest two similarities and a query-weighted mean. The runner verifies that A reproduces the original vector order and that C and D start with the same choice. It scores single-turn evidence membership. Conversation answers, verified reading comprehension, and candidate generation from newly read text are outside this selection measure.

An exploratory run used only the highest-ranked negative examples and gave the query-similarity feature a negative coefficient. The reported run uses all unread candidates at each sampled state and removes incidental candidate style features. The query-only ordering check guards the comparison.

## Three-read comparison on actual primary pages

| Policy | LoCoMo, new gold / complete questions | PersonaMem v2, new gold / complete questions |
| --- | ---: | ---: |
| Rule only | 67 / 29 | 143 / 116 |
| Rule plus vector | 77 / 37 | 131 / 99 |
| Rule plus learned relation | 56 / 27 | 119 / 96 |

All 331 and 444 questions enter this comparison. The vector hybrids each found one gold turn outside the rule neighborhoods. The trained relation scores were derived from the existing pivot labels.

## State ablation

The table counts new gold turns on pages with remaining gold evidence. Candidate windows and target counts can differ between the actual and known-anchor starting points.

| Starting point | Questions | A query | B anchor | C frozen active state | D updates after reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| LoCoMo actual | 315 | 100 | 99 | 100 | 104 |
| LoCoMo known anchor | 288 | 70 | 72 | 74 | 75 |
| PersonaMem v2 actual | 431 | 111 | 109 | 117 | 119 |
| PersonaMem v2 known anchor | 221 | 43 | 47 | 51 | 50 |

On actual pages, C beat B on 3 and lost on 2 LoCoMo conversations. It beat B on 9 and lost on 3 PersonaMem groups. The remaining groups tied. D changed 43 of 331 and 87 of 444 actual trajectories after the common first read. Against C, it improved 4 questions and regressed on none in LoCoMo, and improved 4 and regressed on 2 in PersonaMem v2. In the known-anchor diagnostic, D added one turn over C on LoCoMo and lost one on PersonaMem. The results measure the tested vector-state representation and three-read horizon.

## Reproduce

```powershell
node --experimental-strip-types evals/associative-gnn/task-state-experiment.ts --dataset locomo --benchmark D:/Github/.benchmarks --out D:/Github/.benchmarks/results/nmg-task-state-20261127/locomo
node --experimental-strip-types evals/associative-gnn/task-state-experiment.ts --dataset personamem --benchmark D:/Github/.benchmarks --out D:/Github/.benchmarks/results/nmg-task-state-20261127/personamem
```

The JSON retains the folds, fitted weights, candidate windows, frozen pages, and exact sequence of visible states. The summaries list candidate coverage and in-memory latency.
