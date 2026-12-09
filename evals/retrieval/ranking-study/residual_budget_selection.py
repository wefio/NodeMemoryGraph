"""Experiments 5 & 6: Dynamic residual evidence selection, rubber-band character budget, and unsupervised MIP reference."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
from scipy import sparse
from scipy.optimize import Bounds, LinearConstraint, milp

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import (
    CHAR_BUDGETS,
    EN_FROZEN,
    EN_TRACE,
    KS,
    MetricAccumulator,
    evaluate_order,
    iter_english_stores,
    mean_pairwise_jaccard,
    rank_descending,
    stratified_sample_ids,
)
from pooling_and_tidf import active_unit_columns, binary_term_matrix, cov_dedup_weights
from qkv_factor_replay import character_selection

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\ranking_study\exp5_6_residual_budget.json"
)


def potential_value(kind: str, u: np.ndarray | float) -> np.ndarray | float:
    """Normalized rubber-band budget potential E(u) for u = C / B in [0, 1]."""
    u_clip = np.clip(u, 0.0, 1.0)
    if kind == "linear":
        return u_clip
    if kind == "quadratic":
        return u_clip ** 2
    if kind == "log_barrier":
        # Regularized log barrier avoids divergence right at u=1 while keeping strict convex surge.
        return -np.log(np.maximum(1e-6, 1.0 - (1.0 - 1e-3) * u_clip))
    if kind == "piecewise_linear":
        return u_clip + 3.0 * np.maximum(0.0, u_clip - 0.70)
    raise ValueError(f"Unknown potential kind: {kind}")


def build_query_coverage(bin_terms, row_id: str, content, term_idf: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Build unsupervised (N_cand x |Q|) query-term coverage matrix and normalized IDF weights."""
    raw_ids = np.asarray(content.queries[row_id], dtype=np.int64)
    present = raw_ids[raw_ids >= 0]
    if len(present) == 0:
        return np.zeros((bin_terms.shape[0], 0), dtype=np.float64), np.zeros(0, dtype=np.float64)
    uniq, _ = np.unique(present, return_counts=True)
    cov = bin_terms[:, uniq].toarray().astype(np.float64)
    w = term_idf[uniq]
    w_sum = float(w.sum())
    w_norm = w / w_sum if w_sum > 1e-12 else np.full(len(uniq), 1.0 / len(uniq))
    return cov, w_norm


def dynamic_residual_order(
    base_score: np.ndarray,
    cov: np.ndarray,
    q_weights: np.ndarray,
    turn_adj: np.ndarray,
    jaccard_mat: np.ndarray,
    limit: int = 100,
    alpha_sat: float = 0.85,
    beta_res: float = 0.35,
    beta_cont: float = 0.10,
    beta_red: float = 0.25,
) -> np.ndarray:
    """Iterative dynamic residual greedy ranking for fixed top-K cutoff (K <= limit)."""
    n_cand = len(base_score)
    m_lim = min(limit, n_cand)
    # Work on top min(160, n_cand) shortlist by base score for bounded runtime while preserving top candidates
    pool_k = min(n_cand, max(m_lim, 160))
    cand_pool = np.argsort(-base_score, kind="stable")[:pool_k]
    b_sub = base_score[cand_pool]
    b_norm = (b_sub - b_sub.min()) / max(1e-6, float(b_sub.max() - b_sub.min()))
    cov_sub = cov[cand_pool]
    adj_sub = turn_adj[np.ix_(cand_pool, cand_pool)]
    jac_sub = jaccard_mat[np.ix_(cand_pool, cand_pool)]

    q_rem = q_weights.copy()
    used = np.zeros(pool_k, dtype=bool)
    max_adj = np.zeros(pool_k, dtype=np.float64)
    sum_jac = np.zeros(pool_k, dtype=np.float64)
    selected_local: list[int] = []

    for step in range(m_lim):
        cov_gain = (cov_sub @ q_rem) if len(q_rem) else np.zeros(pool_k, dtype=np.float64)
        red_mean = (sum_jac / step) if step > 0 else np.zeros(pool_k, dtype=np.float64)
        val = b_norm + beta_res * cov_gain + beta_cont * max_adj - beta_red * red_mean
        val[used] = -np.inf
        pick = int(np.argmax(val))
        used[pick] = True
        selected_local.append(pick)
        if len(q_rem):
            q_rem = q_rem * (1.0 - alpha_sat * cov_sub[pick])
        max_adj = np.maximum(max_adj, adj_sub[:, pick])
        sum_jac += jac_sub[:, pick]

    tail = np.setdiff1d(np.arange(n_cand), cand_pool[selected_local], assume_unique=True)
    tail_ord = tail[np.argsort(-base_score[tail], kind="stable")]
    return np.concatenate((cand_pool[selected_local], tail_ord))


def budgeted_residual_selection(
    base_score: np.ndarray,
    cov: np.ndarray,
    q_weights: np.ndarray,
    sizes: np.ndarray,
    jaccard_mat: np.ndarray,
    budget: int,
    potential_kind: str = "quadratic",
    lam: float = 0.5,
    alpha_sat: float = 0.85,
    beta_res: float = 0.35,
    beta_red: float = 0.25,
) -> np.ndarray:
    """Rubber-band budgeted residual selection under hard character cap B."""
    n_cand = len(base_score)
    pool_k = min(n_cand, 160)
    cand_pool = np.argsort(-base_score, kind="stable")[:pool_k]
    b_sub = base_score[cand_pool]
    b_norm = (b_sub - b_sub.min()) / max(1e-6, float(b_sub.max() - b_sub.min()))
    cov_sub = cov[cand_pool]
    sz_sub = sizes[cand_pool].astype(np.float64)
    jac_sub = jaccard_mat[np.ix_(cand_pool, cand_pool)]

    q_rem = q_weights.copy()
    used = np.zeros(pool_k, dtype=bool)
    sum_jac = np.zeros(pool_k, dtype=np.float64)
    selected_local: list[int] = []
    consumed = 0.0

    for step in range(pool_k):
        fits = (~used) & ((consumed + sz_sub) <= budget)
        if not np.any(fits):
            break
        u_now = consumed / budget
        u_next = (consumed + sz_sub) / budget
        band_cost = lam * (potential_value(potential_kind, u_next) - potential_value(potential_kind, u_now))
        cov_gain = (cov_sub @ q_rem) if len(q_rem) else np.zeros(pool_k, dtype=np.float64)
        red_mean = (sum_jac / step) if step > 0 else np.zeros(pool_k, dtype=np.float64)
        delta_v = b_norm + beta_res * cov_gain - beta_red * red_mean
        score = np.where(fits, delta_v - band_cost, -np.inf)
        pick = int(np.argmax(score))
        used[pick] = True
        selected_local.append(pick)
        consumed += float(sz_sub[pick])
        if len(q_rem):
            q_rem = q_rem * (1.0 - alpha_sat * cov_sub[pick])
        sum_jac += jac_sub[:, pick]

    return cand_pool[selected_local]


def batch_tensor_budget_selection(
    base_score: np.ndarray,
    cov: np.ndarray,
    q_weights: np.ndarray,
    sizes: np.ndarray,
    budget: int,
    beta_res: float = 0.35,
    lam: float = 0.5,
) -> np.ndarray:
    """Fast vectorized O(N) batch approximation scoring marginal density per char budget."""
    b_norm = (base_score - base_score.min()) / max(1e-6, float(base_score.max() - base_score.min()))
    q_cov = (cov @ q_weights) if len(q_weights) else np.zeros(len(base_score), dtype=np.float64)
    one_shot = b_norm + beta_res * q_cov - lam * (sizes.astype(np.float64) / budget)
    ord_fast = rank_descending(one_shot)
    return character_selection(ord_fast, sizes, budget)


def solve_unsupervised_mip_selection(
    b_norm_pool: np.ndarray,
    cov_pool: np.ndarray,
    q_weights: np.ndarray,
    sizes_pool: np.ndarray,
    budget: int,
    beta_res: float = 0.35,
    lam: float = 0.5,
    time_limit: float = 0.4,
) -> tuple[np.ndarray, float]:
    """Exact unsupervised MILP maximizing coverage-augmented score minus linear budget cost."""
    n_c, n_t = cov_pool.shape
    # Variables: [x_0..x_{n_c-1}, y_0..y_{n_t-1}]
    c_obj = np.concatenate((-(b_norm_pool - lam * (sizes_pool / budget)), -(beta_res * q_weights)))
    integrality = np.concatenate((np.ones(n_c, dtype=int), np.zeros(n_t, dtype=int)))
    lb = np.zeros(n_c + n_t, dtype=np.float64)
    ub = np.ones(n_c + n_t, dtype=np.float64)

    # Constraints:
    # 1. sum_i sizes[i] * x_i <= budget
    # 2. For each term t: y_t - sum_i cov[i,t] * x_i <= 0
    rows, cols, vals = [], [], []
    rhs = [float(budget)]
    for i in range(n_c):
        rows.append(0)
        cols.append(i)
        vals.append(float(sizes_pool[i]))
    for t in range(n_t):
        r_idx = 1 + t
        rhs.append(0.0)
        for i in np.flatnonzero(cov_pool[:, t] > 0.5):
            rows.append(r_idx)
            cols.append(int(i))
            vals.append(-1.0)
        rows.append(r_idx)
        cols.append(n_c + t)
        vals.append(1.0)

    a_mat = sparse.csc_matrix((vals, (rows, cols)), shape=(1 + n_t, n_c + n_t))
    res = milp(
        c=c_obj,
        integrality=integrality,
        bounds=Bounds(lb, ub),
        constraints=LinearConstraint(a_mat, -np.inf, np.asarray(rhs)),
        options={"time_limit": time_limit},
    )
    if res.x is None:
        return np.zeros(0, dtype=int), 0.0
    sel = np.flatnonzero(res.x[:n_c] > 0.5)
    y_cov = np.minimum(1.0, cov_pool[sel].sum(axis=0)) if len(sel) else np.zeros(n_t)
    obj_val = float((b_norm_pool[sel] - lam * (sizes_pool[sel] / budget)).sum() + beta_res * (q_weights @ y_cov))
    return sel, obj_val


def eval_subset(chosen: np.ndarray, gold: np.ndarray, sizes: np.ndarray, bin_terms) -> dict[str, float]:
    n_gold = gold.shape[1]
    cov = int(gold[chosen].any(axis=0).sum()) if len(chosen) else 0
    return {
        "goldCount": float(n_gold),
        "hits": float(cov),
        "all": float(cov == n_gold),
        "count": float(len(chosen)),
        "used": float(sizes[chosen].sum()) if len(chosen) else 0.0,
        "redundancy": mean_pairwise_jaccard(bin_terms, chosen),
    }


def reduce_budget_group(recs: list[dict[str, float]]) -> dict[str, float]:
    tot_g = max(1.0, sum(r["goldCount"] for r in recs))
    n_q = len(recs)
    ms = np.asarray([r.get("ms", 0.0) for r in recs], dtype=np.float64)
    return {
        "queries": n_q,
        "recall": float(sum(r["hits"] for r in recs) / tot_g),
        "allHit": float(sum(r["all"] for r in recs) / n_q),
        "meanCount": float(np.mean([r["count"] for r in recs])),
        "meanUsed": float(np.mean([r["used"] for r in recs])),
        "redundancy": float(np.mean([r["redundancy"] for r in recs])),
        "msP50": float(np.percentile(ms, 50)),
        "msP95": float(np.percentile(ms, 95)),
    }


def summarize_budget_acc(by_corpus: dict[str, list[dict[str, float]]]) -> dict:
    per_c = {c: reduce_budget_group(recs) for c, recs in sorted(by_corpus.items())}
    all_r = [r for recs in by_corpus.values() for r in recs]
    macro = {k: float(np.mean([v[k] for v in per_c.values()])) for k in per_c[next(iter(per_c))] if k != "queries"}
    return {"macro": macro, "micro": reduce_budget_group(all_r), "perCorpus": per_c}


def run_experiment() -> dict:
    """Run Experiments 5 & 6 across all 2,639 English queries (+ 150-query MIP reference)."""
    started = perf_counter()
    sample_keys = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=30)

    topk_accs: dict[str, MetricAccumulator] = {
        k: MetricAccumulator()
        for k in (
            "static_prod",
            "static_tidf_dedup58",
            "static_p90_58",
            "res_only_tidf58",
            "res_red_tidf58",
            "res_red_cont_tidf58",
            "res_red_cont_p90_58",
            "res_red_cont_prod",
        )
    }
    budget_accs: dict[tuple[int, str], dict[str, list[dict[str, float]]]] = {}
    for budget in CHAR_BUDGETS:
        for arm in (
            "static_prod_pack",
            "static_tidf58_pack",
            "static_p90_pack",
            "band_linear_l05",
            "band_quad_l05",
            "band_log_l05",
            "band_pwl_l05",
            "band_quad_l025",
            "band_quad_l10",
            "batch_fast_l05",
            "p90_band_quad_l05",
            "p90_band_log_l05",
            "p90_band_pwl_l05",
            "p90_batch_fast_l05",
            "prod_band_quad_l05",
            "prod_band_log_l05",
        ):
            budget_accs[budget, arm] = {}

    mip_compare: dict[int, list[dict]] = {b: [] for b in CHAR_BUDGETS}

    for store in iter_english_stores(include_qkv=False):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        n_mem = len(snap["ordinal"])
        term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
        turn_store = content.relations["turn"].toarray()
        np.fill_diagonal(turn_store, 0.0)
        turn_adj_store = (turn_store > 0).astype(np.float64)

        # Store-wide binary term matrix for fast per-store Jaccard calculation
        bin_store = content.raw.copy()
        bin_store.data = np.ones_like(bin_store.data)
        lengths_store = np.asarray(bin_store.sum(axis=1), dtype=np.float64).ravel()
        inter_store = (bin_store @ bin_store.T).toarray()
        denom_store = np.maximum(1.0, lengths_store[:, None] + lengths_store[None, :] - inter_store)
        jac_store = inter_store / denom_store
        np.fill_diagonal(jac_store, 0.0)

        for item in store["items"]:
            row = item["row"]
            ids = item["ids"]
            inv = item["inv"]
            sizes = item["sizes_row"]
            gold = item["gold"]
            values58 = item["values"]

            # Row-aligned matrices
            bin_terms = bin_store[inv]
            cov, q_w = build_query_coverage(bin_terms, row["id"], content, term_idf)
            turn_adj = turn_adj_store[np.ix_(inv, inv)]
            jac_mat = jac_store[np.ix_(inv, inv)]

            # Base rankings: production rank-derived score and unsupervised tidf_dedup_58
            prod_order = np.asarray(row["order"], dtype=np.int64)
            prod_score = np.empty(len(prod_order), dtype=np.float64)
            prod_score[prod_order] = np.arange(len(prod_order), 0, -1, dtype=np.float64)

            u58, z58, _ = active_unit_columns(values58)
            w_tidf = np.log((len(u58) + 1.0) / (u58.sum(axis=0) + 1.0))
            tidf_score = z58 @ cov_dedup_weights(z58, w_tidf, ridge=0.25)
            p90_vec = np.percentile(u58, 90, axis=0)
            p90_score = np.maximum(0.0, u58 - p90_vec[None, :]).mean(axis=1)

            # Experiment 5: Static vs Dynamic Residual (Top-K)
            rec_sp = evaluate_order(prod_order, gold, sizes, bin_terms)
            rec_sp["ms"] = 0.0
            topk_accs["static_prod"].add(corpus, rec_sp)

            ord_st = rank_descending(tidf_score)
            rec_st = evaluate_order(ord_st, gold, sizes, bin_terms)
            rec_st["ms"] = 0.0
            topk_accs["static_tidf_dedup58"].add(corpus, rec_st)

            ord_p90 = rank_descending(p90_score)
            rec_p90 = evaluate_order(ord_p90, gold, sizes, bin_terms)
            rec_p90["ms"] = 0.0
            topk_accs["static_p90_58"].add(corpus, rec_p90)

            for label, sc_base, b_res, b_cont, b_red in (
                ("res_only_tidf58", tidf_score, 0.35, 0.0, 0.0),
                ("res_red_tidf58", tidf_score, 0.35, 0.0, 0.25),
                ("res_red_cont_tidf58", tidf_score, 0.35, 0.10, 0.25),
                ("res_red_cont_p90_58", p90_score, 0.35, 0.10, 0.25),
                ("res_red_cont_prod", prod_score, 0.35, 0.10, 0.25),
            ):
                t_r = perf_counter()
                ord_dyn = dynamic_residual_order(
                    sc_base, cov, q_w, turn_adj, jac_mat, limit=50, beta_res=b_res, beta_cont=b_cont, beta_red=b_red
                )
                dt_ms = (perf_counter() - t_r) * 1000.0
                rec_d = evaluate_order(ord_dyn, gold, sizes, bin_terms)
                rec_d["ms"] = dt_ms
                topk_accs[label].add(corpus, rec_d)

            # Experiment 6: Rubber-band Character Budgets (B=4096, 16000)
            for budget in CHAR_BUDGETS:
                for label, ch, dt_ms in (
                    ("static_prod_pack", character_selection(prod_order, sizes, budget), 0.0),
                    ("static_tidf58_pack", character_selection(ord_st, sizes, budget), 0.0),
                    ("static_p90_pack", character_selection(ord_p90, sizes, budget), 0.0),
                ):
                    r_b = eval_subset(ch, gold, sizes, bin_terms)
                    r_b["ms"] = dt_ms
                    budget_accs[budget, label].setdefault(corpus, []).append(r_b)

                for label, base_sc, kind, lam in (
                    ("band_linear_l05", tidf_score, "linear", 0.5),
                    ("band_quad_l05", tidf_score, "quadratic", 0.5),
                    ("band_log_l05", tidf_score, "log_barrier", 0.5),
                    ("band_pwl_l05", tidf_score, "piecewise_linear", 0.5),
                    ("band_quad_l025", tidf_score, "quadratic", 0.25),
                    ("band_quad_l10", tidf_score, "quadratic", 1.0),
                    ("p90_band_quad_l05", p90_score, "quadratic", 0.5),
                    ("p90_band_log_l05", p90_score, "log_barrier", 0.5),
                    ("p90_band_pwl_l05", p90_score, "piecewise_linear", 0.5),
                    ("prod_band_quad_l05", prod_score, "quadratic", 0.5),
                    ("prod_band_log_l05", prod_score, "log_barrier", 0.5),
                ):
                    t_b = perf_counter()
                    ch = budgeted_residual_selection(
                        base_sc, cov, q_w, sizes, jac_mat, budget, potential_kind=kind, lam=lam
                    )
                    dt_ms = (perf_counter() - t_b) * 1000.0
                    r_b = eval_subset(ch, gold, sizes, bin_terms)
                    r_b["ms"] = dt_ms
                    budget_accs[budget, label].setdefault(corpus, []).append(r_b)

                for b_label, base_sc in (("batch_fast_l05", tidf_score), ("p90_batch_fast_l05", p90_score)):
                    t_f = perf_counter()
                    ch_fast = batch_tensor_budget_selection(base_sc, cov, q_w, sizes, budget, lam=0.5)
                    dt_fast = (perf_counter() - t_f) * 1000.0
                    r_f = eval_subset(ch_fast, gold, sizes, bin_terms)
                    r_f["ms"] = dt_fast
                    budget_accs[budget, b_label].setdefault(corpus, []).append(r_f)

                # Unsupervised MILP Reference vs Greedy & Batch on 150 stratified queries
                if (corpus, row["userId"], row["id"]) in sample_keys:
                    pool_k = min(len(tidf_score), 80)
                    top_p = np.argsort(-tidf_score, kind="stable")[:pool_k]
                    b_sub = tidf_score[top_p]
                    b_norm_p = (b_sub - b_sub.min()) / max(1e-6, float(b_sub.max() - b_sub.min()))
                    t_m = perf_counter()
                    sel_mip_local, obj_mip = solve_unsupervised_mip_selection(
                        b_norm_p, cov[top_p], q_w, sizes[top_p].astype(np.float64), budget, beta_res=0.35, lam=0.5
                    )
                    mip_ms = (perf_counter() - t_m) * 1000.0
                    sel_mip = top_p[sel_mip_local]

                    # Evaluate objective J of linear-band greedy & batch on the same candidate pool
                    sel_lin = budgeted_residual_selection(
                        b_norm_p, cov[top_p], q_w, sizes[top_p], jac_mat[np.ix_(top_p, top_p)],
                        budget, potential_kind="linear", lam=0.5, alpha_sat=1.0, beta_res=0.35, beta_red=0.0,
                    )
                    y_lin = np.minimum(1.0, cov[top_p][sel_lin].sum(axis=0)) if len(sel_lin) and cov.shape[1] else np.zeros(cov.shape[1])
                    obj_lin = float((b_norm_p[sel_lin] - 0.5 * (sizes[top_p][sel_lin] / budget)).sum() + 0.35 * (q_w @ y_lin))

                    sel_fast_p = batch_tensor_budget_selection(b_norm_p, cov[top_p], q_w, sizes[top_p], budget, beta_res=0.35, lam=0.5)
                    y_fast = np.minimum(1.0, cov[top_p][sel_fast_p].sum(axis=0)) if len(sel_fast_p) and cov.shape[1] else np.zeros(cov.shape[1])
                    obj_fast = float((b_norm_p[sel_fast_p] - 0.5 * (sizes[top_p][sel_fast_p] / budget)).sum() + 0.35 * (q_w @ y_fast))

                    n_g = max(1, gold.shape[1])
                    mip_compare[budget].append(
                        {
                            "gold": gold.shape[1],
                            "objMip": obj_mip,
                            "objGreedy": obj_lin,
                            "objBatch": obj_fast,
                            "mipRecall": float(gold[sel_mip].any(axis=0).sum()) / n_g if len(sel_mip) else 0.0,
                            "greedyRecall": float(gold[top_p[sel_lin]].any(axis=0).sum()) / n_g if len(sel_lin) else 0.0,
                            "batchRecall": float(gold[top_p[sel_fast_p]].any(axis=0).sum()) / n_g if len(sel_fast_p) else 0.0,
                            "mipMs": mip_ms,
                        }
                    )

    mip_summary = {}
    for budget, recs in mip_compare.items():
        tot_g = max(1, sum(r["gold"] for r in recs))
        obj_m = max(1e-9, sum(r["objMip"] for r in recs))
        mip_summary[str(budget)] = {
            "queries": len(recs),
            "greedyToMipObjRatio": float(sum(r["objGreedy"] for r in recs) / obj_m),
            "batchToMipObjRatio": float(sum(r["objBatch"] for r in recs) / obj_m),
            "mipMeanRecall": float(np.mean([r["mipRecall"] for r in recs])),
            "greedyMeanRecall": float(np.mean([r["greedyRecall"] for r in recs])),
            "batchMeanRecall": float(np.mean([r["batchRecall"] for r in recs])),
            "mipMsP50": float(np.percentile([r["mipMs"] for r in recs], 50)),
            "mipMsP95": float(np.percentile([r["mipMs"] for r in recs], 95)),
        }

    out = {
        "runAt": datetime.now(timezone.utc).isoformat(),
        "elapsedSeconds": perf_counter() - started,
        "residualTopK": {k: acc.summarize() for k, acc in topk_accs.items()},
        "rubberBandBudgets": {
            f"B{b}": {arm: summarize_budget_acc(by_c) for (bb, arm), by_c in budget_accs.items() if bb == b}
            for b in CHAR_BUDGETS
        },
        "unsupervisedMipVsApprox": mip_summary,
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return out


if __name__ == "__main__":
    res = run_experiment()
    print(f"Exp5&6 done in {res['elapsedSeconds']:.1f}s")
    print("=== Residual Top-K (macro) ===")
    for k, s in res["residualTopK"].items():
        m = s["macro"]
        print(f"  {k:22s} R@5/10/20={m['R@5']:.4f}/{m['R@10']:.4f}/{m['R@20']:.4f} All@20={m['All@20']:.4f} red20={m.get('redundancy@20',0):.4f} p50={m.get('msP50',0):.2f}ms")
    for b_key, arms in res["rubberBandBudgets"].items():
        print(f"=== Budget {b_key} (macro) ===")
        for arm, s in arms.items():
            m = s["macro"]
            print(f"  {arm:22s} recall={m['recall']:.4f} allHit={m['allHit']:.4f} cnt={m['meanCount']:.2f} used={m['meanUsed']:.0f} red={m['redundancy']:.4f} p50={m['msP50']:.2f}ms")
    print("=== Unsupervised MIP vs Fast Approx ===")
    print(res["unsupervisedMipVsApprox"])
