"""PR #223 enhancement operators (#221/#222 reuse), cross-ranker evaluation, set/budget isolation, & interactions."""
from __future__ import annotations

from time import perf_counter

import numpy as np

from bidirectional_ray import analytic_omega_brightness, compute_reverse_residuals
from common import rank_descending
from expected_recall import build_evidence_needs, select_expected_recall, select_expected_recall_budgeted
from goal_oed import build_pooled_target_factors, build_target_factors, select_oed, select_oed_budgeted
from inherited_qkv import projected_correction
from joint_reachability import compute_rank_operators
from local_qkv_readout import beam_responses, property_residual
from prod_anchors import (
    normalize_delta_to_scale,
    orthonormal_basis_with_rank,
    project_production_onto_space,
    replay_production_ksensitive,
)
from qkv_factor_replay import character_selection
from query_region_replay import combine_groups, read_region
from residual_budget_selection import potential_value
from scorecards import PROFILES
from set_volume_dpp import build_six_spaces, map_relevance, select_reg_logdet_sm, transform_space


def _safe_z(x: np.ndarray) -> np.ndarray:
    arr = np.asarray(x, dtype=np.float64)
    if len(arr) == 0 or np.ptp(arr) <= 1e-12:
        return np.zeros_like(arr)
    return (arr - float(np.mean(arr))) / max(1e-6, float(np.std(arr)))


def build_feature_contexts(
    item: dict,
    content,
    parts,
    paired_res: tuple,
    qr_bundle: tuple,
    anchor_info: dict,
) -> dict:
    """Assemble shared label-free feature tensors reused across operators and base rankers."""
    idf, utility, state, beams, ray, roots, matrix, e_cols, executor, _ = paired_res
    regions, views, qr_scores, cov, qw = qr_bundle
    props, terms, _ = parts
    row, inv = item["row"], item["inv"]

    n = len(inv)
    features = anchor_info["decomp"]["features"]
    values67 = item["values"]
    s_eff = anchor_info["s_eff"]

    # #221 operators
    # 1. low_rank_mix: average shift across first 9 scorecard profiles on 5D features minus default
    prof_sub = np.asarray(PROFILES[: min(9, len(PROFILES))], dtype=np.float64)
    f_sub = features[:, 1:5] if features.shape[1] >= 5 else np.zeros((n, 4))
    mix_scores = features[:, 0:1] + (f_sub @ prof_sub.T)
    delta_low_rank_mix = _safe_z(np.mean(mix_scores, axis=1) - features @ anchor_info["decomp"]["curves"][0])

    # 2. ortho_basis_search: PC-stabilized expressible production projection minus slot-0 score
    q58, rk58, _ = orthonormal_basis_with_rank(values67[:, :58])
    s_c = s_eff - float(np.mean(s_eff))
    delta_ortho = q58[:, : min(12, rk58)] @ (q58[:, : min(12, rk58)].T @ s_c) if rk58 else np.zeros(n)
    delta_ortho = _safe_z(delta_ortho - _safe_z(s_eff))

    # 3. rank_norm: RRF & family rank operators from #221 joint_reachability
    aux, _ = compute_rank_operators(values67[:, :39], values67[:, 39:58])
    delta_rank_norm = _safe_z(aux[:, 0] + 0.5 * aux[:, 1])  # rrfAll + 0.5*rankMaxAll

    # 4. offset_resp: 9 QKV offset channels in values67[:, 58:67]
    off_mat = values67[:, 58:67] if values67.shape[1] >= 67 else np.zeros((n, 0))
    if off_mat.shape[1] > 0:
        off_z = (_safe_z_cols := (off_mat - off_mat.mean(axis=0, keepdims=True)) / np.maximum(1e-6, off_mat.std(axis=0, keepdims=True)))
        delta_offset_resp = _safe_z(np.mean(np.maximum(0.0, off_z), axis=1))
    else:
        delta_offset_resp = np.zeros(n)

    # #222 continuous scalar/vector enhancement signals
    # 5. forward_B: bidirectional forward beam delta
    sc_mat = np.asarray(state.scores, dtype=np.float64)
    delta_fwd_b = _safe_z(sc_mat[:, int(beams[0])] - sc_mat[:, 0]) if sc_mat.shape[1] >= 2 else np.zeros(n)

    # 6. reverse_B: reverse light-cone brightness wrt top-20 anchor pool
    rel_shared = executor.shared()
    q16 = np.asarray(rel_shared["q_std_4x4"], dtype=np.float64).ravel()
    m16 = np.asarray(rel_shared["m_std_4x4"], dtype=np.float64).reshape(n, -1)
    qk16_mat = (np.asarray(rel_shared["q_mask"]).ravel()[None, :] * np.asarray(rel_shared["m_mask"]).reshape(n, -1)).astype(bool)
    qk16_vec = np.any(qk16_mat, axis=0)
    rev_res = compute_reverse_residuals(values67, np.ptp(values67, axis=0) > 1e-9, s_eff, m16, q16, qk16_vec)
    b_dim = min(8, values67.shape[1])
    # orthonormal_basis_with_rank(values67.T) or Vt of centered values67 gives (r, 67) row basis
    v67_c = values67 - values67.mean(axis=0, keepdims=True)
    _, s67, vt67 = np.linalg.svd(v67_c, full_matrices=False)
    r_keep = int(np.sum(s67 > (float(s67[0]) * 1e-9 if len(s67) else 0.0)))
    sub_basis_rows = vt67[: min(b_dim, r_keep)]
    if len(sub_basis_rows) > 0:
        w0_full = v67_c.T @ _safe_z(s_eff)
        bright_out = analytic_omega_brightness(values67, w0_full, sub_basis_rows, k_top=20, sigma_w=0.6)
        delta_rev_b = _safe_z(0.5 * _safe_z(rev_res.pure_reverse_score) + 0.5 * _safe_z(bright_out["brightness"]))
    else:
        delta_rev_b = _safe_z(rev_res.pure_reverse_score)

    # 7. bidir_B: balanced forward + reverse B
    delta_bidir_b = _safe_z(0.5 * delta_fwd_b + 0.5 * delta_rev_b)

    # 8. K_expand: adaptive K columns projection of utility + residual beam responses
    q_e, rk_e, _ = orthonormal_basis_with_rank(e_cols)
    u_c = utility - float(np.mean(utility))
    delta_k_expand = _safe_z(q_e @ (q_e.T @ u_c)) if rk_e > 0 else np.zeros(n)

    # 9. query_residual: unmet property & term residual over anchor soft pool
    pool_soft = np.maximum(s_eff - float(np.min(s_eff)), 0.0) + max(1e-9, float(np.ptp(s_eff))) / max(1, n)
    target_prop, _ = property_residual(q16, m16, qk16_mat, pool_soft, None)
    target_term, _ = property_residual(np.ones(len(qw)), cov, np.ones(cov.shape, dtype=bool), pool_soft, qw if len(qw) else None)
    delta_query_res = _safe_z(0.5 * _safe_z(target_prop) + 0.5 * _safe_z(target_term))

    # 10. local_id: local boundary/tail correction in e_cols
    hits_top = state.hits[:, state.selected : state.selected + 1]
    corr_e = projected_correction(s_eff[:, None], hits_top, e_cols)[:, 0] if e_cols.shape[1] > 0 else np.zeros(n)
    delta_local_id = _safe_z(corr_e)

    # 11. query_region: backprojected region coverage over terms + time
    measures_exp, _, _ = read_region(regions, views["expanded"])
    delta_qr = _safe_z(combine_groups(measures_exp, "coverage", ("terms", "time"), n))

    # 12. multidir: softmax multi-beam aggregation over state.scores
    beam_mat = sc_mat[:, beams] if sc_mat.shape[1] > 0 else np.zeros((n, 1))
    b_z = (beam_mat - beam_mat.mean(axis=0, keepdims=True)) / np.maximum(1e-6, beam_mat.std(axis=0, keepdims=True))
    delta_multidir = _safe_z(np.mean(b_z, axis=1))

    # 13. algebraic_basis & s_prod_residual for interaction tests
    s_alg20 = project_production_onto_space(s_eff, q58[:, : min(20, rk58)])
    delta_alg_basis = _safe_z(s_alg20["s_proj"] - _safe_z(s_eff))
    proj_67 = project_production_onto_space(s_eff, values67)
    delta_sprod_residual = _safe_z(proj_67["r_perp"])

    # Build shared expansion space & demand for set/OED/ER operators
    spaces = build_six_spaces(item, matrix, e_cols, ray, state, views["expanded"])
    z_expanded = transform_space(spaces["S_expanded"], "unit_norm")

    # 14. MaxSim extension (turn-neighborhood late-interaction max token coverage)
    if len(qw) > 0:
        turn_adj = content.relations["turn"][inv][:, inv]
        neigh_cov = turn_adj @ cov
        if hasattr(neigh_cov, "toarray"):
            neigh_cov = neigh_cov.toarray()
        max_cov = np.maximum(cov, 0.35 * np.clip(neigh_cov, 0.0, 1.0))
        delta_maxsim = _safe_z(max_cov @ qw)
    else:
        delta_maxsim = np.zeros(n)

    # 15. Query-Performance-Prediction (QPP) adaptive diversity strength gamma(Q)
    s_sorted = np.sort(s_eff)[::-1]
    z_top1 = (float(s_sorted[0]) - float(np.median(s_sorted))) / max(1e-6, float(np.std(s_eff)))
    # Lower top-1 dominance z-score (ambiguous/multimodal flat cluster) -> larger gamma in [0.05, 0.80]
    gamma_qpp = float(np.clip(0.80 * np.exp(-0.65 * max(0.0, z_top1 - 1.0)), 0.05, 0.80))

    return {
        "deltas": {
            "low_rank_mix": delta_low_rank_mix,
            "ortho_basis_search": delta_ortho,
            "rank_norm": delta_rank_norm,
            "offset_resp": delta_offset_resp,
            "forward_B": delta_fwd_b,
            "reverse_B": delta_rev_b,
            "bidir_B": delta_bidir_b,
            "K_expand": delta_k_expand,
            "query_residual": delta_query_res,
            "local_id": delta_local_id,
            "query_region": delta_qr,
            "multidir": delta_multidir,
            "algebraic_basis": delta_alg_basis,
            "s_prod_residual": delta_sprod_residual,
            "ext_MaxSim": delta_maxsim,
        },
        "z_expanded": z_expanded,
        "gamma_qpp": gamma_qpp,
        "cov": cov,
        "qw": qw,
        "regions": regions,
        "qr_expanded": views["expanded"],
        "state": state,
        "utility": utility,
        "beams": beams,
    }


def apply_scalar_delta_order(
    base_name: str,
    s_base: np.ndarray,
    delta_raw: np.ndarray,
    tie_order: np.ndarray,
    anchor_info: dict,
    order_ref: np.ndarray,
    *,
    alpha: float = 0.15,
) -> np.ndarray:
    """Apply bounded perturbation centered on ``s_base`` preserving exact zero-enhancement identity."""
    d_scaled = normalize_delta_to_scale(delta_raw, s_base, alpha=alpha)
    if base_name == "production":
        return replay_production_ksensitive(
            anchor_info["decomp"]["features"],
            anchor_info["decomp"]["curves"],
            order_ref,
            delta=d_scaled,
            tie_order=tie_order,
        )
    return rank_descending(s_base + d_scaled, tie_order=tie_order)


def select_set_budgeted_policy(
    r_anchor: np.ndarray,
    sizes: np.ndarray,
    budget: int,
    *,
    mode: str = "rubber_band",
    lam: float = 0.5,
    backfill: bool = False,
    limit: int = 100,
) -> np.ndarray:
    """Pure scalar anchor budget controller isolating hard_greedy, per_char, and rb stop/backfill."""
    n = len(r_anchor)
    r_pos = np.maximum(0.0, np.asarray(r_anchor, dtype=np.float64))
    sz = np.maximum(1.0, np.asarray(sizes, dtype=np.float64))
    scale = max(1e-9, float(np.max(r_pos))) if n else 1.0
    used = np.zeros(n, dtype=bool)
    chosen: list[int] = []
    consumed = 0.0

    for _ in range(min(limit, n)):
        fit = (~used) & (consumed + sizes <= budget)
        if not np.any(fit):
            break
        df = r_pos / scale
        if mode == "hard_greedy":
            val = df.copy()
        elif mode == "per_char":
            val = (df / sz) * 256.0
        elif mode == "rubber_band":
            u_now = consumed / max(1.0, float(budget))
            u_next = (consumed + sz) / max(1.0, float(budget))
            delta_e = potential_value("quadratic", u_next) - potential_value("quadratic", u_now)
            val = df - lam * delta_e
        else:
            raise ValueError(f"Unknown scalar budget mode: {mode}")
        val[~fit] = -np.inf
        pick = int(np.argmax(val))
        if mode == "rubber_band" and val[pick] <= 0.0 and len(chosen) > 0:
            if not backfill:
                break
            rem_fit = np.flatnonzero(fit)
            rem_ord = rem_fit[np.argsort(-(r_pos[rem_fit] / sz[rem_fit]), kind="stable")]
            for idx in rem_ord:
                    if len(chosen) >= limit:
                        break
                    if consumed + sizes[idx] <= budget:
                        chosen.append(int(idx))
                        used[idx] = True
                        consumed += float(sizes[idx])
            break
        used[pick] = True
        chosen.append(pick)
        consumed += float(sizes[pick])
    return np.asarray(chosen, dtype=np.int64)


def run_set_and_oed_arms(
    s_anchor: np.ndarray,
    anchor_order: np.ndarray,
    ctx: dict,
    tie_order: np.ndarray,
    *,
    k_limit: int = 100,
    gamma: float = 0.25,
    which: tuple[str, ...] | None = None,
) -> dict:
    """Run DPP, A/C/Goal-OED, QPP adaptive-gamma OED, and ER on shared Fisher H_S using s_anchor."""
    z_mat = ctx["z_expanded"]
    r_vec = map_relevance(s_anchor, "exp_temp", temp=1.0)
    n = len(s_anchor)
    demand_dummy = np.zeros((n, 0), dtype=np.float64)
    want = set(which) if which is not None else {"DPP", "A_OED", "C_OED", "Goal_OED", "Goal_OED_pooledWQ", "ext_QPP_adaptive_gamma", "ext_ER_rays"}

    tf_multi = build_target_factors(z_mat, ctx["state"], ctx["utility"], ctx["beams"], demand_dummy, r_vec, kind="ray_softmax")
    tf_pooled = build_pooled_target_factors(
        z_mat, ctx["state"], np.asarray(ctx["utility"], dtype=np.float64), r_vec
    ) if "Goal_OED_pooledWQ" in want else tf_multi

    orders = {}
    timings = {}

    if "DPP" in want:
        dpp_res = select_reg_logdet_sm(z_mat, r_vec, min(k_limit, n), gamma=gamma, fallback_order=anchor_order)
        orders["DPP"] = dpp_res["order"]
        timings["DPP"] = float(dpp_res["ms"])

    for crit in ("A", "C", "Goal"):
        name = f"{crit}_OED" if crit != "Goal" else "Goal_OED"
        if name not in want:
            continue
        oed_res = select_oed(z_mat, r_vec, min(k_limit, n), criterion=crit, u_q=tf_multi["u_q"], c_vec=tf_multi["c_dom"], gamma=gamma, fallback_order=anchor_order)
        orders[name] = oed_res["order"]
        timings[name] = float(oed_res["ms"])

    if "Goal_OED_pooledWQ" in want:
        tf_pooled = build_pooled_target_factors(
            z_mat,
            np.asarray(ctx["state"].scores, dtype=np.float64).T,
            np.asarray(ctx["utility"], dtype=np.float64)[: ctx["state"].scores.shape[1]],
        )
        oed_pool = select_oed(z_mat, r_vec, min(k_limit, n), criterion="Goal", u_q=tf_pooled["u_q"], gamma=gamma, fallback_order=anchor_order)
        orders["Goal_OED_pooledWQ"] = oed_pool["order"]

    if "ext_QPP_adaptive_gamma" in want:
        oed_qpp = select_oed(z_mat, r_vec, min(k_limit, n), criterion="Goal", u_q=tf_multi["u_q"], gamma=ctx["gamma_qpp"], fallback_order=anchor_order)
        orders["ext_QPP_adaptive_gamma"] = oed_qpp["order"]
        timings["ext_QPP_adaptive_gamma"] = float(oed_qpp["ms"])

    if "ext_ER_rays" in want:
        a_rays, p_rays = build_evidence_needs(
            ctx["cov"], ctx["qw"], ctx["state"], ctx["utility"], ctx["regions"], ctx["qr_expanded"], r_vec, kind="rays"
        )
        er_res = select_expected_recall(a_rays, p_rays, min(k_limit, n), alpha=0.5, fallback_order=anchor_order)
        orders["ext_ER_rays"] = er_res["order"]
        timings["ext_ER_rays"] = float(er_res["ms"])

    return {
        "orders": orders,
        "timings": timings,
        "wqEffRankMulti": float(tf_multi["wqEffRank"]),
        "wqEffRankPooled": float(tf_pooled["wqEffRank"]),
        "u_q": tf_multi["u_q"],
        "r_vec": r_vec,
        "gammaQpp": ctx["gamma_qpp"],
    }


def run_fair_budget_isolation(
    order_ref: np.ndarray,
    s_eff: np.ndarray,
    sizes: np.ndarray,
    ctx: dict,
    u_q: np.ndarray,
    budgets: tuple[int, ...] = (4096, 16000),
    *,
    gamma: float = 0.25,
) -> dict[str, np.ndarray]:
    """Run fair 8-way character-budget isolation (isolating length, potential, backfill, DPP, OED, ER)."""
    z_mat = ctx["z_expanded"]
    r_vec = map_relevance(s_eff, "exp_temp", temp=1.0)
    a_hyb, p_hyb = build_evidence_needs(
        ctx["cov"], ctx["qw"], ctx["state"], ctx["utility"], ctx["regions"], ctx["qr_expanded"], r_vec, kind="hybrid"
    )
    out: dict[str, np.ndarray] = {}

    for b in budgets:
        b_tag = f"char{b}"
        out[f"Prod_static_pack/{b_tag}"] = character_selection(order_ref, sizes, b)
        out[f"Prod_per_char/{b_tag}"] = select_set_budgeted_policy(r_vec, sizes, b, mode="per_char")
        out[f"Prod_hard_greedy/{b_tag}"] = select_set_budgeted_policy(r_vec, sizes, b, mode="hard_greedy")
        out[f"Prod_rb_stop/{b_tag}"] = select_set_budgeted_policy(r_vec, sizes, b, mode="rubber_band", backfill=False)
        out[f"Prod_rb_backfill/{b_tag}"] = select_set_budgeted_policy(r_vec, sizes, b, mode="rubber_band", backfill=True)

        # Pure DPP (no RB stop) per-char & DPP RB stop/backfill via OED criterion="D" (logdet = D-optimal!)
        # Note: in Fisher H_S, D-optimal is mathematically identical to regularized log-det DPP!
        out[f"Prod_DPP_per_char/{b_tag}"] = select_oed_budgeted(
            z_mat, r_vec, sizes, b, criterion="D", u_q=u_q, gamma=gamma, mode="per_char", backfill=False
        )["chosen"]
        out[f"Prod_GoalOED_per_char/{b_tag}"] = select_oed_budgeted(
            z_mat, r_vec, sizes, b, criterion="Goal", u_q=u_q, gamma=gamma, mode="per_char", backfill=False
        )["chosen"]
        out[f"Prod_DPP_rb_stop/{b_tag}"] = select_oed_budgeted(
            z_mat, r_vec, sizes, b, criterion="D", u_q=u_q, gamma=gamma, mode="rubber_band", backfill=False
        )["chosen"]
        out[f"Prod_DPP_rb_backfill/{b_tag}"] = select_oed_budgeted(
            z_mat, r_vec, sizes, b, criterion="D", u_q=u_q, gamma=gamma, mode="rubber_band", backfill=True
        )["chosen"]
        out[f"Prod_GoalOED_rb_stop/{b_tag}"] = select_oed_budgeted(
            z_mat, r_vec, sizes, b, criterion="Goal", u_q=u_q, gamma=gamma, mode="rubber_band", backfill=False
        )["chosen"]
        out[f"Prod_GoalOED_rb_backfill/{b_tag}"] = select_oed_budgeted(
            z_mat, r_vec, sizes, b, criterion="Goal", u_q=u_q, gamma=gamma, mode="rubber_band", backfill=True
        )["chosen"]
        out[f"ext_ER_rb_stop/{b_tag}"] = select_expected_recall_budgeted(
            a_hyb, p_hyb, r_vec, sizes, b, alpha=0.5, mode="rubber_band", backfill=False
        )["chosen"]
        out[f"ext_ER_rb_backfill/{b_tag}"] = select_expected_recall_budgeted(
            a_hyb, p_hyb, r_vec, sizes, b, alpha=0.5, mode="rubber_band", backfill=True
        )["chosen"]
    return out
