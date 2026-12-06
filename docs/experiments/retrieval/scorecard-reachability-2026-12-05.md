# Reachability of position-sensitive reranking

[中文](scorecard-reachability-2026-12-05.zh-CN.md) · [Terms used](scorecard-reachability-2026-12-05.terms.yaml)

The four scorecard multipliers in [#221](https://github.com/wefio/NodeMemoryGraph/pull/221) give a per-query optimum in **[65.758%, 66.234%] R@20** over the continuous box `[0.5, 1.5]^4`. The original grid achieves 65.750%. Free selection from the same pools achieves 87.102%. The interval establishes the limit of this weight box on the frozen benchmark. Each query receives its own oracle weights.

## Scoring map and rank

Fix a query, its ordered pool of $n$ candidates, and pool statistics. Let $A=[a_0,a_f,a_r,a_t,a_s]\in\mathbb R^{n\times5}$ be the captured coefficients. The fine coefficient combines separately normalized BM25F and BM25 QTF, query coverage, proximity, and intent. The base includes the retrieval score and fixed recency intercept. The last three columns combine recency amplitude, turn with concept, and session with temporal and lineage signals. $A=XM_0$ describes the grouping after producing $X\in\mathbb R^{n\times p}$ from term counts and positions, pool document frequencies, timestamps, and structural relations. See the [fused BM25 decision](../../decisions/implemented/2026-12-04-fused-bm25-rerank.md) and [the #221 experiment](low-rank-scorecard-mixing-2026-12-04.md).

Let $B\in\mathbb R^{5\times K}$ have one row per position curve, with $B_{0k}=1$. With $D(\lambda)=\operatorname{diag}(1,\lambda_f,\lambda_r,\lambda_t,\lambda_s)$, the frozen scoring map is

$$
S(\lambda)=AD(\lambda)B,\qquad
i_k=\arg\max_{i\notin\{i_1,\ldots,i_{k-1}\}} S_{ik}(\lambda).
$$

Ties go to the earlier candidate in input order. The query determines $A$ and may determine $\lambda$. Curves are shared across queries. Their grouping gives the algebraic rank bound of five independently of correlation. At relative SVD threshold $10^{-6}$ both $A$ and $S_{1:20}(\mathbf{1})$ had rank four on 941 questions and five on 1,698. Some pools have zero recency amplitude. In PersonaMem each session column varies by less than $5\times10^{-16}$ within its pool. The spectra are

$$
\sigma(B_{20})\simeq(6.54,2.08,.233,.0832,.000458),\qquad
\sigma(B_{100})\simeq(17.3,3.36,1.52,.235,.134).
$$

The fifth-to-first ratio at the head is about $7\times10^{-5}$ in the captured scaling. No within-pool pair of grouped columns had $|\rho_{\mathrm{Pearson}}|>.95$ when the product of their centered norms exceeded $10^{-12}$. This leaves raw-feature correlation open. Removing directions and measuring retrieval tests the task-effective dimension.

## Fixed-prefix reachability

For a proposed prefix $p_1,\ldots,p_K$, let $p_{<k}=\{p_1,\ldots,p_{k-1}\}$. Each rival $j\notin p_{<k}\cup\{p_k\}$ contributes one constraint. Write $a_{i,1:4}$ for the four tunable coefficients:

$$
\bigl[(a_{j,1:4}-a_{p_k,1:4})\odot B_{1:4,k}\bigr]^\top\lambda
\le a_{p_k,0}-a_{j,0}.
$$

Require $<$ when $j$ precedes $p_k$ in the input. Together with the box, these halfspaces characterize the prefix exactly. The region of each remaining winner in weight space comes from intersecting its pairwise support inequalities. Equivalently the winner maximizes a linear functional in augmented feature space with normal $(1,B_{1:4,k}\odot\lambda)$ on the convex hull of the remaining candidates. The same $\lambda$ must satisfy every slot in the prefix.

For strict comparisons let $s$ mark their rows. Maximize $\epsilon$ subject to $C\lambda+s\epsilon\le b$ and require $\epsilon>0$. With no strict rows, solve closed feasibility directly. An inconsistent closed system has a Farkas certificate $y\ge0$, $C^\top y=0$, $y^\top b<0$. A strict-only obstruction can use $y^\top b\le0$ and $y^\top s>0$ in place of $y^\top b<0$. Positive closed-certificate weights on $m$ rows of rank $m-1$ certify an irreducible infeasible subsystem (IIS). Every proper subset has linearly independent normals and can satisfy its right-hand sides with equality.

SciPy/HiGHS proposes primal witnesses and dual supports. Witnesses and certificates are checked with exact rationals using the captured binary64 entries as their exact inputs. A numerical result without a verified witness or certificate is unresolved. The criterion is exact for the real-valued linear form with this tie order. Production evaluates the form with rounded operations. The identity prefix agreed on all 2,639 questions, and the best sampled witnesses agreed with the rounded replay on coverage. [SciPy HiGHS](https://docs.scipy.org/doc/scipy/reference/generated/scipy.optimize.linprog.html) · [MOSEK Modeling Cookbook](https://docs.mosek.com/modeling-cookbook/linear.html)

## Coverage, bounds, and loss

For query $q$, let $G_q$ be the existing gold annotations and $E_q(i)\subseteq G_q$ the annotations matched by candidate $i$ under the unchanged #221 evaluator. Coverage of a prefix is $|\bigcup_{i\in p}E_q(i)|$. Sum each numerator and denominator within corpus and average the five corpus recalls equally.

For a weight space $\Lambda$, compute $R_{\mathrm{model}}(\Lambda)$ by maximizing coverage separately per query. Specifying only a desired gold coverage level leaves a union of prefix regions and a combinatorial search. It does not produce a single LP. If candidates can be selected freely, the problem is maximum coverage. Its MILP assigns $z_i,y_e\in\{0,1\}$, with $\sum_i z_i\le K$, $y_e\le\sum_{i:e\in E_q(i)}z_i$, and objective $\max\sum_e y_e$. Here the union of the pool matches at most 17 gold annotations per question. Picking one witness candidate for each of those annotations gives the exact free-selection optimum at $K=20$ without a solve. [SciPy MILP](https://docs.scipy.org/doc/scipy/reference/generated/scipy.optimize.milp.html)

The discrete arm exhausts $\{0.5,1,1.5\}^4$ in the original rounded replay. The continuous lower bound adds 256 scrambled Sobol points (seed 221) in the same box and verifies the winning witnesses. For the upper bound, a candidate cannot occupy slot $k$ if at least $k$ other candidates each have a strictly greater score throughout the box at that slot. At most $k-1$ can already have been removed. The minimum of each affine score difference over the box is at an endpoint in each coordinate. Outward-rounded interval arithmetic certifies positive minima. Evidence is ruled out when every candidate matching it is ruled out at every slot. The remaining evidence count is an upper bound; some surviving items may be mutually incompatible. On 2,613 questions the upper and lower hit counts agree.

| Frozen setting | Macro R@20 | Evidence hits summed across corpora |
| --- | ---: | ---: |
| Actual default | 64.461% | 3,062 |
| Best per query on the original 81-point grid | 65.750% | 3,142 |
| Continuous box, witnessed lower bound | 65.758% | 3,143 |
| Continuous box, proved upper bound | 66.234% | 3,170 |
| Free selection from the same pools | 87.102% | 4,506 |
| All annotated evidence | 100% | 5,365 |

The strategy gap $R_{\mathrm{model}}-R_{\mathrm{actual}}$ is **[1.297, 1.772] pp**; the expression gap $R_{\mathrm{pool}}-R_{\mathrm{model}}$ is **[20.868, 21.344] pp**. The fixed-pool gap $1-R_{\mathrm{pool}}$ is **12.898 pp**. Of 5,365 annotations, 859 have no pool match and zero are lost to the Top-20 capacity within the pool. Across corpora 1,336 pool-present annotations are proved unreachable in the box; another 27 lie between the two bounds. These are optimization bounds for the recorded benchmark, so they quantify neither sampling error nor the recall of an implementable weight chooser.

## Failure cases and the first expansion

The case sample uses seed-4317 user/conversation folds 0–3. It selects up to three cases per corpus and stratum by deterministic hash. The two strata contain missed annotations ruled out by the box and missed annotations surviving the upper-bound screen. The probe preserves the first 19 production picks and inserts the highest production-ranked candidate for an eligible missed annotation at slot 20. A companion probe fixes those removals and tests only slot 20. Fold 4 has no case selection or hypothesis development. It remains available for validation of feature changes.

Of 23 proposals, 22 have closed Farkas certificates and one is unresolved. All 22 have a blocker at slot 20 even when the first 19 removals are given. For `locomo_8_44`, rival 15 beats proposed candidate 85 throughout the box after those removals. Its comparison plus the four endpoint rows yields $0\le-2.0098\ldots$. In `locomo_4_36` the proposed evidence survives the global screen, but rival 11 blocks candidate 18 with the production removals ($0\le-0.04449\ldots$). The certificate leaves alternate prefixes open. In `locomo_8_64` the proposed swap would replace the last witness of another annotation, so the coverage change is zero. This distinguishes a local ordering conflict from a coverage improvement.

Across the full replay, **243 evidence annotations** have at least 20 componentwise dominators for every matching candidate. Each dominator is at least as strong in all five captured scores and strictly stronger in at least one. Even arbitrary strictly positive position weights, including a tunable base, leave these annotations out. This obstruction holds with the captured grouping and a candidate-independent linear score at each slot. Separate pre-fusion features may break it; a positive monotone transformation of the same five coordinates preserves it.

First separate pre-fusion scores under the current curves, then expose the constituents of the base score. Record which rival differences acquire separating directions, compare coverage bounds, and validate on fold 4 under the same matching rule.

| Expansion | Inclusion and diagnostic |
| --- | --- |
| Grid to continuous box | Exact inclusion. Both keep base and curves fixed. Measured here. |
| Independent pre-fusion weights | Tie the independent weights back to the four groups to embed the box; leave the base fixed. Detects interference inside each group. |
| Adjustable base | Include the fixed base as a feasible choice. Distinguish changing its magnitude from separating lexical and semantic inputs. |
| Independent position weights | Include the preceding tied curves as feasible columns of the weight matrix. The five-card positive-dominance result bounds the grouped version. Free coefficients introduce a larger family of prefixes. |
| More general transforms | An invertible linear change of coordinates alone preserves the column span and reachable scores when weights transform inversely. Extra retained directions in $X$, genuinely new statistics, nonlinear projections, or dependence on the selected set can change the space. A rank cap can remove score matrices. |

## Candidate statistics from information retrieval

The first literature pass suggests three distinct ablations. Their published results concern their own collections and objectives.

1. Reuse a per-term saturation function $h_k(x)=(k+1)x/(k+x)$ with normalized term frequency $x$. BM25F pools weighted normalized field counts before saturation. BM25L shifts the normalized input on matched terms; BM25+ changes the matched-term lower bound outside saturation. These reuse term counts, length and document frequencies. They can add nonlinear candidate columns relative to the current aggregates while reusing the same raw information. BM25T fits term-specific saturation from corpus term-frequency statistics, and BM25-adpt fits it from information gain over frequency thresholds. Preserve the constituent TF/length/IDF signals before trying variants. [BM25F](https://doi.org/10.1145/1031171.1031181) · [BM25L](https://lintool.github.io/robust04-analysis-papers/p1103-lv.pdf) · [BM25+](https://www.cse.cuhk.edu.hk/irwin.king/_media/presentations/2011_cikm_lower-bounding_term_frequency_normalization.pdf) · [BM25T](https://lintool.github.io/robust04-analysis-papers/Lv-Zhai2012_Chapter_ALog-LogisticModel-BasedInterp.pdf) · [BM25-adpt](https://doi.org/10.1145/2063576.2063871) · [Comparative reproduction](https://pmc.ncbi.nlm.nih.gov/articles/PMC7148026/)
2. Compare ordered term spans and phrase/field matches against the existing proximity score. These retain positional distinctions that bags of terms cannot recover. Axiomatic checks such as the effect of adding an otherwise missing query term can isolate which inputs or normalizations change a desired ordering. [Tao and Zhai](https://timan.cs.illinois.edu/czhai/pub/sigir07-prox.pdf) · [Fang, Tao and Zhai](https://www.eecis.udel.edu/~hfang/pubs/sigir04-formal.pdf)
3. To test redundancy among picks, use a label-free proxy for marginal query-aspect coverage conditioned on the already selected set. xQuAD supplies an established comparison. Frozen benchmark gold can measure coverage after ranking. The production signal must be available from the query and candidates alone. [Santos, Macdonald and Ounis](https://ra.ethz.ch/cdstore/www2010/www/p881.pdf)

After these comparisons, estimate position curves using freely varying or lightly regularized columns on discovery data. Compare held-out retrieval under the unrestricted and compressed matrices. SVD diagnoses energy and spectrum; nonnegative factors require a nonnegative model, and sparse dictionaries or symbolic regression can offer alternative descriptions. Basis vectors are non-unique under suitable coordinate changes. An approximation $\widehat S$ preserves a given greedy choice when its entrywise errors on the remaining candidates are smaller than half that slot's winning margin. Small reconstruction error alone supplies no recall guarantee.

## Cutoff and feature-split follow-up

The follow-up captures the existing terms before grouping and verifies that the grouped coefficients, candidate order, exact matching and scores reproduce the frozen inputs on all 2,639 queries. The identity profile for both splits reproduces every original Top-20 prefix. The [results and cohort manifest](scorecard-geometry-2026-12-05.json) list the 243 blocked annotations by corpus, question and gold index. Contracts and code in the production reranker remain unchanged.

### Rank-four replay

For each $K$, the first rank-four replay uses $A_q(B_K)_4$. The second uses $(H_qA_qB_K)_4$, where $H_q=I-\mathbf{1}\mathbf{1}^\top/n_q$ subtracts each score column's mean. Column offsets leave the ranking invariant. The subscript 4 denotes truncated SVD. The candidate-score implementation factors $H_qA_q=Q_qR_q$ and truncates the smaller $R_qB_K$. These are approximations of the default scoring surface adapted to the given cutoff. The baseline is the actual frozen ranking.

| Cutoff | Macro recall, all three arms | Questions with changed prefix, curve truncation | Questions with changed prefix, score truncation |
| --- | ---: | ---: | ---: |
| 5 | 46.750% | 0 | 0 |
| 10 | 56.668% | 0 | 0 |
| 20 | 64.461% | 6 | 5 |
| 100 | 83.076% | 1,673 | 35 |

The three arms recover the same gold annotations on every question at all four cutoffs. At $K=20$, the ranking-margin check clears 52,751 of 52,780 slots after curve truncation and 52,759 after score truncation. On held-out fold 4, both truncations preserve all Top-20 prefixes. Curve truncation yields one negative coefficient at $K=20$ and twelve at $K=100$. Neither SVD arm enforces the original positive weight cone. Rank four was enough to preserve measured evidence coverage for the current default on these pools. Preserving its ordering is more demanding, especially when compressing curves through slot 100. The experiment does not establish a minimum dimension or evaluate rank four after adding further useful signals.

### Splitting the existing terms

Write $C_q\in\mathbb R^{n_q\times14}$ for the default weighted contributions before grouping, with separate columns for the base retrieval score, recency intercept, five fine terms, recency amplitude, three turn terms and three session terms. This gives 13 distinct underlying signals because two columns use the same recency delta. Let $G$ map each column to its original curve. Independently weighting terms changes the selected directions in candidate space while retaining the original position functions:

$$
S_q(\lambda)=C_q\operatorname{diag}(\lambda)G B_K,
\qquad \operatorname{rank} S_q(\lambda)\le5.
$$

The first split keeps the original combined base fixed. The second separates and independently scales the recency intercept, with the combined retrieval score still fixed. The experiment leaves the lexical and semantic constituents of the retrieval score fused.

An annotation escapes positive dominance if at least one matching candidate has fewer than 20 strict componentwise dominators. The sensitivity count also admits possible dominators with up to $10^{-12}$ of deficit in a weak comparison, and still requires a strict advantage on some coordinate. This gives a conservative check against tiny differences in the captured scores. The box screen applies the same outward-rounded dominance proof as before using each term's original curve and multiplier in $[0.5,1.5]$. A surviving annotation would still need a reachability witness.

| Score representation | Escapes positive dominance | Escapes with near-tie sensitivity | Survives the box screen | Verified Top-20 witness |
| --- | ---: | ---: | ---: | ---: |
| Five grouped scores | 0 / 243 | 0 / 243 | 0 / 243 | 0 / 243 |
| Split terms, fixed original base | 104 / 243 | 90 / 243 | 0 / 243 | 0 / 243 |
| Also split the recency intercept | 104 / 243 | 90 / 243 | 0 / 243 | 0 / 243 |

On held-out fold 4, both splits clear the first screen for 14 of 36 annotations, or 13 with near-tie sensitivity. The second screen certifies that **all** cohort annotations remain out of Top-20 throughout the tested box. Thus the grouping accounts for part of the coordinate dominance, and the observed change in dominance is insufficient at the existing weight scale.

The profile search adds 256 scrambled Sobol points per space (seed 222) to the 81 original or tied profiles. Choose one profile by macro recall on folds 0–3 and replay it on fold 4. For comparison the per-query oracle chooses among the same 337 profiles using the known labels.

| Fold-4 replay | Macro R@20 | Evidence hits |
| --- | ---: | ---: |
| Default | 65.916% | 711 |
| Grouped global profile | 66.088% | 713 |
| Split global profile, either split | 66.198% | 715 |
| Grouped sampled oracle | 67.497% | 733 |
| Split sampled oracle, either split | 67.753% | 736 |

Both split global profiles selected the same tied turn multiplier of 1.5, already expressible by the grouped model. The empirical oracle difference shows that the independent terms can change coverage outside the blocked cohort. On the full capture the best sampled grouped, split, and split-intercept values are 65.758%, 66.031%, and 66.061%. These maxima concern the sampled profiles. The global result supplies no evidence that independent weights improve deployable recall on their own.

The next diagnostic is to test wider relative coefficients and separate the existing retrieval inputs on the same cohort. A widened positive space can only admit annotations that have escaped coordinate dominance. Stable failures after those controls are candidates for positional statistics, feature interactions, or selection-dependent signals. Compare compression after a larger model quantifies which separating directions can be kept in a compact score space.

## How far the newly separating directions reach

The [widening experiment](scorecard-widening-2026-12-05.json) holds the original base and position curves fixed and expands the allowed positive multipliers for the other terms. It compares the five grouped scores with the independent terms on the same 243 annotations. Each multiplier is shared across rank positions. The split search includes the tied grouped profiles, the previous grid and draws, 256 additional log-Sobol draws per wider box (seed 223), and single-coordinate endpoint changes. The search verifies greedy Top-20 witnesses with exact rational comparisons. The per-slot dominance screen rules out annotations over an entire box, including unsampled weights.

| Multiplier box | Grouped: reachable | Split: witnessed lower bound | Split: proved upper bound |
| --- | ---: | ---: | ---: |
| $[0.5,1.5]$ | 0 | 0 | 0 |
| $[1/4,4]$ | 0 | 1 | 1 |
| $[1/16,16]$ | 0 | 5 | 8 |
| $[1/64,64]$ | 0 | 10 | 10 |

The widest box therefore admits exactly **10 of 243** annotations, including **10 of the 104** that escaped componentwise dominance upon splitting. The 10 consist of three BEAM and seven PersonaMem annotations, and two belong to fold 4. The grouped positive model remains blocked even beyond these boxes by the original componentwise certificates. For the split model, the result of ten is exact on this box and leaves larger scales open. Summing the best verified cohort coverage of one profile per query also yields ten. The replay keeps the same five position curves, so the additional reachability uses a change of directions within a rank-at-most-five scoring matrix.

All ten annotations have a single-coordinate witness that raises `chronology`, keeping the other multipliers at one. No other coordinate produced a verified witness by itself in the endpoint probes. This existing component scores temporal neighbors of top-ranked anchors within state, node or session groups, using absolute step distance. The probe isolates a useful separation from the existing turn and concept terms. It does not establish that the signal identifies the time relation requested by the query. [Chronological neighbor operator](../../../src/engine/operators/bm25f-neighborhoods.ts)

In the same fold-4 diagnostic, global profiles are selected on folds 0–3 once per box and representation. The first objective maximizes macro R@20. The second maximizes cohort hits and breaks ties with macro R@20. The widest box has 1,129 grouped and 2,219 split sampled profiles. The same held-out fold was used in prior comparisons.

| Fold-4 replay in the widest box | Macro R@20 | All evidence hits | Blocked-cohort hits |
| --- | ---: | ---: | ---: |
| Default | 65.916% | 711 | 0 |
| Grouped, selected for macro recall | 66.065% | 713 | 0 |
| Split, selected for macro recall | 64.912% | 695 | 1 |
| Split, selected for cohort hits | 63.858% | 683 | 2 |

The two witnessed fold-4 items can both be recovered by a fixed profile, with a net loss of 28 hits at that cohort-targeted operating point. The single-coordinate control at `chronology ×16` also recovers both, with R@20 of 64.557% and 692 hits (a net loss of 19). At ×64 it still recovers two, with R@20 of 63.482% and 677 hits. The per-query sampled oracle reaches 72.228% grouped and 73.894% split on fold 4. Those label-informed maxima are empirical lower bounds on the overall model optimum, distinct from the exact ten-item result on the blocked cohort. The single-coordinate control measures the trade-off from applying this direction to all queries.

To refine an unresolved case, the equality $S_{ik}(\lambda)=S_{jk}(\lambda)$ at slot $k$ defines a hyperplane. Within an open cell of the arrangement over all slots, pairwise orders and the greedy prefix are fixed. A bounded box and deterministic ties additionally require checking feasible faces. Demirović et al. use transition hyperplanes to enumerate ranking outcomes in their predict-and-optimize setting. The greedy position-dependent problem here has a separate family of hyperplanes at each slot; their result does not make unrestricted enumeration cheap. The dominance screen prunes at the evidence level, and the earlier exact prefix LP can examine specific surviving prefixes or their conflicts. [Demirović et al., IJCAI 2019, §§4.1–4.3](https://ijcai.org/proceedings/2019/151)

## Exact local analysis along the chronology axis

Fix every multiplier except chronology at one and write $s_{ki}(t)=a_{ki}+t b_{ki}$. At any current boundary, compute the prefix just to its right, using larger slope to resolve tied lines. While that prefix holds, a challenger can replace its winner at slot $k$ only by crossing with a larger slope. The next boundary is the earliest such crossing over the available rivals at each slot. Recompute the prefix after every crossing and evaluate the point itself with the original input-order tie rule. This visits every open greedy-prefix cell of the slice and its endpoints. Scores and crossings use exact dyadic inputs and rational comparisons.

The [local result](scorecard-local-axis-2026-12-05.json) records 851 open cells across the nine queries whose ten annotations survived the widest-box proof. The 233 ruled out even in that full box cannot appear on this slice. A lossless hit preserves all annotations matched by the corresponding query's default Top-20.

| Multiplier box | Exactly reachable along chronology | Reachable along chronology with no original evidence displaced | Full independent model, lower–upper |
| --- | ---: | ---: | ---: |
| $[0.5,1.5]$ | 0 | 0 | 0 |
| $[1/4,4]$ | 1 | 1 | 1 |
| $[1/16,16]$ | 5 | 4 | 6–8 |
| $[1/64,64]$ | 10 | 8 | 10 |

On this frozen cohort, a **common** chronology multiplier reaches all ten precisely from just above $23.310951$ through 64. Of these, eight preserve all their original evidence on a common interval from just above $23.310951$ through $25.720168$. The decimals approximate rational endpoints in the artifact. For `personamem:521:18`, the first change near $21.710754$ switches the winner at slot 5 from candidate 2 to 22. Candidate 66 then enters at slot 20. Altering the early removal changes the attainable later prefix.

In the three cases unresolved at ×16, the fixed-prefix LP finds one new witness. The chronology-only threshold of `personamem:136:240` is just above $16.638139$. Independently weighting the terms inside $[1/16,16]$ makes that ordered prefix feasible. In another probe for the same query, a comparison at slot 11 rules out the sampled prefix, yet the last-slot LP witness reaches the annotation at rank 19 under a different prefix when replayed from the beginning. The two witnesses also reach ranks 20 and 19 in the rounded split-score replay. For the other two queries, the tested prefixes have exact infeasibility certificates, leaving alternate prefixes unresolved. The wider experiment's $[5,8]$ therefore tightens to **[6,8]**.

### Expressible orders and query-conditioned selection

For a feature family $\mathcal F$ and the same per-query weight space $\Lambda$, compare the oracle $R^*_{\mathcal F}$ over $\Lambda$ with the replay $R_{\pi,\mathcal F}$ of a frozen selector $\pi(q)\in\Lambda$ on independent queries. An increase in $R^*_{\mathcal F}$ measures added capacity. The gap $R^*_{\mathcal F}-R_{\pi,\mathcal F}$ measures the selection opportunity within that capacity. Oracle bounds $[L,U]$ give the selection-gap interval $[\max(0,L-R_{\pi,\mathcal F}),U-R_{\pi,\mathcal F}]$. The local chronology intervals were selected with annotations and measure capacity. A selector experiment would use observable query or pool features, with label-based tuning confined to discovery data. The existing fold-4 replay remains a diagnostic; a fresh split would give an independent test of a temporal policy.

TBM25 treats normalized intervals as exact tokens, so its added input is a temporal frequency distribution. TMSM instead aggregates distances from pairs of query and document intervals and converts the aggregate distance to similarity. The paper compares different granularities and distances, including asymmetric coverage. The proposed NMG controls are interval-token TBM25 and separate endpoint-distance and asymmetric-coverage features. Keep query-relative before/after as a separate, intent-conditioned contrast. Measure their effect on local constraints and oracle coverage before evaluating a selector. [Rizzo, Brucato and Montesi, §§4–5, 8](https://cris.unibo.it/bitstream/11585/895602/3/Ranking_Models_for_the_Temporal_Dimension_of_Text__Final_.pdf) · [Piryani et al., survey](https://arxiv.org/abs/2505.20243)

NMG already tokenizes the structured event date for BM25F, can recall candidates from a query-derived event window, and scores neighbors of high-ranking chronological anchors. The new contrast is the relation between **the interval requested by the query** and **the interval carried by the evidence**. Compare against those existing paths. Preserve separate provenance for record time, event time, and fact validity. Missing event or validity information should remain observable as missing in the ablation. [BM25F and chronology](../../../src/engine/operators/bm25f-neighborhoods.ts) · [Temporal recall](../../../src/engine/search-compute-graph.ts)

## Temporal interval ablation

The [temporal replay](scorecard-temporal-2026-12-05.json) verifies the same candidate order, coefficient matrix and evidence matches for every frozen query before adding date features. One explicit absolute date, month, year or recognized range can supply a query interval. There is no guessed reference year for relative dates. Candidate intervals come from either the UTC calendar day of the structured event field or explicit intervals in the statement. Undated candidates get zero signal. A statement mention can refer to a different event. No record creation time or inferred fact validity is used as a substitute.

For bounded queries, compare exact interval-token membership, membership at the query's calendar grain, a pool-local one-token TBM25 adaptation of each, endpoint proximity, and asymmetric coverage. Grain matching maps an interval to a month or year only if it fits within the bucket. The TBM25 controls preserve multiplicity, temporal length normalization, and IDF. They divide by a ceiling based only on pool size, so IDF still changes the score scale across queries. The endpoint signal is $\exp[-(|a_q-a_d|+|b_q-b_d|)/(2\max(7,|Q|))]$ in days. Coverage uses $|Q\cap D|/|Q|$ and $|Q\cap D|/|D|$ separately. Each geometric column takes the maximum across a candidate's intervals. Open queries use a separate proportion of candidate days on the requested side of the date. For “as of,” this is an occurrence cutoff. Fact validity remains unmeasured. [Rizzo, Brucato and Montesi, §§4–5](https://cris.unibo.it/bitstream/11585/895602/3/Ranking_Models_for_the_Temporal_Dimension_of_Text__Final_.pdf)

Each arm adds one term $\lambda f(q,i)$ to every position, leaving the default score fixed. The shared base curve absorbs the added term, so the position-score matrix still has rank at most five. The finite replay tries weights $0,1/8,1/4,1/2,1,2,4$. Each feature's weight and the global or scope-conditioned choices use folds 0–3, then replay on the same diagnostic fold 4. The per-query maximum within this menu is a lower bound on a larger temporal model's optimum.

| Fold-4 replay | Macro R@20 | Evidence hits | Added / displaced |
| --- | ---: | ---: | ---: |
| Default | 65.916% | 711 | 0 / 0 |
| Structured exact-token TBM25 | 65.916% | 711 | 0 / 0 |
| Structured grain membership | 65.964% | 712 | 2 / 1 |
| Structured grain TBM25 | 66.011% | 713 | 2 / 0 |
| Structured query coverage | 65.916% | 711 | 0 / 0 |
| Structured record coverage | 65.964% | 712 | 2 / 1 |
| Structured endpoint proximity, weight 2 | 66.058% | 714 | 3 / 0 |
| Scope-conditioned selector / sampled oracle | 66.058% | 714 | 3 / 0 |

Only **362/2,639** questions supply an interval or cutoff under this extractor, including **128** on fold 4. Only LoCoMo has structured event days in the frozen pools, and all three fold-4 gains come from it. HaluMem supplies 233 explicit query scopes, with statement intervals on 2,520 of 37,818 candidate occurrences. The statement-derived arms and cutoff arms were never chosen on discovery. The scope-conditioned selector uses the same endpoint arm for day and range queries and leaves all other scopes on the default. For a query and structured day records, exact TBM25 is a positive rescaling of membership whenever it matches, and the two overlap ratios are also proportional for a fixed query. Those arms can differ under fixed weight budgets or across queries without separating more candidates within that query.

Only seven of the 243 blocked annotations have a usable query scope. Appending any one of the temporal columns removes componentwise dominance for three annotations. With the default score fixed, exact endpoint pruning and one-dimensional prefix sweeps show that **two** can reach Top-20 for a weight in $[0,4]$, both while preserving that query's default hits. The structured endpoint witness is in LoCoMo and belongs to the 94 annotations that remained blocked after widening the old split. The statement-cutoff witness is in HaluMem. Both appear in discovery. The frozen selector recovers the first in discovery and no cohort item in fold 4.

## Neighborhood scoring, propagation, and evidence return

The [matched neighborhood replay](scorecard-neighborhood-2026-12-05.json) checks the same ordered candidate pools, coefficients and gold matches for all 2,639 questions. An undirected edge connects two candidates only when they have the same recorded session and the absolute difference of their integer turn ordinals is one. A missing candidate cannot bridge a gap. All queries have edges in this capture, with 358,100 directed edge occurrences. The graph, BM25 tokenizer, candidate pool, and output budget are shared across arms. One evidence record consumes one of the 20 slots.

### Score controls

Use the statement tokenizer from incremental BM25. For candidate $i$ let $x_{it}=\mathrm{tf}_{it}/(1-b+b\ell_i/\bar\ell)$, with $k_1=1.5$, $b=.75$, fixed query terms and pool DF. Let $F_q(x)$ sum the IDF-weighted saturation $h(x)=(k_1+1)x/(k_1+x)$, divided by a common ceiling for the sum of two fields. Let $P$ average the neighbors of each non-isolated vertex and keep isolated scores via self-loops. Let $N$ be $P$ with its isolated rows zeroed. With neighbor field $y=Nx$, the score controls are

$$
s=F_q(x),\qquad L=s+F_q(y),\qquad J=F_q(x+y),\qquad R=J-L.
$$

$L$ independently saturates the anchor and the aggregate neighbor field. $J$ uses BM25F-style field pooling before saturation. The strictly post-score control is $s+Ns$, which saturates each neighbor separately. For one term, the exact joint residual is

$$
h(x+y)-h(x)-h(y)=
-\frac{(k_1+1)xy(2k_1+x+y)}{(k_1+x)(k_1+y)(k_1+x+y)}.
$$

Thus the residual discounts shared terms. Complementary disjoint terms can raise the joint score over the single-record score, but their contribution already appears additively in $L$. To test positive interactions between different terms requires a separate feature, such as a cross-record phrase or a condition that requires multiple query aspects.

Replay $Ps$, $P^2s$, and the fixed mixture $(J+Ps)/2$. $P^2$ counts walks and can return to the starting vertex. To measure independent directions, form $H[s,Ps,\ldots,P^4s]$ where $H$ removes candidate means. Because $P\mathbf 1=\mathbf 1$, $(HPH)^jHs=HP^js$. Modified Gram–Schmidt with reorthogonalization yields the corresponding orthogonal Krylov directions. Replay the first and second innovations at their native residual scale. Orthogonalization preserves the unrestricted span and can change the directions accessible under the sampled, single-arm coefficient constraints.

Each score arm adds one position-independent term with a coefficient from the temporal study's grid. For evidence return, keep the default ranking and let each of its first 1, 3, 5, or 10 anchors add at most one unselected neighbor, chosen by the same frozen rank. Each addition consumes a slot. The added neighbor does not become an anchor. Choose a configuration for each arm and one global configuration on folds 0–3. Fold 4 remains a repeated diagnostic holdout.

### Results at a budget of 20

| Fold-4 arm | Macro R@20 | Evidence hits | Added / displaced |
| --- | ---: | ---: | ---: |
| Default | 65.916% | 711 | 0 / 0 |
| Single-record BM25 addition, discovery chose zero | 65.916% | 711 | 0 / 0 |
| Independent field saturation $L$ | 66.509% | 719 | 14 / 6 |
| Joint field saturation $J$ | 66.470% | 719 | 13 / 5 |
| Joint residual $R$ | 65.822% | 709 | 2 / 4 |
| One-hop propagation $Ps$ | 66.475% | 718 | 12 / 5 |
| Two-hop propagation $P^2s$ | 66.073% | 714 | 5 / 2 |
| Separate scores $s+Ns$ | 66.461% | 718 | 13 / 6 |
| Fixed joint / one-hop mixture | 66.352% | 717 | 11 / 5 |
| First orthogonal innovation | 66.561% | 719 | 13 / 5 |
| Second orthogonal innovation | 65.964% | 712 | 1 / 0 |
| Return a neighbor, ten anchors | 66.058% | 707 | 25 / 29 |

The global discovery choice is $J$ at weight 4. Among the standalone lexical ranks, $s$, $L$, $J$, and $s+Ns$ achieve 54.756%, 57.545%, 57.317%, and 56.927% on fold 4. At additive weight one, $L$, $J$, and $s+Ns$ all reach 66.182%. Both comparisons support a neighborhood signal, with little evidence here that the joint saturation correction improves over independent scoring. The fixed mixture also leaves room to test other combinations. The increase in macro recall for the ten-anchor arm comes with four fewer hits overall because each corpus has equal weight. It gains five net BEAM hits while losing hits on LoCoMo, PersonaMem, and HaluMem.

The first and second centered propagation steps give a numerically new direction on 2,638 and 2,637 queries respectively. Mean innovation size relative to the centered hop column drops from 85.0% at hop one to 35.1%, 13.7%, and 6.5% at hops two through four. At relative SVD threshold $10^{-8}$, the five-column matrix has rank five on 2,592 questions. Independent directions persist as their ranking benefit becomes smaller in this replay.

The fold-4 per-query sampled maxima for direct BM25, the joint family, propagation, the fixed mixture, and evidence return are 66.400%, 67.093%, 67.108%, 66.866%, and 67.944%. The union of configurations reaches 68.670%. These are finite-menu oracle results. Evidence return has the largest individual oracle, yet its discovery-selected fixed policy misses much of that capacity. This separates the potential of showing a neighbor from knowing which query and anchor justify the slot.

Of the 243 blocked annotations, 201 have a matching candidate linked to at least one neighbor. Adding $J$ removes componentwise dominance for 99, and adding $Ps$ removes it for 151. With a $10^{-12}$ allowance in near-tie comparisons these counts are 86 and 137. Exact single-axis replay at weights in $[0,4]$ finds zero rescues for all score arms with the old score fixed. Budgeted evidence return recovers five distinct annotations, including one of the 94 previously scale-blocked items. All five are in discovery. This is a change to which available records are returned and has a consequence different from changing scores within the old selector.

## State-conditioned selection at a fixed output budget

The [dynamic replay](scorecard-dynamic-selection-2026-12-05.json) checks all 2,639 candidate pools and edges against the neighborhood capture. The candidate universe, gold matching, base score and 20-slot budget are shared with that experiment. The new trace stores anonymous statement term sets using the same BM25 tokenizer. It supplies a lexical proxy for redundancy without inferring duplicates from the benchmark labels.

Let $W_{ij}$ mark recorded one-turn adjacency, and $J_{ij}$ be the Jaccard overlap of the two statement term sets, with self-overlap zero. For a selected set $D$, define $A(i,D)=\max_{j\in D} W_{ij}$ and $U(i,D)=\max_{j\in D}J_{ij}$, both zero at the empty set. Reuse the original score matrix and choose greedily by

$$
S_\gamma(i,k\mid D)=S_0(i,k)+\gamma_+ A(i,D)-\gamma_- U(i,D).
$$

The dynamic arm uses its own actual prefix for $D$. The matched frozen arm uses the default ranking's first $k-1$ candidates as its reference at slot $k$. It computes the same two functions and uses the same weight grid. This controls for dependence on rank and on a growing reference set. It removes feedback from the experimental arm's choices. Both arms cover association only, redundancy only and both terms. The previous one-neighbor return rule is the separate output control.

### Replay and capacity

The 49-point grid uses $\gamma_+,\gamma_-\in\{0,1/8,1/4,1/2,1,2,4\}$. Folds 0–3 select a fixed configuration in each arm, with the default eligible. The rows below use the same repeatedly examined diagnostic fold 4. The reported overlap is the corpus-equal mean of per-query mean pairwise Jaccard among the returned records.

| Fold-4 control | Macro R@20 | Evidence hits | Added / displaced | Mean pairwise overlap |
| --- | ---: | ---: | ---: | ---: |
| Default | 65.916% | 711 | 0 / 0 | 0.10025 |
| Frozen association | 65.948% | 712 | 8 / 7 | 0.10038 |
| Frozen redundancy | 65.325% | 702 | 4 / 13 | 0.09638 |
| Frozen association and redundancy | 65.909% | 712 | 8 / 7 | 0.09990 |
| Dynamic association | 65.978% | 714 | 34 / 31 | 0.09844 |
| Dynamic redundancy | 65.177% | 700 | 4 / 15 | 0.09642 |
| Dynamic association and redundancy | 66.078% | 714 | 33 / 30 | 0.09816 |
| Return a neighbor, ten anchors | 66.058% | 707 | 25 / 29 | 0.09606 |

Discovery selects association alone at $(1,0)$ when choosing among all dynamic configurations. The joint arm's own discovery configuration is $(1,0.125)$. The lexical redundancy term reduces overlap on fold 4, with an evidence cost when used alone. The previous separately tuned neighborhood scorer reached 66.470%, and the first propagation innovation reached 66.561% in that diagnostic.

The fold-4 per-query sampled maxima are **72.094%** for dynamic feedback and **71.082%** for the frozen reference. The dynamic discovery choice realizes 65.978%, leaving **6.116 points** between that policy and the finite-menu oracle. The oracle uses labels to choose weights for each query. It supplies a witnessed lower bound for the continuous model and does not measure transfer of a selector to new queries.

### Exact prefix diagnostics

Each proposed prefix fixes every $D_{k-1}$ along its path. Its winner comparisons are therefore linear in $(\gamma_+,\gamma_-)$. The LP encloses the captured binary64 base scores and overlap values as exact rationals, preserves input-order ties, and verifies primal or dual certificates with the same solver-independent checks as the earlier fixed-prefix experiment.

For arbitrary selected sets, a difference between maxima can be bounded by the largest allowed single-anchor difference. For a pair of unselected candidates $i,j$, use anchors $v\ne i,j$ and allow zero for the empty set. With each coefficient at most four, the base advantage of $j$ over $i$ can decrease by at most four times the sum of the adverse association and overlap gaps. If at least $k$ rivals keep a strict advantage at slot $k$, at most $k-1$ can have been removed. This screens out a target regardless of its prior history. It leaves **204 of 243** annotations as possible under the two-term model, so it gives an upper bound, not an exact maximum.

The grid supplies exact per-annotation witnesses for **23** dynamic and **25** frozen items from the 243-item cohort. Nine are shared. The dynamic and frozen models have lossless witnesses for 19 and 12 respectively, where lossless preserves all evidence from the query's default Top-20. For each of the 14 dynamic-only and 16 frozen-only items within the sampled menu, the experiment tested one witnessed prefix in the opposite continuous model. Every tested transfer has an exact infeasibility certificate throughout $[0,4]^2$. Both models can express some prefixes the other cannot. An alternate prefix for the same annotation remains possible.

The five previously observed expanded outputs also yield an infeasible target prefix in both continuous models when truncated at the first desired hit. Four of those annotations have another dynamic grid witness, and all five have another frozen witness. The distinction is between reproducing the output rule's order and retrieving the same annotation. The frozen association reference and the actual selection state generate different sets of reachable orders.

## Reproduce

Reuse the frozen capture and seed-4317 `ranks.json` from the [#221 recipe](low-rank-scorecard-mixing-2026-12-04.md#reproduce). The [machine-readable result](scorecard-reachability-2026-12-05.json) records the pinned capture revision and SHA-256, packages, per-corpus counts and certificates. Certificate tuples use zero-based `[slot, selected, rival]`; `[-1, coordinate, sign]` is a box bound.

```powershell
$s = 'evals/retrieval/scorecard-study'
$d = 'docs/experiments/retrieval'
$run = 'D:/Github/.benchmarks/results/nmg-learned-scorecards-20261204'
python -m pip install numpy==2.5.2 scipy==1.18.0 sympy==1.14.0
python -B -m unittest discover -s $s -p test_reachability.py -v
python -B "$s/reachability.py" --capture "$run/capture.json" --folds "$run/ranks.json" `
  --reference "$d/low-rank-scorecard-mixing-2026-12-04.json" --out "$run/reachability.json" `
  --verify-original-capture
```

Omit `--verify-original-capture` for a freshly generated capture. The runner still checks the code revision, embedding index, dataset hashes, fold identities and reproduction of the grid and default metrics. The exact oracle, feature diagnostics and all cases are offline experiments.

To reproduce the rank and split diagnostics, use the same cached embedding and database snapshots, capture the pre-group terms into a separate file, then run the matched replay. Add `--verify-original-capture` to the second command when using the original frozen capture bytes.

```powershell
$bench = 'D:/Github/.benchmarks'
python -B "$s/capture.py" --repo . --root $bench --components --out "$run/components.json"
python -B "$s/geometry.py" --capture "$run/capture.json" --components "$run/components.json" `
  --folds "$run/ranks.json" --reference "$d/scorecard-reachability-2026-12-05.json" `
  --out "$run/geometry.json"
```

The widening replay takes the cohort manifest above and the same two captures. Pass `--verify-original-captures` when using the original capture files. Setting `OPENBLAS_NUM_THREADS=1` avoids extra threading for the small matrix products.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/widening.py" --capture "$run/capture.json" --components "$run/components.json" `
  --folds "$run/ranks.json" --reference "$d/scorecard-geometry-2026-12-05.json" `
  --out "$run/widening.json"
```

The local sweep uses the same inputs and the widened-box results to select the candidate evidence:

```powershell
python -B "$s/local_axis.py" --capture "$run/capture.json" --components "$run/components.json" `
  --folds "$run/ranks.json" --reference "$run/widening.json" --out "$run/local-axis.json"
```

The temporal replay adds an optional offline date capture without adding raw queries or statements to the output. Run the same offline data root and use the preceding geometry and widening results:

```powershell
python -B "$s/capture.py" --repo . --root $bench --temporal --out "$run/explicit-capture.json"
python -B "$s/temporal.py" --capture "$run/capture.json" --temporal "$run/explicit-capture.json" `
  --folds "$run/ranks.json" --geometry "$run/geometry.json" --widening "$run/widening.json" `
  --out "$run/temporal.json"
```

The neighborhood trace adds only statement lengths, query-term counts, and adjacent candidate indices, without adding raw statements or queries:

```powershell
python -B "$s/capture.py" --repo . --root $bench --neighborhood --out "$run/neighborhood-capture.json"
python -B "$s/neighborhood.py" --capture "$run/capture.json" --neighborhood "$run/neighborhood-capture.json" `
  --folds "$run/ranks.json" --geometry "$run/geometry.json" --widening "$run/widening.json" `
  --out "$run/neighborhood.json"
```

The dynamic replay uses that exact neighborhood trace and the anonymous statement-term trace:

```powershell
python -B "$s/capture.py" --repo . --root $bench --redundancy --out "$run/redundancy-capture.json"
python -B "$s/dynamic_selection.py" --neighborhood "$run/neighborhood-capture.json" `
  --redundancy "$run/redundancy-capture.json" --folds "$run/ranks.json" `
  --reference "$run/neighborhood.json" --out "$run/dynamic-selection.json"
```

## Retrieval-effective rank under joint ablation

For each frozen query, collect 39 static columns in $X_q$ and augment them with
two columns evaluated after each greedy pick. For candidate $i$, slot $k$,
and the already selected set $D$, the row used for scoring is

$$
\Phi_q(i,k,D)=\Big[
   (X_{q,ij} B_{g(j),k})_{j=1}^{39},\
   \max_{d\in D}\mathrm{edge}(i,d),\
   -\max_{d\in D}\mathrm{Jaccard}(i,d)
\Big],\qquad
s_{q,\theta}(i,k,D)=a^{\mathrm{retrieval}}_{q,i}+\Phi_q(i,k,D)\theta .
$$

Both set-dependent terms start at zero. The 39 static columns comprise 13
separable incumbent terms, 16 explicit interval features, and 10 neighborhood
features, including the two Arnoldi residuals. They retain their captured
scales. Incumbent terms keep their original position curves. The 26 added
static terms use $B_{0k}=1$. The retrieval anchor has fixed coefficient one
and sits outside the 41 selectable directions. Hard neighbor insertion changes
the selection rule and is outside this column ablation.

Let $\mathcal M$ be the replayed coefficient menu, and let $A_{qp}$ be the
support of profile $p$ after projecting away columns that are identically zero
for this query. Each such projection is a feasible profile with the same score
for every candidate and selection state. Let $h_{qp}$ count the annotations
covered by its single Top-20 output. For corpus $c$, let $g_c$ be its total annotation count.
The equal-corpus macro oracle is

$$
R^*_{\mathcal M}(G)=\frac{1}{|C|}\sum_{c\in C}\frac{1}{g_c}
   \sum_{q\in c}\max_{p:\ A_{qp}\subseteq G}h_{qp}.
$$

Deleting a column removes every profile that uses it. Each query picks again
among all surviving joint profiles. A separate diagnostic counts annotations
that were reachable by at least one profile and become unreachable. This union
counts identities across possible outputs and is distinct from the oracle
over a single output per query.

The base menu includes the original 81 profiles, anchor-only single and pair
controls, one added direction at a time on the default, and the full grid for
both dynamic terms atop the default. The expanded menu adds a fixed Sobol
sample with support sizes 3, 5, 8, 13, 21 and 41, and four dense profiles
together with their matched single deletions. Menu construction uses only
column identities and a fixed seed. The oracle uses gold labels independently
for each query, so its recall is a measure of the menu's capacity.

### Minimum support

For each query and each threshold $t$ above its anchor-only hit count, let
$\mathcal A_{qt}$ contain the inclusion-minimal profile supports that achieve
$h_{qp}\ge t$. The optimization introduces $z_j\in\{0,1\}$ to retain a
direction, $y_A\in[0,1]$ to enable a support, and $u_{qt}\in[0,1]$ to mark a
missed threshold. Minimize $\sum_jz_j$ with

$$
y_A\le z_j\quad (j\in A),\qquad
u_{qt}+\sum_{A\in\mathcal A_{qt}}y_A\ge1,\qquad
\sum_{q,t}\frac{u_{qt}}{|C|g_{c(q)}}\le\varepsilon .
$$

Given integral $z$, all contained supports can be enabled simultaneously.
The minimum possible $u_{qt}$ is exactly the indicator that no contained
support reaches $t$. Across thresholds, these indicators sum to the query's
oracle hit-count deficit. The run uses downward-rounded integer costs for a
solver lower bound and checks every reported feasible subset against exact
rational recall. Matching cardinality bounds give the exact minimum for the
replayed menu. A larger or continuous coefficient space has its own oracle
and can change both the target and the feature dependencies.

### Measured effective rank

The default prefix matched all 2,639 scored queries, with 5,365 gold
annotations across the five corpora. Default R@20 is 64.461%, and the fixed
retrieval anchor alone reaches 62.696%. The base menu (1,242 profiles) gives
$R^*_{\mathcal M}(F)=71.984\%$. The expanded menu (1,666 profiles) raises it to
73.933%. All reported cardinality bounds meet. The anchor is present in every
column of the table and does not count toward the cardinalities.

| Allowable loss (percentage points) | Base $r_{\mathrm{eff}}$ | Expanded $r_{\mathrm{eff}}$ | Expanded witness R@20 |
| ---: | ---: | ---: | ---: |
| 0 | 21 | 27 | 73.933% |
| 0.25 | 14 | 24 | 73.775% |
| 0.5 | 13 | 22 | 73.450% |
| 1 | 12 | 17 | 73.005% |
| 2 | 4 | 8 | 71.937% |

In the base menu, 19 directions have $\Delta_i>0$, yet preserving its oracle
exactly requires 21 directions. Testing each deletion in isolation would miss
this joint constraint. In the expanded menu, 26 directions have
$\Delta_i>0$. Keeping only those 26 costs 0.017 pp. Checking each of the
15 possible additions gives exactly two minimum zero-loss sets. Both
contain the 26 mandatory directions plus either `event.grainMatch` or
`event.recordCoverage`. The saved witness uses `event.recordCoverage`.
The largest losses are dynamic link ($3.855$ pp), dynamic
redundancy ($0.955$), concept ($0.818$), one-hop propagation ($0.625$), and
the first Arnoldi residual ($0.608$). Removing both dynamic terms costs
$4.702$ pp, and removing all static neighborhood features costs $1.861$ pp.
Removing all 16 explicit interval columns costs $0.157$ pp. These are separate
reoptimizations, so the losses cannot be added.

The expanded 17-column witness keeps seven incumbent terms, eight static
neighborhood terms, and both dynamic terms. It loses 0.928 pp of macro R@20
and removes 75 annotations from the set reachable by at least one profile.
The 8-column witness keeps BM25F, concept, single-record neighborhood BM25,
one-hop propagation, separate one-hop aggregation, the second Arnoldi
residual, and both dynamic terms. Its reachable annotation set shrinks by
129. These witnesses preserve a scalar oracle target to their stated
tolerance. A feature subset for deployment still needs a query-time
coefficient policy and held-out evaluation.

Both menus evaluate the same frozen feature columns and evidence labels.
The expanded menu exposes matches that raise its own reference optimum.
The change from 21 to 27 at zero loss therefore measures sensitivity to
the explored policy family, including its higher target. It gives neither
an intrinsic dimension of the feature geometry nor a certified bound on the
effective rank over continuous weights. In particular,
$\mathrm{jointHop1}=(\mathrm{joint}+\mathrm{hop1})/2$ algebraically, but its
substitution may require a combination absent from the menu. The artifact
records every single-column loss and concrete feasible subsets.
[Machine-readable results](scorecard-effective-rank-2026-12-05.json)

Reproduce from the three captures prepared above. The optional cache stores
per-profile hit counts, packed evidence matches, and query-local active column
masks. The result artifact records the input hashes.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/effective_rank.py" --components "$run/components.json" `
  --temporal "$run/explicit-capture.json" --redundancy "$run/redundancy-capture.json" `
  --cache "$run/effective-rank-replay.npz" --out "$run/effective-rank.json"
```

## Exhaustive candidate scoring with 44 directions

The exhaustive replay removes both the vector candidate cap and the two FTS
result caps in the disposable capture backend. It scores every indexable
record within each query's own benchmark user store. The existing eligibility
filters, evidence hydration, source ordering metadata and gold matching apply.
Vectors and chunks use the authoritative exact scorer. Each FTS5 table
returns its full match set and contributes zero on a miss. Both captures
use the same frozen queries and evaluate at most 20 returned records.

The 41 fine directions are joined by three independently weighted coarse
columns. Let $v$ be the exact vector record score, $b$ the term FTS score and
$t$ the trigram FTS score including the production factor $0.35$. Let $V$
and $L$ be the production median and deviation calibrations of $v$ and
$\ell=b+t$ on the exhaustive eligible population. For $\ell>0$, the three
columns are

$$
\begin{aligned}
C_v &= \sqrt 2\,0.75\,V(v),\\
C_b &= \sqrt 2\,0.25\,L(\ell)\frac{b}{\ell},\\
C_t &= \sqrt 2\,0.25\,L(\ell)\frac{t}{\ell}.
\end{aligned}
$$

For $\ell=0$, they are $(V(v),0,0)$. This allocates the centered lexical
contribution proportionally to each table's raw mass. With each coefficient
at one, the sum equals the production fusion on this population. The replay
freezes the calibration and all fine features. In particular the original
BM25F reference statistics can still use the up-to-200 fused-score sample,
so deleting a coarse column tests its direct score contribution. It does not
remove the column's influence on feature construction. Equal scores break
by memory ID. The full set of 44 columns can be ablated and has no fixed
retrieval anchor.

The coefficient menu reuses the 41-column configurations with all three
coarse weights at one. It adds matched coarse masks on anchor-free, default,
single-direction and dense references and independent coarse weight tilts
on a smaller set of reference profiles. The subset solver and the
query-local zero-column projection follow the 41-direction experiment.
The full-corpus coverage ceiling uses the union of matches subject to the
same Top-20 budget. A query with at most 20 matched annotations can choose
one witness record per annotation, which certifies that upper bound.

### Where the coarse cutoff matters

The exhaustive capture scored 1,350,180 query–memory pairs for the same
2,639 queries and 5,365 annotations. Removing the candidate caps exposed
622 additional annotations and preserved all 4,506 originally available
ones. The free-selection R@20 ceiling rose from 87.102% to 96.877%.
Applying the default scoring to the larger population yielded 64.574%
R@20, compared with 64.461% on the original candidate pool. The remaining
237 unavailable annotations are all in the PersonaMem sample under this
store and matching protocol.

### Joint oracle and direction ablation

The 2,648 joint profiles give an exhaustive-pool oracle of **82.952% R@20**.
The score can reach 69.069% using the coarse columns alone and 79.027%
with all three coarse columns zeroed and the remaining profiles reoptimized.
The three single-column losses are 2.962 percentage points for the exact
vector channel, 0.837 for term FTS, and 0.316 for trigram FTS.

Of the 622 newly available annotations, the exhaustive default returns one.
Across all profiles, 394 can reach Top-20. Selecting the most newly available
annotations among the recall-maximizing outputs for each query returns 314
while maintaining the 82.952% oracle. The first count across profiles measures
individual reachability, so the two counts answer different questions.

The zero-loss minimum is 34 directions, each with positive single-column
ablation loss. Both 27-direction narrow-pool solutions are subsets of the
full-pool solution. Relative to the saved narrow-pool witness, the new set
adds the three coarse columns and four temporal columns:
`event.grainMatch`, `event.tbm25Grain`, `event.queryCoverage`, and
`mentions.endpoints`.

Five of the 15 directions with zero single-column ablation loss in the
frozen narrow-pool experiment have positive loss here:
`event.grainMatch`, `event.tbm25Grain`, `event.queryCoverage`,
`event.recordCoverage`, and `mentions.endpoints`. The saved narrow-pool
witness already contained `event.recordCoverage`. Each has a macro effect
between 0.009 and 0.040 percentage points. The pool, calibration and joint
profile family all change between these two experiments, so the comparison
does not identify which change caused the new contributions.

| Allowed oracle R@20 loss (percentage points) | Minimum number of directions |
| ---: | ---: |
| 0 | 34 |
| 0.25 | 27 |
| 0.5 | 26 |
| 1 | 25 |
| 2 | 17 |

The solver used exact common-denominator integer recall costs for this
benchmark. All cardinality bounds meet. The reported sizes apply to the
replayed coefficient menu on the full pool.
[Machine-readable results](scorecard-full-corpus-2026-12-06.json)

```powershell
# The full capture creates a new JSONL file and uses the local embedding cache.
python -B "$s/capture.py" --repo . --root $bench --full-corpus --out "$run/full-corpus.jsonl"
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/full_corpus.py" --trace "$run/full-corpus.jsonl" --frozen "$run/capture.json" `
  --cache "$run/full-corpus-replay.npz" --out "$run/full-corpus-results.json" --workers 8
```

## Keep neighbor and hop axes through scoring

The [sparse full-corpus tensor study](scorecard-unified-tensor-2026-12-06.md)
tests content-side precomputation, multiple relations, and matched set selection.

Let $x_{it}$ be the normalized count of query term $t$ in candidate $i$,
and let $N_d(i)$ be the candidates at shortest-path distance $d$ from $i$.
The graph uses the same adjacent-source-turn edges as the earlier study.
Each vertex appears once per root and belongs to one distance shell.
Gather and pad the neighbor axis with a mask to represent

$$
T_{i,d,j,t}=x_{N_d(i)_j,t},\qquad
G_{i,d,j,t}=h(x_{it}+T_{i,d,j,t})-h(x_{it}).
$$

Here $h(z)=(k_1+1)z/(k_1+z)$. Broadcasting the center through
$x[:,\mathrm{None},:]$ in one distance slice computes all root–neighbor
pair gains before any neighbor reduction. An implementation can stream
the distance slices, as this replay does. Traversal computes the
additional shells; broadcasting only aligns candidates, neighbors and
terms. A two-step walk may return to its starting point. A shortest-path
shell excludes that point and deduplicates vertices reached by several paths.

For a given root and shell, the matched controls are the mean of the
neighbors' direct BM25 scores and the joint score that averages the
neighbors' term counts before saturation. The joint control at distance
one reproduces the previous `joint` score. The three tensor reductions
add the root's direct BM25 score to

$$
\begin{aligned}
\mathrm{pairMean} &: \ \operatorname{mean}_{j}\sum_t w_tG_{i,d,j,t},\\
\mathrm{pairMax}  &: \ \max_{j}\sum_t w_tG_{i,d,j,t},\\
\mathrm{termMax}  &: \ \sum_t w_t\max_j G_{i,d,j,t}.
\end{aligned}
$$

The nonnegative $w_t$ use the same pooled IDF and saturation ceiling as
the controls. An empty shell supplies zero joint gain. By concavity of
$h$, the joint control is at least `pairMean` for each candidate.
`termMax` is at least `pairMax`, since each term can choose a different
neighbor. These pointwise inequalities permit different orderings across
candidates. Tests cover both inequalities, padding, permutation of the
neighbor axis, and shortest-path deduplication.

The replay compares distances one through four, the original neighborhood
scorecards, ordinary walks through four steps, and a fixed mixture with
weight $2^{-(d-1)}$ across nonempty shells. Each configuration adds one
scalar neighborhood score to the unchanged default positional score.
The 229 configurations use the same six nonzero multipliers and a default
control. The held-out estimate selects one configuration on folds 0–3 and
evaluates it on fold 4. The sampled oracle can select separately per query.

### Four-hop readout

Each pool had at most two distinct neighbors per candidate per distance.
At least one distance-four neighbor was available on 2,483 of 2,639
frozen-pool queries and all 2,639 exhaustive-pool queries. In the
exhaustive pool, allowing tensor scores from distances 1, 1–2, 1–3 and 1–4
increased the independently reachable label counts from 3,127 to 3,148,
3,166 and 3,181. The corresponding per-query oracle rose from 65.359% to
65.624%, 65.865% and 66.031%. The fixed distance-decay mixtures yielded no
additional reachable labels at the full-pool four-hop setting.

| Profile family | Frozen fold 4 R@20 | Frozen sampled oracle | Full fold 4 R@20 | Full sampled oracle |
| --- | ---: | ---: | ---: | ---: |
| Default | 65.917% | 64.461% | 65.293% | 64.574% |
| Original neighborhood scores | 66.470% | 65.666% | 66.047% | 65.883% |
| All matrix and same-shell controls | 66.470% | 66.157% | 66.047% | 66.176% |
| Tensor reductions | 66.376% | 65.868% | 65.762% | 66.031% |
| Combined menu | 66.470% | 66.198% | 66.047% | 66.297% |

The tensor menu reaches three frozen-pool labels and 12 full-pool labels
absent from the full control menu. The converse counts are 22 and nine.
The selected tensor policy uses distance one in both pools and falls below
the selected neighborhood controls on fold 4. The extra dimensions expose
distinct evidence, while the fixed policy has yet to turn that evidence into
a holdout gain. These comparisons all use the same default base score and
single-additive-feature coefficient menu.
[Machine-readable results](scorecard-neighbor-tensor-2026-12-06.json)

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/neighbor_tensor.py" --capture "$run/capture.json" --folds "$run/ranks.json" `
  --neighborhood "$run/neighborhood-capture.json" --full "$run/full-corpus.jsonl" `
  --out "$run/neighbor-tensor-results.json"
```
