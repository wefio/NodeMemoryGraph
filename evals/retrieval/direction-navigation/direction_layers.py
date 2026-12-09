"""Direction navigation layers L1 (global w), L2 (query-type w), and L3 (label-free ops)."""
from __future__ import annotations

from collections import defaultdict
from typing import Iterable

import numpy as np
from scipy.optimize import minimize

from common import rank_descending

L3_OPERATORS = (
    "offset_resp",
    "rank_norm",
    "low_rank_mix",
    "ortho_basis_search",
    "forward_B",
    "reverse_B",
    "bidir_B",
    "K_expand",
    "query_residual",
    "local_id",
    "query_region",
    "multidir",
    "ext_MaxSim",
)

LAM_GRID = (1e-3, 1e-2, 1e-1)


def sup_scale_delta(raw_delta: np.ndarray, alpha: float) -> np.ndarray:
    """Center and sup-norm scale raw_delta into [-alpha, alpha] (0 if constant or alpha<=0)."""
    d = np.asarray(raw_delta, dtype=np.float64)
    if len(d) == 0 or (np.isfinite(alpha) and alpha <= 0.0):
        return np.zeros_like(d)
    dc = d - float(np.mean(d))
    max_abs = float(np.max(np.abs(dc)))
    if max_abs <= 1e-12:
        return np.zeros_like(d)
    if not np.isfinite(alpha):
        return dc / max_abs
    return float(alpha) * (dc / max_abs)


def order_with_sup_delta(
    base_c: np.ndarray,
    raw_delta: np.ndarray,
    alpha: float,
    tie_order: np.ndarray | None = None,
) -> np.ndarray:
    """Rank unified pool under s = base_c + alpha * centered(raw_delta)/max|centered(raw_delta)|.

    At ``alpha = 0``, recovers ``rank_descending(base_c, tie_order)``.
    At ``alpha = inf``, sorts purely by ``raw_delta`` with tie-break by ``base_c`` then ``tie_order``.
    """
    base = np.asarray(base_c, dtype=np.float64)
    n = len(base)
    tie = np.arange(n, dtype=np.int64) if tie_order is None else np.asarray(tie_order, dtype=np.int64)
    if np.isfinite(alpha) and alpha <= 0.0:
        return rank_descending(base, tie)

    d = np.asarray(raw_delta, dtype=np.float64)
    dc = d - float(np.mean(d)) if len(d) else d
    max_abs = float(np.max(np.abs(dc))) if len(dc) else 0.0
    if max_abs <= 1e-12:
        return rank_descending(base, tie)

    if not np.isfinite(alpha):
        return np.lexsort((tie, -base, -(dc / max_abs)))

    s_new = base + float(alpha) * (dc / max_abs)
    return rank_descending(s_new, tie)


def score_order_hits(order: np.ndarray, gold_pool: np.ndarray, k: int = 20) -> tuple[int, int]:
    """Return (covered_slots_in_top_k, total_slots)."""
    n_slots = int(gold_pool.shape[1])
    if n_slots == 0 or len(order) == 0:
        return 0, n_slots
    hits = int(gold_pool[order[: min(k, len(order))]].any(axis=0).sum())
    return hits, n_slots


def assign_store_folds(records: list[dict], n_folds: int = 5) -> np.ndarray:
    """Deterministic stratified Group-K-Fold by (corpus, userId), keeping every store intact."""
    by_store: dict[tuple[str, str], int] = defaultdict(int)
    for rec in records:
        by_store[(rec["corpus"], rec["userId"])] += 1

    # Balance both corpus and query volume across folds via round-robin on sorted stores
    stores_sorted = sorted(by_store.keys(), key=lambda st: (st[0], -by_store[st], st[1]))
    store_fold = {st: idx % n_folds for idx, st in enumerate(stores_sorted)}
    return np.array([store_fold[(rec["corpus"], rec["userId"])] for rec in records], dtype=np.int64)


def _prepare_pairwise_records(records: list[dict]) -> list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
    prepared = []
    for rec in records:
        gold = rec["goldPool"]
        any_g = gold.any(axis=1)
        pos = np.flatnonzero(any_g)
        neg = np.flatnonzero(~any_g)
        if len(pos) == 0 or len(neg) == 0:
            continue
        prepared.append(
            (
                np.asarray(rec["ZPool"], dtype=np.float64),
                np.asarray(rec["baseC"], dtype=np.float64),
                pos,
                neg,
            )
        )
    return prepared


def fit_pairwise_logistic(
    records: list[dict],
    lam: float = 1e-2,
    w_init: np.ndarray | None = None,
    max_iter: int = 60,
) -> np.ndarray:
    """Fit linear direction w minimizing per-query normalized pairwise logistic loss + 0.5*lam*||w||^2."""
    if not records:
        return np.zeros(0, dtype=np.float64)
    dim = int(records[0]["ZPool"].shape[1])
    prep = _prepare_pairwise_records(records)
    if not prep:
        return np.zeros(dim, dtype=np.float64) if w_init is None else np.asarray(w_init, dtype=np.float64).copy()

    n_q = float(len(prep))
    w0 = np.zeros(dim, dtype=np.float64) if w_init is None else np.asarray(w_init, dtype=np.float64).copy()

    def obj_and_grad(w: np.ndarray) -> tuple[float, np.ndarray]:
        total_loss = 0.0
        grad_w = np.zeros(dim, dtype=np.float64)
        for z_mat, base_c, pos, neg in prep:
            scores = base_c + z_mat @ w
            # D[p, n] = s[pos[p]] - s[neg[n]]
            diff = scores[pos, None] - scores[neg, None].T
            # Numerically stable log(1 + exp(-diff)) and sigmoid(-diff) = 1 / (1 + exp(diff))
            loss_mat = np.logaddexp(0.0, -diff)
            total_loss += float(np.mean(loss_mat))
            p_err = 1.0 / (1.0 + np.exp(np.clip(diff, -40.0, 40.0)))
            scale = 1.0 / float(diff.size)
            g_pos = -np.sum(p_err, axis=1) * scale
            g_neg = np.sum(p_err, axis=0) * scale
            grad_w += z_mat[pos].T @ g_pos + z_mat[neg].T @ g_neg

        loss = total_loss / n_q + 0.5 * float(lam) * float(np.dot(w, w))
        grad = grad_w / n_q + float(lam) * w
        return loss, grad

    res = minimize(obj_and_grad, w0, jac=True, method="L-BFGS-B", options={"maxiter": max_iter, "ftol": 1e-8})
    return np.asarray(res.x, dtype=np.float64)


def _eval_w_micro_r20(records: list[dict], w: np.ndarray, alpha: float = 0.25, k: int = 20) -> float:
    hits_sum = 0
    slots_sum = 0
    for rec in records:
        z_mat = np.asarray(rec["ZPool"], dtype=np.float64)
        raw = z_mat @ w
        order = order_order = order_with_sup_delta(rec["baseC"], raw, alpha, rec["tieOrder"])
        h, g = score_order_hits(order_order, rec["goldPool"], k=k)
        hits_sum += h
        slots_sum += g
    return float(hits_sum / max(1, slots_sum))


def select_lambda_and_fit(
    train_records: list[dict],
    lam_grid: Iterable[float] = LAM_GRID,
    k: int = 20,
    min_inner: int = 8,
) -> tuple[np.ndarray, float]:
    """Select L2 penalty via an inner store-grouped validation split inside train_records, then refit."""
    lams = tuple(lam_grid)
    if len(train_records) < min_inner:
        return fit_pairwise_logistic(train_records, lam=lams[min(1, len(lams) - 1)]), float(lams[min(1, len(lams) - 1)])

    stores = sorted({(r["corpus"], r["userId"]) for r in train_records})
    if len(stores) >= 4:
        val_stores = {st for idx, st in enumerate(stores) if idx % 4 == 0}
        inner_tr = [r for r in train_records if (r["corpus"], r["userId"]) not in val_stores]
        inner_va = [r for r in train_records if (r["corpus"], r["userId"]) in val_stores]
    else:
        inner_tr = [r for i, r in enumerate(train_records) if i % 4 != 0]
        inner_va = [r for i, r in enumerate(train_records) if i % 4 == 0]

    if not inner_tr or not inner_va:
        chosen_lam = float(lams[min(1, len(lams) - 1)])
        return fit_pairwise_logistic(train_records, lam=chosen_lam), chosen_lam

    best_lam = float(lams[0])
    best_score = (-1.0, -1.0)
    for lam in lams:
        w_try = fit_pairwise_logistic(inner_tr, lam=float(lam))
        s25 = _eval_w_micro_r20(inner_va, w_try, alpha=0.25, k=k)
        sinf = _eval_w_micro_r20(inner_va, w_try, alpha=float("inf"), k=k)
        sc = (s25, sinf)
        if sc > best_score:
            best_score = sc
            best_lam = float(lam)

    w_full = fit_pairwise_logistic(train_records, lam=best_lam)
    return w_full, best_lam


def summarize_hits(hits: list[int], golds: list[int], any_hits: list[int], corpora: list[str], extra_op_hits: dict[str, list[int]] | None = None) -> dict:
    """Compute micro R@20, macro R@20 (over corpora), and Any@20."""
    tot_g = max(1, sum(golds))
    micro = float(sum(hits) / tot_g)
    any_r = float(sum(any_hits) / max(1, len(any_hits)))
    by_c: dict[str, tuple[int, int]] = defaultdict(lambda: (0, 0))
    for h, g, c in zip(hits, golds, corpora):
        ch, cg = by_c[c]
        by_c[c] = (ch + h, cg + g)
    macro = float(np.mean([ch / max(1, cg) for ch, cg in by_c.values()])) if by_c else 0.0
    return {"microR@20": micro, "macroR@20": macro, "Any@20": any_r}


def evaluate_direction_layers_cv(
    records: list[dict],
    alphas: tuple[float, ...],
    n_folds: int = 5,
    k: int = 20,
    l3_ops: tuple[str, ...] = L3_OPERATORS,
) -> dict:
    """Run store-grouped K-fold CV across L1 (global w), L2 (query-type w), and L3 (label-free ops)."""
    folds = assign_store_folds(records, n_folds=n_folds)
    n_q = len(records)
    golds = [int(r["nGold"]) for r in records]
    corpora = [r["corpus"] for r in records]

    # Pre-fit models per outer fold
    fold_models = []
    l1_lams = []
    l2_counts = defaultdict(int)
    l2_fallback_count = 0

    for f in range(n_folds):
        tr_idx = np.flatnonzero(folds != f)
        va_idx = np.flatnonzero(folds == f)
        tr_recs = [records[i] for i in tr_idx]
        va_recs = [records[i] for i in va_idx]

        # L1
        w_global, lam_g = select_lambda_and_fit(tr_recs, k=k)
        l1_lams.append(lam_g)

        # L2 by queryCategory
        by_cat: dict[str, list[dict]] = defaultdict(list)
        for r in tr_recs:
            by_cat[r["categoryKey"]].append(r)
        w_by_cat: dict[str, np.ndarray] = {}
        for cat, cat_recs in by_cat.items():
            trainable = _prepare_pairwise_records(cat_recs)
            if len(trainable) >= 3:
                w_cat, _ = select_lambda_and_fit(cat_recs, k=k)
                w_by_cat[cat] = w_cat
                l2_counts[cat] += 1
        for r in va_recs:
            if r["categoryKey"] not in w_by_cat:
                l2_fallback_count += 1

        fold_models.append({"tr_idx": tr_idx, "va_idx": va_idx, "w_global": w_global, "w_by_cat": w_by_cat})

    # Also fit full L1 & L2 models for in-train diagnostics and external transfer
    w_global_all, lam_all = select_lambda_and_fit(records, k=k)
    by_cat_all: dict[str, list[dict]] = defaultdict(list)
    for r in records:
        by_cat_all[r["categoryKey"]].append(r)
    w_by_cat_all: dict[str, np.ndarray] = {}
    for cat, cat_recs in by_cat_all.items():
        if len(_prepare_pairwise_records(cat_recs)) >= 3:
            w_by_cat_all[cat], _ = select_lambda_and_fit(cat_recs, k=k)

    # Evaluate across alpha grid and collect per-fold train/val hits for nested selection
    curves: dict[str, dict[str, dict]] = {}
    per_query_hits: dict[str, object] = defaultdict(lambda: defaultdict(lambda: [0] * n_q))
    per_query_slot_hits: dict[str, dict[str, list[list[bool]]]] = defaultdict(dict)
    # nested_candidates[(fold, arm_name, akey)] = (train_micro, val_hits_dict, extra_meta)
    fold_train_scores: dict[tuple[int, str, str], float] = {}
    fold_val_hits: dict[tuple[int, str, str], dict[int, int]] = {}
    fold_l3_ops: dict[tuple[int, str], str] = {}

    for alpha in alphas:
        akey = "inf" if not np.isfinite(alpha) else f"{alpha:g}"
        alpha_out: dict[str, dict] = {}

        l1_cv_h, l1_cv_a = [0] * n_q, [0] * n_q
        l1_cv_slots = [[] for _ in range(n_q)]
        l1_tr_h_all, l1_tr_g_all, l1_tr_a_all, l1_tr_c_all = [], [], [], []
        l2_cv_h, l2_cv_a = [0] * n_q, [0] * n_q
        l2_cv_slots = [[] for _ in range(n_q)]
        l2_tr_h_all, l2_tr_g_all, l2_tr_a_all, l2_tr_c_all = [], [], [], []

        for f_idx, fm in enumerate(fold_models):
            w_g = fm["w_global"]
            w_cats = fm["w_by_cat"]
            f_val_l1: dict[int, int] = {}
            f_val_l2: dict[int, int] = {}
            for i in fm["va_idx"]:
                ii = int(i)
                r = records[ii]
                z_m = np.asarray(r["ZPool"], dtype=np.float64)
                ord1 = order_with_sup_delta(r["baseC"], z_m @ w_g, alpha, r["tieOrder"])
                h1, _ = score_order_hits(ord1, r["goldPool"], k=k)
                l1_cv_h[ii] = h1
                l1_cv_a[ii] = int(h1 >= 1)
                l1_cv_slots[ii] = np.asarray(r["goldPool"])[ord1[:k]].any(axis=0).tolist()
                f_val_l1[ii] = h1

                w_c = w_cats.get(r["categoryKey"], w_g)
                ord2 = order_with_sup_delta(r["baseC"], z_m @ w_c, alpha, r["tieOrder"])
                h2, _ = score_order_hits(ord2, r["goldPool"], k=k)
                l2_cv_h[ii] = h2
                l2_cv_a[ii] = int(h2 >= 1)
                l2_cv_slots[ii] = np.asarray(r["goldPool"])[ord2[:k]].any(axis=0).tolist()
                f_val_l2[ii] = h2

            tr_h1_sum, tr_h2_sum, tr_g_sum = 0, 0, 0
            for i in fm["tr_idx"]:
                ii = int(i)
                r = records[ii]
                z_m = np.asarray(r["ZPool"], dtype=np.float64)
                ord1 = order_with_sup_delta(r["baseC"], z_m @ w_g, alpha, r["tieOrder"])
                h1, _ = score_order_hits(ord1, r["goldPool"], k=k)
                l1_tr_h_all.append(h1)
                l1_tr_g_all.append(int(r["nGold"]))
                l1_tr_a_all.append(int(h1 >= 1))
                l1_tr_c_all.append(r["corpus"])
                tr_h1_sum += h1

                w_c = w_cats.get(r["categoryKey"], w_g)
                ord2 = order_with_sup_delta(r["baseC"], z_m @ w_c, alpha, r["tieOrder"])
                h2, _ = score_order_hits(ord2, r["goldPool"], k=k)
                l2_tr_h_all.append(h2)
                l2_tr_g_all.append(int(r["nGold"]))
                l2_tr_a_all.append(int(h2 >= 1))
                l2_tr_c_all.append(r["corpus"])
                tr_h2_sum += h2
                tr_g_sum += int(r["nGold"])

            denom_f = max(1, tr_g_sum)
            fold_train_scores[(f_idx, "L1_global", akey)] = float(tr_h1_sum / denom_f)
            fold_train_scores[(f_idx, "L2_category", akey)] = float(tr_h2_sum / denom_f)
            fold_val_hits[(f_idx, "L1_global", akey)] = f_val_l1
            fold_val_hits[(f_idx, "L2_category", akey)] = f_val_l2

        alpha_out["L1_global_cv"] = summarize_hits(l1_cv_h, golds, l1_cv_a, corpora)
        alpha_out["L1_global_train"] = summarize_hits(l1_tr_h_all, l1_tr_g_all, l1_tr_a_all, l1_tr_c_all)
        alpha_out["L2_category_cv"] = summarize_hits(l2_cv_h, golds, l2_cv_a, corpora)
        alpha_out["L2_category_train"] = summarize_hits(l2_tr_h_all, l2_tr_g_all, l2_tr_a_all, l2_tr_c_all)
        per_query_hits["L1_global_cv"][akey] = l1_cv_h
        per_query_hits["L2_category_cv"][akey] = l2_cv_h
        per_query_slot_hits["L1_global_cv"][akey] = l1_cv_slots
        per_query_slot_hits["L2_category_cv"][akey] = l2_cv_slots

        # L3 fixed operators & train-fold-selected best L3 operator evaluated on val fold
        op_hits: dict[str, list[int]] = {op: [0] * n_q for op in l3_ops}
        op_slots: dict[str, list[list[bool]]] = {op: [[] for _ in range(n_q)] for op in l3_ops}
        op_any: dict[str, list[int]] = {op: [0] * n_q for op in l3_ops}
        for i, r in enumerate(records):
            deltas = r["l3DeltasPool"]
            for op in l3_ops:
                raw_d = deltas.get(op)
                if raw_d is None:
                    ord_op = rank_descending(r["baseC"], r["tieOrder"])
                else:
                    ord_op = order_with_sup_delta(r["baseC"], raw_d, alpha, r["tieOrder"])
                hop, _ = score_order_hits(ord_op, r["goldPool"], k=k)
                op_hits[op][i] = hop
                op_slots[op][i] = np.asarray(r["goldPool"])[ord_op[:k]].any(axis=0).tolist()
                op_any[op][i] = int(hop >= 1)

        for op in l3_ops:
            alpha_out[f"L3/{op}"] = summarize_hits(op_hits[op], golds, op_any[op], corpora)

        l3_best_cv_h, l3_best_cv_a = [0] * n_q, [0] * n_q
        l3_best_cv_slots = [[] for _ in range(n_q)]
        chosen_ops = []
        for f_idx, fm in enumerate(fold_models):
            tr_idx = fm["tr_idx"]
            va_idx = fm["va_idx"]
            tr_gold = max(1, sum(golds[int(i)] for i in tr_idx))
            best_op = max(l3_ops, key=lambda op: sum(op_hits[op][int(i)] for i in tr_idx) / tr_gold)
            chosen_ops.append(best_op)
            tr_l3_micro = float(sum(op_hits[best_op][int(i)] for i in tr_idx) / tr_gold)
            fold_train_scores[(f_idx, "L3_best", akey)] = tr_l3_micro
            fold_l3_ops[(f_idx, akey)] = best_op
            f_val_l3: dict[int, int] = {}
            for i in va_idx:
                ii = int(i)
                l3_best_cv_h[ii] = op_hits[best_op][ii]
                l3_best_cv_a[ii] = op_any[best_op][ii]
                l3_best_cv_slots[ii] = op_slots[best_op][ii]
                f_val_l3[ii] = op_hits[best_op][ii]
            fold_val_hits[(f_idx, "L3_best", akey)] = f_val_l3

        best_cv_sum = summarize_hits(l3_best_cv_h, golds, l3_best_cv_a, corpora)
        best_cv_sum["foldSelectedOps"] = chosen_ops
        alpha_out["L3_best_cv"] = best_cv_sum
        per_query_hits["L3_best_cv"][akey] = l3_best_cv_h
        per_query_slot_hits["L3_best_cv"][akey] = l3_best_cv_slots

        curves[akey] = alpha_out

    # Nested outer-CV selection:
    # 1) Global nestedSelected (alpha_cap = largest / inf)
    # 2) Same-amplitude nestedSelectedByAlpha[alpha_cap] restricting candidate alpha <= alpha_cap
    ordered_akeys = [
        ("inf" if not np.isfinite(a) else f"{a:g}")
        for a in sorted(alphas, key=lambda x: (not np.isfinite(x), float(x)))
    ]

    def _run_nested_for_cap(allowed_akeys: list[str]) -> tuple[dict, list[int]]:
        n_hits = [0] * n_q
        n_any = [0] * n_q
        f_sels = []
        for f_idx, fm in enumerate(fold_models):
            best_tr = -1.0
            best_arm = "L1_global"
            best_ak = allowed_akeys[0]
            for ak in allowed_akeys:
                for arm_name in ("L1_global", "L2_category", "L3_best"):
                    sc = fold_train_scores[(f_idx, arm_name, ak)]
                    if sc > best_tr + 1e-12:
                        best_tr = sc
                        best_arm = arm_name
                        best_ak = ak
            vhits = fold_val_hits[(f_idx, best_arm, best_ak)]
            val_g = max(1, sum(golds[int(i)] for i in fm["va_idx"]))
            val_h_sum = 0
            for ii, hv in vhits.items():
                n_hits[ii] = hv
                n_any[ii] = int(hv >= 1)
                val_h_sum += hv
            sel_rec = {
                "fold": int(f_idx),
                "arm": best_arm,
                "alpha": best_ak,
                "trainMicroR@20": float(best_tr),
                "valMicroR@20": float(val_h_sum / val_g),
            }
            if best_arm == "L3_best":
                sel_rec["l3Op"] = fold_l3_ops[(f_idx, best_ak)]
            f_sels.append(sel_rec)
        summary = summarize_hits(n_hits, golds, n_any, corpora)
        summary["protocolTag"] = "NESTED_OUTER_CV_TRAIN_SELECTED"
        summary["foldSelections"] = f_sels
        return summary, n_hits

    nested_by_alpha: dict[str, dict] = {}
    nested_hits_by_alpha: dict[str, list[int]] = {}
    for cap_idx, ak_cap in enumerate(ordered_akeys):
        cap_summary, cap_hits = _run_nested_for_cap(ordered_akeys[: cap_idx + 1])
        cap_summary["alphaCap"] = ak_cap
        nested_by_alpha[ak_cap] = cap_summary
        nested_hits_by_alpha[ak_cap] = cap_hits

    nested_summary = nested_by_alpha[ordered_akeys[-1]]
    per_query_hits["nested_cv"] = nested_hits_by_alpha[ordered_akeys[-1]]
    per_query_hits["nested_cv_by_alpha"] = nested_hits_by_alpha

    return {
        "nQueries": n_q,
        "nFolds": n_folds,
        "l1FoldLambdas": l1_lams,
        "l2FallbackCount": int(l2_fallback_count),
        "curves": curves,
        "nestedSelected": nested_summary,
        "nestedSelectedByAlpha": nested_by_alpha,
        "perQueryHits": per_query_hits,
        "perQuerySlotHits": per_query_slot_hits,
        "fullModels": {"wGlobal": w_global_all, "lamGlobal": lam_all, "wByCat": w_by_cat_all},
    }


def evaluate_fixed_weight_transfer(
    records: list[dict],
    w_global: np.ndarray,
    alphas: tuple[float, ...],
    k: int = 20,
) -> dict[str, dict]:
    """Evaluate a pre-trained EN global w_global on ZH records across alpha grid."""
    golds = [int(r["nGold"]) for r in records]
    corpora = [r["corpus"] for r in records]
    out: dict[str, dict] = {}
    for alpha in alphas:
        akey = "inf" if not np.isfinite(alpha) else f"{alpha:g}"
        hs, anys = [], []
        for r in records:
            z_m = np.asarray(r["ZPool"], dtype=np.float64)
            ord_t = order_with_sup_delta(r["baseC"], z_m @ w_global, alpha, r["tieOrder"])
            h, _ = score_order_hits(ord_t, r["goldPool"], k=k)
            hs.append(h)
            anys.append(int(h >= 1))
        out[akey] = summarize_hits(hs, golds, anys, corpora)
    return out
