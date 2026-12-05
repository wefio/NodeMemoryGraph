# Low-rank scorecard mixing for candidate reranking

[简体中文](low-rank-scorecard-mixing-2026-12-04.zh-CN.md) · [Terms](low-rank-scorecard-mixing-2026-12-04.terms.yaml)

Query-dependent mixing improved nDCG@100 by 0.165 to 0.259 percentage
points across three seeds. Under exact R@20 supervision, a single
global mix beat query-dependent profile selection. Its gain over the
fixed recipe was 0.270 points, with a paired interval spanning zero.

## Setup

The [reranker decision](../../decisions/implemented/2026-12-04-fused-bm25-rerank.md#matrix-form)
defines the low-rank score matrix. These experiments freeze its position
curves, base score, and four grouped features for lexical precision,
recency, turn, and session. A learned mixture rescales those four groups.

The corpus has 2,639 questions and 5,365 labeled evidence items across
LoCoMo, LongMemEval, BEAM, PersonaMem, and HaluMem. The replay uses the
primary hybrid candidate pool from `6dcb065c` with the cached BGE-small
index `bge-small-en-v1.5@1e9807091681`. All arms use the same pools,
official evidence matching, and greedy selection. Each question is
scored out of fold with all questions from its conversation or user
held out together. Reported scores average the five datasets equally.

### Scoring and evaluation

For query $q$, let $C_q$ be its frozen candidate pool,
$A_q\in\mathbb R^{|C_q|\times5}$ its feature coefficients and
$B\in\mathbb R^{5\times100}$ its position basis. With
$\lambda=(1,\lambda_{\rm fine},\lambda_{\rm rec},\lambda_{\rm turn},\lambda_{\rm sess})$,
the weighted score matrix and selected order are

$$
S_q(\lambda)=A_q\operatorname{diag}(\lambda)B,\qquad
\pi_q(k;\lambda)=
\operatorname*{arg\,max}_{i\in C_q\setminus\{\pi_q(j;\lambda):j<k\}}
[S_q(\lambda)]_{ik}.
$$

Ties use candidate input order. Let $G_q$ be the labeled evidence set
and $E_q(i)\subseteq G_q$ the evidence matched by candidate $i$.
Define $H_q(K,\lambda)$ as the number of distinct evidence labels
covered by the first $K$ selections. Each dataset $d$ contributes
one equally weighted recall ratio.

$$
H_q(K,\lambda)=\left|\bigcup_{k=1}^{K}E_q\bigl(\pi_q(k;\lambda)\bigr)\right|,
\qquad
\mathrm{R@}K=\frac1{|\mathcal D|}
\sum_{d\in\mathcal D}
\frac{\sum_{q\in d}H_q(K,\lambda_q)}{\sum_{q\in d}|G_q|}.
$$

The denominator includes labels absent from the frozen pool.

## Whole-pool weight learning

The training loss compares candidates that match a labeled evidence item
with candidates that have no observed match. The global arm fits four
shared multipliers. The query arm uses a 12-unit hidden layer to predict
four multipliers from query length, query-type indicators, and statistics
of the frozen feature scores. The loss uses representative slots across
the ranking window. The four learned entries are
$\lambda_j=1+0.75\tanh z_j$; $z$ is either a global vector or the
network output for that query.

For an observed hit $p$, an unmatched candidate $n$, and
$k\in\{1,8,16,25,60\}$, take the score difference between $p$ and
$n$ and divide it by the fixed-recipe score standard deviation
$\sigma_{qk}$ across the pool, floored at $10^{-6}$. Minimize the
softplus of the negative standardized difference, plus
$0.02\,\mathrm{mean}_j(\lambda_j-1)^2$. Sample 64 pairs per training
query. Half the unmatched candidates come from the fixed top 100
and half from the whole pool. Weight each query inversely to its
dataset's number of eligible training queries.

| Method, seed 4317 | nDCG@100 | R@100 | R@20 |
| --- | ---: | ---: | ---: |
| Fixed recipe | 58.598 | 83.076 | 64.461 |
| Whole-pool global mix | 58.624 | 82.822 | 64.716 |
| Whole-pool query mix | 58.763 | 83.117 | 64.631 |

The query mix reached R@20 of 64.620 to 64.819 across three seeds and
outscored the global mix on R@20 in one of the three runs.

## Exact R@20 supervision

For each question, evaluate all 81 profiles formed by multiplying each
of the four groups by 0.5, 1, or 1.5. The target is the change in distinct
labeled evidence hits in the first 20 slots. The global arm selects the
profile with the best training-fold R@20. The query arm predicts each
profile's gain and picks the profile with the largest prediction.

Let $\Lambda=\{1\}\times\{0.5,1,1.5\}^4$. For
$g\in\Lambda$, use the observed target
$y_{qg}=H_q(20,g)-H_q(20,\mathbf{1})$. For a training query in dataset
$d$, let $w_q=(\sum_{q'\in d\cap\mathrm{train}}|G_{q'}|)^{-1}$.
The global arm maximizes $\sum_q w_qy_{qg}$. The query arm predicts
$\widehat y_{qg}=\bar y_g+r_\theta(x_q)_g-r_\theta(x_q)_{\mathbf{1}}$,
where $\bar y_g$ is the weighted training-fold mean and $x_q$ is
the same query and pool summary. The training loss is weighted squared
error on $y_{qg}$, with a 0.05 squared penalty on the anchored residual.
Inference selects $\arg\max_g\widehat y_{qg}$.

| Method | R@20 | Change from fixed recipe |
| --- | ---: | ---: |
| R@20 global profile | 64.732 | +0.270 pp |
| R@20 query profile, seed 4317 | 64.484 | +0.022 pp |
| R@20 query profile, seed 4318 | 64.382 | −0.080 pp |
| R@20 query profile, seed 4319 | 64.423 | −0.039 pp |
| Best profile per question with known labels | 65.750 | +1.288 pp |

The global profile moved 47 labeled items into the first 20 and
29 out. The paired 95% interval is −0.146 to +0.667 points, using
resampling by conversation or user within datasets. The best-profile
row uses $\max_{g\in\Lambda}H_q(20,g)$ in the recall numerator for
each evaluated question and bounds this grid only.
Changing profiles can improve 78 of 2,639 questions when the best
profile is known.

## Interpretation

The current experiments change four scalar multipliers. They leave
individual signals inside each group and the position curves fixed.
Comparison with independent signal weights or different position
curves can isolate which restriction limits the gains. Profiling missed
evidence already in the pool can then guide the addition of a candidate
signal.

The [reachability follow-up](scorecard-reachability-2026-12-05.md) compares
the grid with continuous weights, certifies order constraints, and
decomposes the missed evidence on the same capture.

The [aggregate result](low-rank-scorecard-mixing-2026-12-04.json) includes
the earlier lexical ablation, the rank-parity check, per-dataset metrics,
and seed-level comparisons.

## Reproduce

Run from the repository root with its Node dependencies and a Python
environment with NumPy and PyTorch. The offline benchmark root contains
the official data, the matching `retrieval-stores/*.ingest.json`
manifests and SQLite stores, and `shared-embedding-cache.sqlite`. Use
the same dataset hashes and embedding index recorded in the aggregate
result. The capture utility archives the pinned implementation in a
temporary directory and reads existing embeddings without contacting a
provider.

```powershell
$bench = 'D:/Github/.benchmarks'
$run = Join-Path $bench 'results/low-rank-scorecard-study'
$scripts = 'evals/retrieval/scorecard-study'
New-Item -ItemType Directory -Force -Path $run | Out-Null
python "$scripts/capture.py" --repo . --root $bench --out "$run/capture.json"
foreach ($seed in 4317,4318,4319) {
  $name = if ($seed -eq 4317) { 'ranks.json' } else { "ranks-$seed.json" }
  python "$scripts/train.py" --capture "$run/capture.json" --out "$run/$name" --seed $seed
}
python "$scripts/train-r20.py" --capture "$run/capture.json" --prior $run --out "$run/r20-ranks.json"
node "$scripts/evaluate.mts" --input "$run/r20-ranks.json" --out "$run/metrics.json" --report "$run/report.md"
```

The capture and per-question ranks are local intermediate files.
The retained evidence covers reranking in existing candidate pools.
