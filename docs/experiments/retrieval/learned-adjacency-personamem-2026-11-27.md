# Learning missing adjacency on PersonaMem v2

[简体中文](learned-adjacency-personamem-2026-11-27.zh-CN.md) · [Terms](learned-adjacency-personamem-2026-11-27.terms.yaml)

In the pinned 500-question slice, predicting the existing relation types improved masked concept-link precision. The types did not improve the recovery of rule-missed evidence from the frozen search results. The evidence-utility scorer recovered 22 gold user turns, compared with 21 for the question vector and 20 when the utility scorer also used the predicted types.

## Setup

The run uses the same first 500 rows as the five-benchmark retrieval sweep. They cover 19 personas. Each of five folds holds out whole personas. The runner uses the question's `content` field, as in OmniMemEval search, and local BGE-small embeddings. A labeled episode must align to a unique, contiguous sequence of roles and normalized texts in the original 32k history. The scorer counts only user turns in a matched episode as evidence. This aligns 444 of 500 questions, including 94 of 98 ask-to-forget questions.

PersonaMem v2 supplies neither timestamps nor original session boundaries in these inputs. The turn rule uses OmniMemEval's 20-message ingestion chunks and radius two. The concept rule uses the same NMG pivot as the [LoCoMo adjacency experiment](learned-adjacency-locomo-2026-11-27.md). A positive operator boost labels a known edge for masked-link recovery. The learned scorer can see text pair features and the two BGE vectors' cosine, with positions, chunk IDs and rule scores withheld.

For discovery, the runner freezes either the question's top three vector hits or the earliest annotated user turn. It considers an annotated user turn missed when it is outside the primary and every anchor's two rule neighborhoods. All methods use the same window of up to 50 rule-missed user turns and select at most three. The known-anchor diagnostic measures supplement selection after a correct source is supplied. In the frozen test, gold can be missing even if the primary contains no annotated turn. The primary can contain assistant messages. In-memory read selection and source labels model retrieval quality. Ask-to-forget counts record retrieval of an explicit directive. They do not measure the application of revocation to downstream answers.

## Masked rule links

| Relation | Vector Hit@3 | Learned Hit@3 | Vector Precision@3 | Learned Precision@3 |
| --- | ---: | ---: | ---: | ---: |
| Adjacent turn | 299/368 | 302/368 | 36.1% | 36.0% |
| Concept | 366/366 | 366/366 | 92.9% | 97.3% |

## Rule-missed evidence

The question-vector primary contained no gold user turn in 352 of 444 questions. It contained some gold in 79 and all gold in 13. Every one of the 106 eligible rule-missed questions came from the first group. The 50-record window held eligible gold on 103 questions, with a ceiling of 118 new gold turns within the read budget. In the known-anchor diagnostic, 11 questions had another rule-missed user turn.

| Method | Frozen questions with a hit | Frozen new gold | Known-anchor new gold |
| --- | ---: | ---: | ---: |
| Question vector | 21/106 | 21 | 2/11 |
| Question and anchor vectors | 20/106 | 20 | 5/11 |
| Learned types | 15/106 | 15 | 7/11 |
| Learned evidence utility | 21/106 | 22 | 7/11 |
| Utility and predicted types | 19/106 | 20 | 7/11 |

Two ask-to-forget questions have a rule-missed explicit directive in the frozen test. Both utility models recover one directive, and the two vector arms recover zero. In the known-anchor diagnostic, the utility arms recover five of seven rule-missed directives and the question and anchor vector arm recovers two. In one frozen case the question vector selects an earlier desk-setup request from the annotated episode, while the utility scorer retrieves the explicit forget request. The annotation treats both as evidence turns. The small directive subset and retrieval-only outcome limit conclusions about correct forgetting.

## Reproduce

```powershell
node --experimental-strip-types evals/associative-gnn/adjacency-discovery.ts --dataset personamem --benchmark D:/Github/.benchmarks --out D:/Github/.benchmarks/results/nmg-adjacency-personamem-20261127
```

The JSON records the input digest, exact-alignment counts, held-out personas, both starting points, raw selected turns, and directive hits. The summary includes the two primary-evidence strata, updated and stable preferences, and in-memory latency after freezing the primary.
