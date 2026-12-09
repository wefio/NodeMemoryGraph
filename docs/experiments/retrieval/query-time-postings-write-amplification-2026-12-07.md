# Eliminating 483/483 Write Amplification via Lucene-Style Query-Time `avgdl` Normalization

**English** · [简体中文](query-time-postings-write-amplification-2026-12-07.zh-CN.md)

## 1. Root Cause Localization

In [scorecard-unified-tensor-2026-12-06.md](scorecard-unified-tensor-2026-12-06.md), a single term-count edit on a 483-record store mutated nearly every normalized row (and triggered a `22.4 ms` full rebuild). Inspecting [tensor_operators.py](../../../evals/retrieval/scorecard-study/tensor_operators.py#L110-L138) shows why:

1. `idf` was **already** computed at query time inside `Content.weights(ids)`.
2. The true cause of whole-table invalidation was baking store-wide `avgdl = self.length.mean()` into the cached normalized matrices `self.tf`, `self.x`, `self.turn_content`, and `self.neighbors`:

$$\text{norm}_i = 1 - B + B \cdot \frac{\text{length}_i}{\text{avgdl}}$$

Whenever a single document's term frequency changes by $+1$, `avgdl` shifts globally, invalidating all $N$ non-empty normalized rows (`483 / 483` on `['longmemeval', 'lme_577d4d32']`; `99.97%` mean across 30 sampled stores).

---

## 2. Lucene-Style Query-Time Postings (`QueryTimePostingsIndex`)

Implemented in [write_amplification_study.py](../../../evals/retrieval/ranking-study/write_amplification_study.py) and tested in [test_write_amplification.py](../../../evals/retrieval/ranking-study/test_write_amplification.py):

- **Stored index state**: ONLY raw per-term postings counts (`postings_docs` / `csc`), per-document `lengths`, per-term `df`, scalar `total_length`, and the `turn` adjacency matrix. No pre-normalized `tf`, pre-saturated `x`, `turn_content`, or `neighbors` sparse tables are stored.
- **Single-document mutation**: `edit_term_count(doc_id, term_id, delta)` touches **strictly `1` document row** (`O(|terms(d)|)` postings + `O(1)` `total_length`), zero whole-table rebuilds.
- **Query-time scoring**: Slices ONLY the `|Q|` active query columns and adjacent `turn` edges, computes `idf(N, df)` and `norm(avgdl = total_length / N)`, saturates `(K1 + 1) * tf / (K1 + tf)`, and computes direct + all 4 neighbor interactions (`pooled`, `pairMean1`, `termMax1`, `pairMax1`).

Machine-readable results: [query-time-postings-write-amplification-2026-12-07.json](query-time-postings-write-amplification-2026-12-07.json).

---

## 3. Empirical Benchmark Results (151 Stores, 2,639 Queries)

### 3.1 483-Record Store Replication (`['longmemeval', 'lme_577d4d32']`)

| Metric | Legacy `Content` (Pre-baked `avgdl`) | `QueryTimePostingsIndex` | Improvement / Parity |
| :--- | ---: | ---: | :--- |
| Document rows touched per `+1` edit | **483 / 483** (`tf` & `x`) | **1 / 483** | **`483×` lower write amp** |
| Single-edit / rebuild time | `21.233 ms` | **`0.0049 ms`** | **`> 4,300×` faster** |
| Post-edit max error (Direct / Neighbor) | reference | **`2.78e-17` / `2.78e-17`** | exact machine parity |

### 3.2 Full 151-Store / 2,639-Query Summary

| Metric | Legacy `Content` | `QueryTimePostingsIndex` | Notes |
| :--- | ---: | ---: | :--- |
| Mean write-amplification fraction (30 stores) | `99.97%` of rows | **`0.192%`** (`1` row / store) | Zero $O(N)$ invalidation |
| Single-edit latency mean / P50 / P95 | `19.41 ms` rebuild (151 stores) | **`0.0057 / 0.0052 / 0.0096 ms`** | Sub-10 µs P95 edit |
| Mean sparse index memory / store | `4,614,026 B` (`4.40 MB`) | **`455,409 B`** (`0.43 MB`) | **`10.1×` smaller memory** |
| Index build latency mean / P50 / P95 | `19.41 / 20.06 / 27.47 ms` | **`12.31 / 13.50 / 17.20 ms`** | `1.58×` faster build |
| Query Direct P50 / P95 | `0.0235 / 0.0592 ms` | `0.0689 / 0.1706 ms` | `+0.045 ms` P50 overhead |
| Query Direct + 4 Neighbor Interactions P50 / P95 | `0.0738 / 0.1934 ms` | `0.1451 / 0.2882 ms` | `+0.071 ms` P50 overhead |
| Exact numerical error across all 2,639 queries | — | **`1.11e-16` / `1.11e-16`** | Direct & Neighbor max diff |

### 3.3 Frozen-`avgdl` Control (20 Stores)

Freezing `avgdl_0` across `1`, `10`, and `50` document edits (`+2` on existing terms) shows small numerical drift when skipping global re-normalization (`mean max score drift = 0.00020 / 0.00189 / 0.00956`; Top-20 Jaccard overlap = `1.0000 / 0.9967 / 0.9792`). However, `QueryTimePostingsIndex` eliminates **both** write amplification (`1` row) **and** score drift (`1.11e-16`) while shrinking memory `10.1×` for only `+0.045–0.071 ms` P50 query cost.
