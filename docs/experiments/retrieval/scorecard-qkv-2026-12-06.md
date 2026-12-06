# NMG matching and evaluation kernels

[简体中文](scorecard-qkv-2026-12-06.zh-CN.md) · [Terms](scorecard-qkv-2026-12-06.terms.yaml)

NMG's $Q$ extracts a matched response, $K$ evaluates it, and $V$ is
the result. Here $V=K(Q(X))$. The symbols describe data dependencies
and operator reuse. The [60-direction catalogue](scorecard-qkv-catalog-2026-12-06.json)
gives each direction's input shape, parameter role, output and slot axis,
compatibility, reconstruction status, and coordinates in the previously
certified [global S20 basis](scorecard-algebraic-basis-2026-12-06.md).

## Typed composition

| Q output axes | Compatible K families |
| --- | --- |
| candidate × field × term | length normalization, saturation and reduction, feedback |
| candidate × token position × term | term presence, distinct-term minimum span |
| candidate × attribute | recency, conditional intent |
| candidate × query-selected anchor × relation | conditional pivot aggregation |
| candidate × interval × endpoint | interval-key presence and BM25, endpoint distance, intersection ratios, cutoff |
| candidate × neighbor × term | pool then saturate, saturate then pool, difference, term-wise or projected maximum |
| candidate × relation × response channel | relation mixing, ordered composition, Krylov residual, resolvent |
| candidate × selected candidate | adjacency maximum or negative Jaccard maximum |
| candidate × chunk | cosine response, maximum/mean and pool calibration |
| candidate × FTS route × expression | route-specific MATCH and lexical mass calibration |
| candidate × signed offset × response channel | masked bank contraction and optional normalization |

The catalogue describes interfaces. Tokenization, MATCH parsers and BM25
reference pools can differ even when two columns share a Q type. Coverage
and proximity can consume the same positional matches, with linear
presence reduction and a nonlinear minimum span respectively. Timestamp
matching can share interval endpoints and intersection length across
event and mention lanes, then divide by the query or record length.
Interval-key frequency scoring adds a distinct length and IDF stage.
Calibrated vector and FTS columns depend on other candidates. Chunk max,
min-span and post-projection neighbor max need query-time nonlinear
reductions. Arnoldi uses query-specific orthogonalization. Feedback
composes a projection, transpose projection, normalization and a second
projection. Dynamic link and redundancy read the evolving selected set.
The existing slot curves are diagonal parameter factors after V.

For shared neighbor terms $T$, let $C$ average neighbors, $h$ saturate
term counts and $w$ supply query weights. The joint lane is
$h(X+CT)w$. The independent lane is $h(X)w+h(CT)w$.
Applying $C$ to neighbor responses after saturation generally gives a
different result. The pair lanes act on $h(X+T)-h(X)$ with a mean,
term-wise max before projection, or neighbor max after projection.
Parameter and execution reuse leave these distinctions intact.

## Full-library bank

For an undirected path with unique consecutive source ordinals, define
$M_{i,\delta,c}=S_{i+\delta,c}$ with lookup restricted to the connected
component. Missing offsets have value zero. All offsets can feed one
masked contraction

$$
V_{i,b}=\sum_{\delta,c}H_{b,\delta,c} M_{i,\delta,c}.
$$

$H$ is a bank parameter indexed by evaluation, offset and channel.
Intervals, sparse taps, Gaussian widths, exponential decay, signed
differences, and mixtures across lexical and vector channels use the
same interface. Boundary normalization is optional and uses absolute
active kernel mass for signed kernels. The tested full-component
kernel spans the connected turn path. A broken turn cannot reconnect
through a missing ordinal or a different session.

With $D$ offsets and $C$ channels an unrestricted bank has $BDC$ scalar
coefficients. A Gaussian lane may instead expose one continuous width
parameter. Its parameter count places no one-dimensional restriction on
the span of the responses as the width varies. The catalogue's operator
families are interface types whose minimality remains open.

On a consecutive path, an exact shell at distance $d$ is the set of
available offsets $-d,+d$. Normalized shell means then equal a masked
box with those two taps. $P^d$ weights walks and can return to the root
or count a vertex several times. An arbitrary graph uses the relation
contraction $V_{i,b}=\sum_{r,c}H_{b,r,c}(P_r S)_{i,c}$, or a shell
operator constructed from actual graph distances. The signed fast path
checks its preconditions and rejects irregular components. Relation
mixing is implemented separately and supports sparse non-path matrices.
[Lean identities](../../../evals/retrieval/scorecard-study/QkvIdentities.lean)
check integer contraction linearity, conditional gather equivalence,
signed offsets on a consecutive coordinate, and a walk counterexample.
The topology assumptions and floating arithmetic are checked in replay
and tests. The Lean statements do not prove a new corpus rank.

The dense execution shares one gather over candidate, offset and channel
and contracts all kernels together. The sparse execution fuses lookup,
mask and weights into CSR of shape $(nB)\times(nC)$, applied to a flattened
response with one sparse matvec. Dense scratch scales as $O(nDC)$ and
dense multiplication as $O(nDCB)$. Sparse application scales with
nonzeros, with one-time plan allocation and compilation.

## Full-corpus results

The 2,639 frozen queries used the same authorized candidates and masks.
We rebuilt 24 directions and retained the existing evaluators or captured
values for 36. Across 282,373 matched profile–query replays the full
20-slot greedy trajectory and Top-20 membership matched. Maximum absolute
and centered score errors were 1.67e-16 and 1.66e-16. The inherited position
and dynamic selection implementations were shared by both sides.

| Centered S20 space | Numerical rank at relative tolerance 1e-10 |
| --- | ---: |
| Original | 53 |
| QKV reconstruction | 53 |
| With eight offset kernels and one relation kernel | 62 |

Median query-local rank rose from 31 to 40. All nine new columns had
nonzero orthogonal residual against the original global span. Relative
residuals ranged from 3.6% for the generalized relation mixture to 99.2%
for the signed turn difference. These are numerical corpus-specific results.
For an identical set of base profiles and perturbation amplitudes, adding
72 configurations using the new kernels to 107 controls raised the
sampled oracle R@20 from 74.854% to 75.205% and added 18 reachable
annotations. The menu is a targeted neighborhood comparison. It supplies
neither a deployment score nor the optimum over prior large menus.

| Eight-kernel execution | P50 | P95 |
| --- | ---: | ---: |
| Repeat offset matching for each kernel | 3.339 ms | 9.880 ms |
| Shared match and dense contraction | 0.560 ms | 1.505 ms |
| Compiled sparse contraction | 0.077 ms | 0.124 ms |

The sparse plan took 2.758 ms P50 to compile, with a maximum retained
size of 2.02 MB per store. Maximum dense gather scratch was 1.68 MB.
Timings cover only the ready-response kernel, excluding storage, token
matching, and final sorting. The shared bank reduces repeated matching
from eight gathers to one. The compiled execution needs no query-time
gathered tensor.

Exact shared lexical parsing across FTS and BM25, raw chunk-vector
reconstruction, complete temporal evaluator replacement, and dynamic
policy refactoring remain outside the verified reconstruction. The
catalogue identifies those conditional or state-dependent contracts
without claiming execution parity for them.
[Results and spectra](scorecard-qkv-results-2026-12-06.json)

The [factorized follow-up](scorecard-qkv-factorization-2026-12-06.md)
generates typed combinations and measures structured ablations.

## Reproduce

Use the [sparse tensor study](scorecard-unified-tensor-2026-12-06.md#reproduce)
for the capture arguments. Regenerate the sparse content sidecar with
the current source so it includes canonical source ordinals.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/capture.py" --repo . --root $bench --tensor-content --out "$run/qkv-content.jsonl"
python -B "$s/qkv_replay.py" --content "$run/qkv-content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --out "$run/qkv-results.json"
lean "$s/QkvIdentities.lean"
```
