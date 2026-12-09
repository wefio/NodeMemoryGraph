"""Incremental spaces around s_prod, offline MIP reachability, and prod-driven illumination/K-expansion."""
from __future__ import annotations

from time import perf_counter

import numpy as np
from scipy import sparse
from scipy.optimize import Bounds, LinearConstraint, milp

from common import rank_descending
from prod_anchors import (
    normalize_delta_to_scale,
    orthonormal_basis_with_rank,
    project_production_onto_space,
    replay_production_ksensitive,
    task_effective_rank,
)
from set_volume_dpp import map_relevance


def _task_rank_from_q(q: np.ndarray, num_rank: int, s: np.ndarray, target_vec: np.ndarray, energy_frac: float = 0.95) -> dict:
    from prod_anchors import effective_rank_from_singulars
    eff_rank = effective_rank_from_singulars(s)
    if num_rank == 0:
        return {"numRank": 0, "effRank": 0.0, "taskEffRank": 0}
    y = np.asarray(target_vec, dtype=np.float64)
    y_c = y - float(np.mean(y))
    coeffs = q.T @ y_c
    e = np.sort(coeffs * coeffs)[::-1]
    tot = float(e.sum())
    if tot <= 1e-18:
        return {"numRank": num_rank, "effRank": eff_rank, "taskEffRank": 0}
    cum = np.cumsum(e) / tot
    k95 = int(np.searchsorted(cum, energy_frac) + 1)
    return {"numRank": num_rank, "effRank": eff_rank, "taskEffRank": min(num_rank, k95)}


def analyze_spaces_around_prod(
    s_eff: np.ndarray,
    features: np.ndarray,
    values67: np.ndarray,
    expanded_mat: np.ndarray,
    gold: np.ndarray,
) -> dict:
    """Measure R^2, orthogonal residual, numerical/effective/task-effective rank, and novelty wrt s_prod & features."""
    static58 = values67[:, :58]
    q58, rk58, s58 = orthonormal_basis_with_rank(static58)
    s20_dim = min(20, q58.shape[1])
    alg_s20 = q58[:, :s20_dim]

    q_feat, _, _ = orthonormal_basis_with_rank(features)
    q_v67, rk67, s67 = orthonormal_basis_with_rank(values67)
    q_exp, rk_exp, s_exp = orthonormal_basis_with_rank(expanded_mat)

    s_mean = float(np.mean(s_eff)) if len(s_eff) else 0.0
    s_c = s_eff - s_mean
    s_denom = float(np.linalg.norm(s_c))
    gold_ind = np.asarray(gold, dtype=bool).any(axis=1).astype(np.float64)

    cached = {
        "static58": (static58, q58, rk58, s58),
        "algebraic_S20": (alg_s20, alg_s20, s20_dim, np.ones(s20_dim, dtype=np.float64)),
        "values67": (values67, q_v67, rk67, s67),
        "expanded_K": (expanded_mat, q_exp, rk_exp, s_exp),
    }
    out = {}
    for name, (mat, q, rk, s_vals) in cached.items():
        if rk == 0:
            res_ratio = 1.0 if s_denom > 1e-12 else 0.0
        else:
            r_perp = s_c - q @ (q.T @ s_c)
            res_ratio = float(np.linalg.norm(r_perp)) / s_denom if s_denom > 1e-12 else 0.0
        r2 = max(0.0, 1.0 - res_ratio * res_ratio)
        t_prod = _task_rank_from_q(q, rk, s_vals, s_eff)
        t_gold = _task_rank_from_q(q, rk, s_vals, gold_ind)

        # Orthogonal novelty wrt 5D production features and wrt values67
        m_c = mat - mat.mean(axis=0, keepdims=True)
        m_norm = max(1e-12, float(np.linalg.norm(m_c)))
        nov_feat = float(np.linalg.norm(m_c - q_feat @ (q_feat.T @ m_c)) / m_norm) if q_feat.shape[1] else 1.0
        nov_v67 = float(np.linalg.norm(m_c - q_v67 @ (q_v67.T @ m_c)) / m_norm) if (name != "values67" and name != "static58" and name != "algebraic_S20" and q_v67.shape[1]) else 0.0

        out[name] = {
            "cols": int(mat.shape[1]),
            "r2Explained": float(r2),
            "residualRatio": float(res_ratio),
            "numRank": t_prod["numRank"],
            "effRank": t_prod["effRank"],
            "taskEffRankProd": t_prod["taskEffRank"],
            "taskEffRankGold": t_gold["taskEffRank"],
            "noveltyVsFeatures5": nov_feat,
            "noveltyVsValues67": nov_v67,
        }
    return out


def local_weight_search_oracle(
    s_eff: np.ndarray,
    features: np.ndarray,
    curves: np.ndarray,
    order_ref: np.ndarray,
    space_mat: np.ndarray,
    gold: np.ndarray,
    *,
    budget: int = 200,
    seed: int = 223101,
    alpha_bound: float = 0.25,
) -> dict:
    """Strictly offline fixed-budget local weight search (positive cone, signed, local ortho) around s_prod."""
    n_cand = len(s_eff)
    n_gold = max(1, gold.shape[1])
    if n_cand == 0 or space_mat.shape[1] == 0:
        return {"coneR@20": 0.0, "signedR@20": 0.0, "localOrthoR@20": 0.0}

    rng = np.random.default_rng(seed)
    mat = np.asarray(space_mat, dtype=np.float64)
    col_sd = np.maximum(1e-6, np.std(mat, axis=0))
    mat_norm = (mat - mat.mean(axis=0, keepdims=True)) / col_sd[None, :]
    q_ortho, r_ortho, _ = orthonormal_basis_with_rank(mat)

    def _eval_batch(deltas: np.ndarray) -> float:
        best_r20 = int(gold[order_ref[:20]].any(axis=0).sum()) / n_gold
        for idx in range(len(deltas)):
            d = normalize_delta_to_scale(deltas[idx], s_eff, alpha=alpha_bound)
            # Fast Top-20 proxy check with realized anchor score first, exact k-sensitive replay on improvements
            cand_s = s_eff + d
            top20 = rank_descending(cand_s)[:20]
            h = int(gold[top20].any(axis=0).sum()) / n_gold
            if h > best_r20:
                ord_exact = replay_production_ksensitive(features, curves, order_ref, delta=d)
                h_exact = int(gold[ord_exact[:20]].any(axis=0).sum()) / n_gold
                if h_exact > best_r20:
                    best_r20 = h_exact
        return float(best_r20)

    d_dim = mat_norm.shape[1]
    w_cone = np.abs(rng.normal(0.0, 1.0, size=(budget, d_dim)))
    w_signed = rng.normal(0.0, 1.0, size=(budget, d_dim))
    if r_ortho > 0:
        w_ortho = rng.normal(0.0, 1.0, size=(budget, r_ortho))
        d_ortho = w_ortho @ q_ortho.T
    else:
        d_ortho = np.zeros((budget, n_cand), dtype=np.float64)

    return {
        "coneR@20": _eval_batch(w_cone @ mat_norm.T),
        "signedR@20": _eval_batch(w_signed @ mat_norm.T),
        "localOrthoR@20": _eval_batch(d_ortho),
    }


def solve_additive_coverage_mip(
    base_s: np.ndarray,
    x_delta: np.ndarray,
    cover: np.ndarray,
    k: int = 20,
    w_bound: float = 5.0,
    max_delta_abs: float | None = None,
    time_limit: float = 3.0,
    eps: float = 1e-3,
) -> dict:
    """Offline exact MILP maximizing gold coverage in Top-K under s_i = base_s[i] + x_delta[i] @ w."""
    base = np.asarray(base_s, dtype=np.float64)
    xd = np.asarray(x_delta, dtype=np.float64)
    cover_bool = np.asarray(cover, dtype=bool)
    n_cand, d = xd.shape
    n_labels = cover_bool.shape[1]
    max_possible = int(np.sum(cover_bool.any(axis=0)))
    if n_labels == 0 or max_possible == 0:
        return {"coverage": 0, "recall": 0.0, "optimal": True, "w": np.zeros(d)}
    if n_cand <= k:
        return {"coverage": max_possible, "recall": 1.0, "optimal": True, "w": np.zeros(d)}

    # Preserve the full candidate universe: a candidate outside the base-score
    # top slice can become top-K under the allowed additive perturbation.

    base_c = (base - float(np.mean(base))) / max(1e-6, float(np.std(base)))
    row_l1 = np.sum(np.abs(xd), axis=1)
    max_abs_delta = float(max(row_l1.max(), 1.0) * w_bound) if max_delta_abs is None else float(max_delta_abs)
    t_lo = float(np.min(base_c)) - max_abs_delta - 1.0
    t_hi = float(np.max(base_c)) + max_abs_delta + 1.0
    t_span = max(2.0, t_hi - t_lo)
    big_m = np.abs(base_c - t_hi) + row_l1 * w_bound + t_span + 1.0

    # Variables: [w (d), t (1), y (n_cand), u (n_labels)]
    n_vars = d + 1 + n_cand + n_labels
    t_col = d
    y_start = d + 1
    u_start = y_start + n_cand

    c_obj = np.zeros(n_vars, dtype=np.float64)
    c_obj[u_start:] = -1.0

    integrality = np.zeros(n_vars, dtype=int)
    integrality[y_start:] = 1

    lb = np.full(n_vars, -w_bound, dtype=np.float64)
    ub = np.full(n_vars, w_bound, dtype=np.float64)
    lb[t_col], ub[t_col] = t_lo, t_hi
    lb[y_start:], ub[y_start:] = 0.0, 1.0

    rows, cols, vals = [], [], []
    lbs, ubs = [], []
    r_idx = 0

    # 1. Rank-cutoff linearization:
    # Selected (y_i=1): x_i @ w - t >= eps - base_c[i]  ->  x_i @ w - t + M_i*(1 - y_i) >= eps - base_c[i]
    # Unselected (y_i=0): x_i @ w - t <= -eps - base_c[i] + M_i*y_i
    for i in range(n_cand):
        nz = np.flatnonzero(np.abs(xd[i]) > 1e-12)
        # x_i @ w - t - M_i y_i >= eps - base_c[i] - M_i
        rows.extend([r_idx] * (len(nz) + 2))
        cols.extend(list(nz) + [t_col, y_start + i])
        vals.extend(list(xd[i, nz]) + [-1.0, -big_m[i]])
        lbs.append(eps - base_c[i] - big_m[i])
        ubs.append(np.inf)
        r_idx += 1

        # x_i @ w - t - M_i y_i <= -eps - base_c[i]
        rows.extend([r_idx] * (len(nz) + 2))
        cols.extend(list(nz) + [t_col, y_start + i])
        vals.extend(list(xd[i, nz]) + [-1.0, -big_m[i]])
        lbs.append(-np.inf)
        ubs.append(-eps - base_c[i])
        r_idx += 1

        if max_delta_abs is not None and len(nz) > 0:
            rows.extend([r_idx] * len(nz))
            cols.extend(list(nz))
            vals.extend(list(xd[i, nz]))
            lbs.append(-float(max_delta_abs))
            ubs.append(float(max_delta_abs))
            r_idx += 1

    # 2. Cardinality sum y_i <= K
    rows.extend([r_idx] * n_cand)
    cols.extend(range(y_start, y_start + n_cand))
    vals.extend([1.0] * n_cand)
    lbs.append(-np.inf)
    ubs.append(float(k))
    r_idx += 1

    # 3. Gold coverage u_g <= sum_{i covers g} y_i
    for g in range(n_labels):
        cands = np.flatnonzero(cover_bool[:, g])
        rows.extend([r_idx] * (len(cands) + 1))
        cols.extend([y_start + int(i) for i in cands] + [u_start + g])
        vals.extend([1.0] * len(cands) + [-1.0])
        lbs.append(0.0)
        ubs.append(np.inf)
        r_idx += 1

    A_mat = sparse.csc_matrix((vals, (rows, cols)), shape=(r_idx, n_vars))
    res = milp(
        c=c_obj,
        integrality=integrality,
        bounds=Bounds(lb, ub),
        constraints=LinearConstraint(A_mat, lbs, ubs),
        options={"time_limit": time_limit, "mip_rel_gap": 0.0},
    )
    if res.x is None:
        cov0 = int(cover_bool[np.argsort(-base)[:k]].any(axis=0).sum())
        return {"coverage": cov0, "recall": cov0 / max(1, n_labels), "optimal": False, "w": np.zeros(d)}
    w_sol = res.x[:d]
    # Verify actual Top-K score on the MILP-selected slice
    s_sol = base_c + xd @ w_sol
    top_k = np.argsort(-s_sol, kind="stable")[:k]
    cov_sol = int(cover_bool[top_k].any(axis=0).sum())
    cov_inc = int(round(-res.fun)) if res.fun is not None else cov_sol
    cov_best = max(cov_sol, min(max_possible, cov_inc))
    return {
        "coverage": cov_best,
        "recall": cov_best / max(1, n_labels),
        "optimal": bool(res.success),
        "w": w_sol,
    }


def prod_driven_illumination_and_k_modes(
    s_eff: np.ndarray,
    values67: np.ndarray,
    expanded_mat: np.ndarray,
    e_cols: np.ndarray,
    state,
    utility: np.ndarray,
    beams: np.ndarray,
    order_ref: np.ndarray,
    ray_selected: np.ndarray,
    *,
    expansion_providers: tuple[int, ...] | list[int] = (),
    provider_columns: tuple[int, ...] | list[int] = (),
    seed: int = 223201,
) -> dict[str, np.ndarray]:
    """Compute Section 5 production-driven illumination + K-expansion deltas (strictly label-free).

    All modes add a bounded normalized perturbation to ``s_prod`` (leaving ``r_perp`` intact).
    """
    n = len(s_eff)
    proj = project_production_onto_space(s_eff, values67)
    # 1. Production score prior over bidirectional illumination beams
    r_prod = map_relevance(s_eff, "exp_temp", temp=1.0)
    beam_scores = np.asarray(state.scores, dtype=np.float64)
    hits_mat = np.asarray(state.hits, dtype=np.float64)
    if beam_scores.shape[1] > 0:
        quals = []
        for h in range(beam_scores.shape[1]):
            m = hits_mat[:, h] > 0
            quals.append(float(r_prod[m].mean()) if np.any(m) else 0.0)
        q_arr = np.asarray(quals, dtype=np.float64)
        w_b = np.exp(np.clip(2.0 * (q_arr - q_arr.mean()) / max(1e-6, q_arr.std()), -4.0, 4.0))
        w_b /= max(1e-12, float(w_b.sum()))
        sc_z = (beam_scores - beam_scores.mean(axis=0, keepdims=True)) / np.maximum(1e-6, beam_scores.std(axis=0, keepdims=True))
        delta_prod_prior = sc_z @ w_b
    else:
        delta_prod_prior = np.zeros(n)

    # 2. Expressible production direction w_proj as A + single residual illumination step
    s_proj_c = proj["s_proj"] - float(np.mean(proj["s_proj"]))
    nrm_proj = max(1e-9, float(np.linalg.norm(s_proj_c)))
    v_z0 = (values67 - values67.mean(axis=0, keepdims=True)) / np.maximum(1e-6, values67.std(axis=0, keepdims=True))
    a_proj_dir = v_z0.T @ (s_proj_c / nrm_proj)
    s_a_proj = v_z0 @ (a_proj_dir / max(1e-9, float(np.linalg.norm(a_proj_dir))))
    n_k = e_cols.shape[1]
    if n_k > 0:
        u_c = utility - float(np.mean(utility))
        q_e, _, _ = orthonormal_basis_with_rank(e_cols)
        delta_e_orth = q_e @ (q_e.T @ u_c) if q_e.shape[1] else np.zeros(n)
    else:
        delta_e_orth = np.zeros(n)
    delta_prod_proj_a = 0.5 * delta_prod_prior + 0.5 * (s_a_proj + 0.5 * delta_e_orth)

    # 3. Production Top-20 pool as forward observation contrast
    k_top = min(20, n)
    top_mask = np.zeros(n, dtype=np.float64)
    top_mask[order_ref[:k_top]] = 1.0
    v_c = values67 - values67.mean(axis=0, keepdims=True)
    sd_v = np.maximum(1e-6, v_c.std(axis=0, keepdims=True))
    v_z = v_c / sd_v
    a_fwd = v_z.T @ (top_mask / max(1.0, float(top_mask.sum())) - 1.0 / max(1, n))
    a_fwd_nrm = max(1e-9, float(np.linalg.norm(a_fwd)))
    delta_fwd_pool = v_z @ (a_fwd / a_fwd_nrm)

    # 4. Production competition boundary (rank 10..35) + missed utility as reverse observation
    ranks = np.empty(n, dtype=np.int64)
    ranks[order_ref] = np.arange(n, dtype=np.int64)
    boundary = (ranks >= 10) & (ranks < min(35, n))
    outside_top = ranks >= k_top
    if np.any(outside_top):
        u_pos = np.maximum(0.0, utility - float(np.median(utility)))
        rev_w = np.where(boundary, 1.0, 0.0) + np.where(outside_top, u_pos, 0.0)
    else:
        rev_w = np.ones(n, dtype=np.float64)
    rev_w = rev_w / max(1e-12, float(rev_w.sum()))
    a_rev = v_z.T @ (rev_w - (top_mask / max(1.0, float(top_mask.sum()))))
    a_rev_nrm = max(1e-9, float(np.linalg.norm(a_rev)))
    delta_boundary_rev = v_z @ (a_rev / a_rev_nrm)

    # 5. Production prior + bidirectional illumination B
    bidir_joint = np.asarray(ray_selected, dtype=np.float64).ravel()
    if len(bidir_joint) != values67.shape[1]:
        bidir_joint = np.zeros(values67.shape[1], dtype=np.float64)
    delta_bidir_raw = v_z @ (bidir_joint / max(1e-9, float(np.linalg.norm(bidir_joint))))
    delta_prod_prior_bidir = 0.5 * delta_prod_prior + 0.5 * delta_bidir_raw

    # Controls for expansion comparison (matching e_cols budget)
    selected_provider_idx = np.asarray(expansion_providers, dtype=np.int64)
    provider_widths = np.asarray(provider_columns, dtype=np.int64)
    selected_provider_idx = np.asarray(expansion_providers, dtype=np.int64)
    provider_widths = np.asarray(provider_columns, dtype=np.int64)
    if selected_provider_idx.ndim != 1 or provider_widths.ndim != 1:
        raise ValueError("expansion provider indices and column widths must be one-dimensional")
    if np.any(provider_widths < 0) or int(np.sum(provider_widths)) != expanded_mat.shape[1] - values67.shape[1]:
        raise ValueError("provider widths must describe each generated expansion column exactly")
    if len(selected_provider_idx) and (np.any(selected_provider_idx < 0) or np.any(selected_provider_idx >= len(provider_widths))):
        raise ValueError("selected expansion provider index is out of range")
    adaptive_columns = min(int(e_cols.shape[1]), int(np.sum(provider_widths[selected_provider_idx])))
    n_base = values67.shape[1]
    extra_pool = expanded_mat[:, n_base:] if expanded_mat.shape[1] > n_base else np.zeros((n, 0))
    if int(np.sum(provider_widths)) != extra_pool.shape[1]:
        raise ValueError("provider widths must account for all generated expansion columns")
    eligible_provider_idx = np.setdiff1d(np.arange(len(provider_widths)), selected_provider_idx)
    u_c = utility - float(np.mean(utility))

    def _proj_delta(cols: np.ndarray) -> np.ndarray:
        if cols.shape[1] == 0:
            return np.zeros(n)
        qc, rk, _ = orthonormal_basis_with_rank(cols)
        return qc @ (qc.T @ u_c) if rk else np.zeros(n)

    delta_ctrl_fixed67 = _proj_delta(values67[:, :67])
    delta_ctrl_fixed_exp = _proj_delta(extra_pool[:, : min(n_k, extra_pool.shape[1])])
    delta_ctrl_adapt_k = _proj_delta(e_cols)
    col_starts = np.r_[0, np.cumsum(provider_widths)]
    rng = np.random.default_rng(seed)
    candidate_cols = np.concatenate(
        [
            np.arange(col_starts[j], col_starts[j + 1])
            for j in eligible_provider_idx
            if provider_widths[j] > 0
        ]
    ) if len(eligible_provider_idx) else np.zeros(0, dtype=np.int64)
    random_cols = (
        np.sort(rng.choice(candidate_cols, size=adaptive_columns, replace=False))
        if adaptive_columns and len(candidate_cols) >= adaptive_columns
        else np.zeros(0, dtype=np.int64)
    )
    if len(random_cols):
        delta_ctrl_random_k = _proj_delta(extra_pool[:, random_cols])
    else:
        delta_ctrl_random_k = np.zeros(n)
    random_provider_indices = np.unique(np.searchsorted(col_starts[1:], random_cols, side="right")) if len(random_cols) else np.zeros(0, dtype=np.int64)
    k_match = min(6, n_k)
    delta_ctrl_matched_budget = _proj_delta(e_cols[:, :k_match])

    return {
        "illum/prod_prior": delta_prod_prior,
        "illum/prod_proj_A": delta_prod_proj_a,
        "illum/prod_fwd_pool": delta_fwd_pool,
        "illum/prod_boundary_rev": delta_boundary_rev,
        "illum/prod_prior_bidir": delta_prod_prior_bidir,
        "expand/fixed67": delta_ctrl_fixed67,
        "expand/fixed_expanded": delta_ctrl_fixed_exp,
        "expand/adaptive_K": delta_ctrl_adapt_k,
        "expand/random_K": delta_ctrl_random_k,
        "expand/random_K_provider_indices": random_provider_indices,
        "expand/random_K_column_indices": random_cols,
        "expand/random_K_adaptive_columns": adaptive_columns,
        "expand/compute_matched": delta_ctrl_matched_budget,
    }
