# Share the BM25 term kernel and precompute smooth rerank contributions

[简体中文](2026-12-04-fused-bm25-rerank.zh-CN.md)

**Status:** implemented
**Approved:** explicit

## Problem

The smooth reranker combines independently normalized BM25F and QTF scores.
The two components repeat BM25 arithmetic, and the slot loop repeats
candidate arithmetic for features with the same position curve.

## Decision

### BM25 normalization

BM25F and QTF share a saturation function. BM25F passes the sum of its
field-normalized term frequencies as `tf`, with `scaledK1 = k1`. QTF passes
the document term count as `tf`, with `scaledK1 = k1 * lengthNorm`. This is
equivalent to dividing the QTF term count by the length norm before
saturation. The two components keep their own token statistics, IDF, and
query-term multipliers.

For component `j`, let `Uj(d)` be the candidate score computed with
`tf / (tf + scaledK1)` and `Mj = max(Uj)` over the scored pool. The full
BM25 numerator adds the same positive factor `k1j + 1` to every term of
that component. It cancels when the component is normalized.

```text
((k1j + 1) * Uj(d)) / ((k1j + 1) * Mj) = Uj(d) / Mj
L(d; alpha, beta) = (alpha / MF) * UF(d) + (beta / MQ) * UQ(d)
```

`alpha` and `beta` are the weights passed for BM25F and QTF. A disabled
component or a component whose maximum is zero contributes zero. The two
maxima determine the per-pool coefficients after the raw scores are ready.
The score pass then applies those coefficients to the candidate arrays.

### Position curves

For each candidate, precompute the coefficient of every curve. In the
table, feature names denote enabled, unweighted candidate values,
`B_F` and `B_Q` denote the normalized BM25 scores, and `h` is the resolved
`precDecayK`. The slot loop multiplies each coefficient by its curve
and adds the products.

| Curve at slot `k` | Candidate contribution before multiplication |
| --- | --- |
| Constant `1` | `baseScore + recencyStart * recency` |
| Exponential, half-life `max(4, h)` | `bm25fWeight * B_F + coverageWeight * coverage + proximityWeight * proximity` |
| Exponential, half-life `h` | `precStart * (B_Q + intentRatio * intent)` |
| `sigmoid((k - 6) / 3)` | `(recencyPeak - recencyStart) * recency` |
| `sigmoid((k - turnOnsetK) / 2.5)` | `turnMax * (turn + 0.35 * chrono) + conceptMax * concept` |
| `sigmoid((k - sessionOnsetK) / 6)` | `sessionMax * (session + 0.5 * temporal) + lineageMax * lineage` |

The exponential is `2^(-(k - 1) / halfLife)`. For `h >= 4`, both
exponentials are equal, so their contributions are added up front.
For `h < 4`, the `precision` array keeps the QTF and intent contribution
separate from `fine`. The recency weight is affine in its sigmoid, which
puts its start term in the constant contribution. If slots remain after
the first 25 selections, the ranker scores the remaining candidates with
the same formula at slot `60`.

## Alternatives considered

Normalizing the sum of the two raw BM25 scores would let the candidate pool
change their relative weights. Combining term frequencies before saturation
would change the scoring function. Independent normalization retains the
meaning of each configured coefficient.

## Consequences

The default ranker evaluates five basis functions including the constant
term. A precision half-life below 4 adds a separate decay for QTF and intent.
Floating-point regrouping can affect the order of near-tied candidates.

The [compute design](../../design/unified-architecture/compute-engine.md)
describes where the ranker runs.
