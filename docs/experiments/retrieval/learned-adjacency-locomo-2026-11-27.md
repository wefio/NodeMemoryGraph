# Learning missing adjacency on LoCoMo

[简体中文](learned-adjacency-locomo-2026-11-27.zh-CN.md) · [Terms](learned-adjacency-locomo-2026-11-27.terms.yaml)

Learning from rule links helped recover masked concept links. It produced little change for adjacent turns and reduced same-day recovery. In the cross-session discovery test, evidence-utility training helped when an annotated anchor was supplied. Adding the learned type scores gave no additional gain.

## Setup

The runner uses the original turns and official evidence IDs from LoCoMo, with local BGE-small embeddings. Five folds hold out entire conversations. Each ranker trains on eight conversations and evaluates on two. The pool contains up to 50 turns and each method reads up to three.

For masked links, the runner uses the existing turn, day, and concept pivot operators. Each operator runs with one anchor over the full conversation. The turn radius is two. A positive boost provides a label for the corresponding link type. The model receives text-pair features and cosine similarity, with timestamps, session IDs, ordinals, and rule boosts withheld. The candidate window is the anchor's 50 nearest turns. The test measures whether the model recovers links already established by these operators.

For cross-session discovery, a target must be an official evidence turn in another session from at least one exposed evidence turn. All three pivot operators must miss the target from every exposed anchor. The test uses two starting points. The frozen run starts from the question's three highest BGE matches. The known-anchor diagnostic starts from the earliest annotated turn in the question's dialogue. For any eligible question, all arms compete over the same rule-missed window, selected by a fixed blend of question and anchor cosine. The rule misses refer to these three operators on the source turns.

The utility scorer learns to prioritize official cross-session evidence in the training conversations. It trains on those conversations' annotated anchors with the rule-linked candidates still available. The type-augmented scorer has the same utility target and also receives the three predicted relation scores. The type-only arm ranks by the maximum of those scores. An official cross-session gold pair requires both the proposed source and destination to be annotated, in different sessions. An unconfirmed read has no positive evidence label for the question. Some exact turns contain vague references or incomplete evidence, so the runner retains the original turns for review.

## Held-out results

| Masked rule link | Vector Hit@3 | Learned Hit@3 | Vector Precision@3 | Learned Precision@3 |
| --- | ---: | ---: | ---: | ---: |
| Adjacent turn | 165/495 | 172/495 | 13.7% | 13.4% |
| Same day | 208/495 | 200/495 | 18.5% | 16.4% |
| Concept | 481/494 | 490/494 | 79.8% | 95.6% |

Of the 331 cross-session questions, 17 were eligible with a frozen primary. Thirteen had a target within the shared candidate window. The known-anchor diagnostic had 121 eligible questions and 87 with a target in the window.

| Method | Frozen questions with a hit | Frozen new evidence turns | Known-anchor questions with a hit | Known-anchor new evidence turns |
| --- | ---: | ---: | ---: | ---: |
| Question vector | 5/17 | 5 | 27/121 | 27 |
| Question and anchor vectors | 4/17 | 4 | 32/121 | 32 |
| Learned relation types | 0/17 | 0 | 4/121 | 4 |
| Learned evidence utility | 5/17 | 5 | 36/121 | 39 |
| Learned utility and relation types | 5/17 | 5 | 34/121 | 37 |

Reviewing the original turns clarifies the distinction. In `conv-44:7`, `D2:1` announces the adoption of Pixie and `D1:7` gives the duration for the other dogs. The frozen run's utility arms find the second turn within three reads. The type-augmented arm first reads `D13:8`, which concerns Max, a different dog. Both utility arms recover three cross-session gold pairs in the frozen test, and the vector arms recover two each. The full diagnostic uses annotation matches to measure evidence recovery. The example shows how a verified pair can complement an answer and how a near match can refer to a different entity.

## Reproduce

```powershell
node --experimental-strip-types evals/associative-gnn/adjacency-discovery.ts --benchmark D:/Github/.benchmarks --out D:/Github/.benchmarks/results/nmg-adjacency-20261127
```

`summary.md` contains the aggregate tables and in-memory ranking latency. `report.json` includes held-out conversation IDs, model weights, and audited source turns. The runner simulates a bounded read by selecting source IDs. Timing covers in-memory preparation and ranking after the frozen vector search. The local BGE embedding pass is outside the timed region.
