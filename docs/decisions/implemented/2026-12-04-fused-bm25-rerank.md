# Share the BM25 term kernel and precompute smooth rerank contributions

[简体中文](2026-12-04-fused-bm25-rerank.zh-CN.md)

**Status:** implemented
**Approved:** explicit

## Problem

The smooth reranker combines independently normalized BM25F and QTF scores.
The two components repeat BM25 arithmetic, and the slot loop repeats
candidate arithmetic for features with the same position curve.

## Decision

Use one weighted BM25 function with a shared inverse document frequency and
term-frequency saturation kernel. Compute each component with its own token
statistics and pool maximum. Omit the positive saturation numerator factor
that cancels in per-component normalization.

Precompute each candidate's static contribution and the coefficient of each
position curve. The turn sigmoid covers turn, chronology, and concept. The
session sigmoid covers session, temporal, and lineage. The constant term in
the recency weight joins the base score.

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
