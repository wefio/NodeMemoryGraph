# Share live response channels and evaluate packed lexical terms

[简体中文](2026-12-08-live-retrieval-operators.zh-CN.md)

**Status:** implemented
**Approved:** explicit

## Problem

The full SQLite candidate extent removed admission truncation but still paid
for feature generation across every eligible row. Experiments also needed the
same live candidate extent for independent lexical, vector and combined arms.

## Decision

Preserve the full-snapshot default and let the graph choose its inputs. A
lexical-only reader skips the vector scan and a vector-only reader skips the
BM25 read. Production hybrid evaluation retains its existing eligibility
filters and hard result limit. The raw channel baselines bypass the later
temporal and neighborhood ranking additions.

The position-sensitive production readout now uses lossless packed keys for
two UTF-16 code units. A tagged union keeps all other term keys as strings.
BM25F uses a distinct-term set, QTF preserves frequencies, and both retain
query-specific cohort statistics and score normalization. The string-key path
remains available as `smooth-ksensitive-conservative`.

Use `grouped_retrieval_features` as a common dependency of optional residual
nodes. The profile mixture folds the average of nine symmetric profiles into
one projection before subtracting the first-slot score. RankNorm and TensorIDF
operate on the explicitly supplied grouped coordinates. The signed offset
bank uses contiguous source-session runs and excludes gaps and ambiguous
duplicate ordinals. The remaining coordinates from the research traces keep
their own ownership.

Register length-density and lexical Noisy-OR budget plans. Both operate before
materializing selected source evidence. Their budget charges statement UTF-16
length; the existing surface contract still controls rendered context.

Optional channel topology recipes expose independent Offset coordinates to
TensorIDF/PoolA, RankNorm and a reduced bidirectional direction. Their
explicit score outputs preserve score gaps for the budget selector. The
existing result contract still hydrates only the selected evidence. The
packed production recipe remains the regression control for these recipes.

The projection owns the ordered IDs for its lifetime. This saves repeated full-query allocations without caching arbitrary filters. Ranking, hypergraph matching and recall context share one lazily initialized word segmenter per module instance. Each call retains its own input and iterator.

Group hydration reads by entity kind inside one snapshot. Flush when all lanes arrive or on the next event loop turn if a lane exits early. Keep each input page intact when combining reads so SQLite ordering remains stable. Release the page after distribution to bound the lifetime of shared rows.

## Alternatives considered

The alternate eligible SQL vector scan preserves exact scores, but its vector
phase was similar or slower in paired samples. Deferring node hydration
reduces node reads and offers limited latency relief on these fixtures. The
bounded engine-local lexical cache improves warm medians and worsens observed
tail latency, so it remains opt-in. These alternatives preserve the candidate
extent and are available for separate physical-plan measurement.

## Consequences

Automatic retrieval prepares lexical hits opportunistically only for graphs
that can consume the indexed shortlist. HTTP skips query embedding for a
lexical-only graph. Identity, scope and evidence selection continue to use the
existing engine contracts.

[Live operator frontier](../../experiments/retrieval/live-retrieval-operators-2026-12-08.md)

## Deferred

The full 58/67-column response generator, shared Q/M geometry, Bidir, OBLR and
the exact Simp3/Simp4 recipes still require their original inputs. QKV adaptive
expansion, query-region reprojection, DPP and OED remain in the research
registry. SQLite still constructs candidate memory records before feature
evaluation. Deferred node reads alone do not provide a columnar content store.
