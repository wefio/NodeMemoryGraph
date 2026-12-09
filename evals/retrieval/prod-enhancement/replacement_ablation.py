"""PR #223 Round 3: Internal Production Operator Removal, Continuous Replacement, Addition & Simplification."""
from __future__ import annotations

from time import perf_counter

import numpy as np

from adaptive_qkv import readout
from bidirectional_ray import build_space_common_base
from enhancement_operators import _safe_z
from lightweight_combo import (
    combine_signals,
    extract_lightweight_signals,
    select_length_aware_budget,
)
from prod_anchors import orthonormal_basis_with_rank, replay_production_ksensitive

TAUS = (0.25, 0.50, 0.75, 1.00)


def verify_and_extract_groups(features: np.ndarray, components: np.ndarray) -> dict:
    """Reconstruct exact 5 production feature groups from 14 internal components (< 1e-12)."""
    feats = np.asarray(features, dtype=np.float64)
    comps = np.asarray(components, dtype=np.float64)
    rebuilt = np.column_stack((
        comps[:, 0] + comps[:, 1],
        comps[:, 2:7].sum(axis=1),
        comps[:, 7],
        comps[:, 8:11].sum(axis=1),
        comps[:, 11:14].sum(axis=1),
    ))
    err = float(np.max(np.abs(feats - rebuilt))) if len(feats) else 0.0
    assert err <= 1e-10, f"Internal feature-component mismatch: {err}"
    return {"rebuilt": rebuilt, "maxErr": err}


def align_to_target(g: np.ndarray, target_f: np.ndarray) -> np.ndarray:
    """Match mean and standard deviation of replacement vector ``g`` to ``target_f``."""
    g_arr = np.asarray(g, dtype=np.float64)
    f_arr = np.asarray(target_f, dtype=np.float64)
    if len(f_arr) == 0:
        return g_arr.copy()
    mu_f = float(np.mean(f_arr))
    sd_f = float(np.std(f_arr))
    sd_g = float(np.std(g_arr))
    if sd_f <= 1e-12 or sd_g <= 1e-12:
        return np.full_like(f_arr, mu_f)
    mu_g = float(np.mean(g_arr))
    return mu_f + (sd_f / sd_g) * (g_arr - mu_g)


def replay_internal_production(
    features_mod: np.ndarray,
    curves_mod: np.ndarray,
    order_ref: np.ndarray,
    tie_order: np.ndarray,
    *,
    is_identity: bool = False,
) -> np.ndarray:
    """Replay internal modified feature/curve matrices with exact static-curve fast path."""
    if is_identity:
        return order_ref.copy()
    feats = np.asarray(features_mod, dtype=np.float64)
    crv = np.asarray(curves_mod, dtype=np.float64)
    n = len(feats)
    if n == 0:
        return np.zeros(0, dtype=np.int64)
    # Exact fast path when curve is constant across all 26 positions (single matvec + single sort!)
    if float(np.max(np.ptp(crv, axis=0))) <= 1e-14:
        sc = feats @ crv[0]
        return np.lexsort((tie_order, -sc))
    head = min(25, n)
    used = np.zeros(n, dtype=bool)
    out = np.empty(n, dtype=np.int64)
    for k in range(head):
        sc = feats @ crv[k]
        cand = np.flatnonzero(~used)
        pick = int(cand[np.lexsort((tie_order[cand], -sc[cand]))[0]])
        used[pick] = True
        out[k] = pick
    if n > head:
        rem = np.flatnonzero(~used)
        tail_sc = feats[rem] @ crv[25]
        out[head:] = rem[np.lexsort((tie_order[rem], -tail_sc))]
    return out


def _effective_prod_score(features_mod: np.ndarray, curves_mod: np.ndarray, order_out: np.ndarray) -> np.ndarray:
    """Construct realized scalar score strictly compatible with ``order_out`` for downstream budgets."""
    n = len(features_mod)
    if n == 0:
        return np.zeros(0, dtype=np.float64)
    raw = np.empty(n, dtype=np.float64)
    for pos, cand in enumerate(order_out):
        raw[cand] = float(features_mod[cand] @ curves_mod[min(pos, 25)])
    vals = raw[order_out].copy()
    span = max(1e-6, float(np.ptp(vals)))
    eps = 1e-7 * span
    for pos in range(n - 2, -1, -1):
        if vals[pos] <= vals[pos + 1]:
            vals[pos] = vals[pos + 1] + eps
    out = np.empty(n, dtype=np.float64)
    out[order_out] = vals
    return out


def _blend_col(f_col: np.ndarray, g_sig: np.ndarray, tau: float) -> np.ndarray:
    g_aligned = align_to_target(g_sig, f_col)
    return (1.0 - tau) * f_col + tau * g_aligned


def run_all_replacement_experiments(
    item: dict,
    content,
    store_props,
    anchor_info: dict,
    sizes: np.ndarray,
    tie_order: np.ndarray,
    *,
    alpha_add: float = 0.15,
) -> dict:
    """Execute Remove -> Continuous Replace(tau) -> Add -> Combine -> Simplify inside k-sensitive arithmetic."""
    row = item["row"]
    features = np.asarray(row["features"], dtype=np.float64)
    comps = np.asarray(row["components"], dtype=np.float64)
    coarse = np.asarray(row["coarse"], dtype=np.float64)
    curves = anchor_info["decomp"]["curves"]
    order_ref = np.asarray(row["order"], dtype=np.int64)
    s_eff = anchor_info["s_eff"]
    values67 = item["values"]
    n = len(features)

    grp = verify_and_extract_groups(features, comps)
    max_err = grp["maxErr"]

    ext = extract_lightweight_signals(item, content, store_props, anchor_info, track_stats=False)
    sigs = ext["signals"]  # Offset, Bidir, LowRank, RankNorm

    # Additional internal math operators for R4 (TIDF on coarse), R5 (PoolA simplePool), R7 (OrthoS20)
    u_raw, _, _ = readout(values67)
    pool_a = np.maximum(0.0, u_raw - np.percentile(u_raw, 90, axis=0)).mean(axis=1)
    coarse_tidf = build_space_common_base(coarse)["s_a"] if coarse.shape[1] else np.zeros(n)

    orders: dict[str, np.ndarray] = {"P": replay_internal_production(features, curves, order_ref, tie_order, is_identity=True)}
    timings_ms: dict[str, float] = {}

    t0 = perf_counter()
    orders["P_exec"] = replay_internal_production(features, curves, order_ref, tie_order, is_identity=False)
    timings_ms["P_25slot"] = (perf_counter() - t0) * 1000.0

    # --- R1: Offset vs Context (F3=turn+chrono+concept, F4=session+temporal+lineage) ---
    f_r1_rem = features.copy()
    f_r1_rem[:, 3] = 0.0
    f_r1_rem[:, 4] = 0.0
    orders["R1_Offset_vs_Context/Remove"] = replay_internal_production(f_r1_rem, curves, order_ref, tie_order)
    for tau in TAUS:
        fm = features.copy()
        fm[:, 3] = _blend_col(features[:, 3], sigs["Offset"], tau)
        fm[:, 4] = _blend_col(features[:, 4], sigs["Offset"], tau)
        orders[f"R1_Offset_vs_Context/Rep_{tau:.2f}"] = replay_internal_production(fm, curves, order_ref, tie_order)
    d_off = combine_signals(sigs, ("Offset",), s_eff, alpha=alpha_add)
    orders["R1_Offset_vs_Context/Add"] = replay_production_ksensitive(features, curves, order_ref, delta=d_off, tie_order=tie_order)

    # --- R2: StaticCurve & LowRankSVD Curve vs 25-slot KCurves ---
    c_slot0 = np.repeat(curves[0:1], 26, axis=0)
    orders["R2_StaticCurve_vs_KCurves/Remove_to_slot0"] = replay_internal_production(features, c_slot0, order_ref, tie_order)
    c_mean = np.repeat(np.mean(curves[:20], axis=0, keepdims=True), 26, axis=0)
    for tau in TAUS:
        cm = (1.0 - tau) * curves + tau * c_mean
        t1 = perf_counter()
        ord_cm = replay_internal_production(features, cm, order_ref, tie_order)
        if tau == 1.0:
            timings_ms["R2_StaticCurve_1sort"] = (perf_counter() - t1) * 1000.0
        orders[f"R2_StaticCurve_vs_KCurves/Rep_{tau:.2f}"] = ord_cm
    d_lr = combine_signals(sigs, ("LowRank",), s_eff, alpha=alpha_add)
    orders["R2_StaticCurve_vs_KCurves/Add_LowRank"] = replay_production_ksensitive(features, curves, order_ref, delta=d_lr, tie_order=tie_order)
    # R2b: Rank-1 SVD approximation of 25 position curves (measures curve-matrix low-rank compressibility)
    uc, sc, vtc = np.linalg.svd(curves[:25], full_matrices=False)
    c_svd_r1 = np.vstack((np.outer(uc[:, 0] * sc[0], vtc[0]), curves[25:26]))
    orders["R2b_Rank1Curve_SVD/Rep_1.00"] = replay_internal_production(features, c_svd_r1, order_ref, tie_order)

    # --- R3: RankNorm vs Lexical Fine (F1: bm25f+bm25Qtf+intent+coverage+proximity) ---
    f_r3_rem = features.copy()
    f_r3_rem[:, 1] = 0.0
    orders["R3_RankNorm_vs_LexFine/Remove"] = replay_internal_production(f_r3_rem, curves, order_ref, tie_order)
    for tau in TAUS:
        fm = features.copy()
        fm[:, 1] = _blend_col(features[:, 1], sigs["RankNorm"], tau)
        orders[f"R3_RankNorm_vs_LexFine/Rep_{tau:.2f}"] = replay_internal_production(fm, curves, order_ref, tie_order)
    d_rn = combine_signals(sigs, ("RankNorm",), s_eff, alpha=alpha_add)
    orders["R3_RankNorm_vs_LexFine/Add"] = replay_production_ksensitive(features, curves, order_ref, delta=d_rn, tie_order=tie_order)

    # --- R4: TIDF vs Coarse Fixed (coarse.sum inside F0) ---
    f_r4_rem = features.copy()
    f_r4_rem[:, 0] = comps[:, 1]  # recencyIntercept only, drop coarse retrieval!
    orders["R4_TIDF_vs_CoarseFixed/Remove"] = replay_internal_production(f_r4_rem, curves, order_ref, tie_order)
    for tau in TAUS:
        fm = features.copy()
        fm[:, 0] = comps[:, 1] + _blend_col(comps[:, 0], coarse_tidf, tau)
        orders[f"R4_TIDF_vs_CoarseFixed/Rep_{tau:.2f}"] = replay_internal_production(fm, curves, order_ref, tie_order)
    d_tidf = combine_signals({"tidf": _safe_z(coarse_tidf)}, ("tidf",), s_eff, alpha=alpha_add)
    orders["R4_TIDF_vs_CoarseFixed/Add"] = replay_production_ksensitive(features, curves, order_ref, delta=d_tidf, tie_order=tie_order)

    # --- R5: PoolA (simplePool p90) vs ALL 12 empirical rerank components (F1..F4) ---
    f_r5_rem = features.copy()
    f_r5_rem[:, 1:] = 0.0
    orders["R5_PoolA_vs_AllRerank/Remove"] = replay_internal_production(f_r5_rem, curves, order_ref, tie_order)
    rerank_slot = np.sum(features[:, 1:] * curves[0, 1:][None, :], axis=1)
    for tau in TAUS:
        fm = f_r5_rem.copy()
        fm[:, 1:] = (1.0 - tau) * features[:, 1:]
        fm[:, 0] = features[:, 0] + tau * align_to_target(pool_a, rerank_slot)
        orders[f"R5_PoolA_vs_AllRerank/Rep_{tau:.2f}"] = replay_internal_production(fm, curves, order_ref, tie_order)
    d_poola = combine_signals({"poolA": _safe_z(pool_a)}, ("poolA",), s_eff, alpha=alpha_add)
    orders["R5_PoolA_vs_AllRerank/Add"] = replay_production_ksensitive(features, curves, order_ref, delta=d_poola, tie_order=tie_order)

    # --- R6: Bidir vs QueryRerank (F1 + F3 + F4, preserving F0 + F2 recencyAmp) ---
    f_r6_rem = features.copy()
    f_r6_rem[:, 1] = 0.0
    f_r6_rem[:, 3] = 0.0
    f_r6_rem[:, 4] = 0.0
    orders["R6_Bidir_vs_QueryRerank/Remove"] = replay_internal_production(f_r6_rem, curves, order_ref, tie_order)
    qrerank_slot = features[:, 1] * curves[0, 1] + features[:, 3] * curves[0, 3] + features[:, 4] * curves[0, 4]
    for tau in TAUS:
        fm = features.copy()
        fm[:, 1] = (1.0 - tau) * features[:, 1]
        fm[:, 3] = (1.0 - tau) * features[:, 3]
        fm[:, 4] = (1.0 - tau) * features[:, 4]
        fm[:, 0] = features[:, 0] + tau * align_to_target(sigs["Bidir"], qrerank_slot)
        orders[f"R6_Bidir_vs_QueryRerank/Rep_{tau:.2f}"] = replay_internal_production(fm, curves, order_ref, tie_order)
    d_bid = combine_signals(sigs, ("Bidir",), s_eff, alpha=alpha_add)
    orders["R6_Bidir_vs_QueryRerank/Add"] = replay_production_ksensitive(features, curves, order_ref, delta=d_bid, tie_order=tie_order)

    # --- R7: OrthoS20 (top-20 SVD of static58) vs Raw67 coordinate compression ---
    q58, rk58, _ = orthonormal_basis_with_rank(values67[:, :58])
    q20 = q58[:, : min(20, rk58)]
    # Project each feature column onto algebraic S20
    f_s20 = features.copy()
    for col_j in range(5):
        f_col = features[:, col_j]
        mu_c = float(np.mean(f_col))
        proj_c = mu_c + (q20 @ (q20.T @ (f_col - mu_c))) if q20.shape[1] else np.full_like(f_col, mu_c)
        f_s20[:, col_j] = proj_c
    orders["R7_OrthoS20_vs_Raw/Remove_Residual"] = replay_internal_production(f_s20, curves, order_ref, tie_order)
    for tau in (0.50, 1.00):
        fm = (1.0 - tau) * features + tau * f_s20
        orders[f"R7_OrthoS20_vs_Raw/Rep_{tau:.2f}"] = replay_internal_production(fm, curves, order_ref, tie_order)

    # --- Simplify Stage: Minimal Strong Architectures ---
    # Simp1: Drop 25-slot dynamic curves -> Static C_mean (1 sort!) + Offset + Bidir
    t_s1 = perf_counter()
    sc_base_s1 = features @ c_mean[0]
    d_ob_s1 = combine_signals(sigs, ("Offset", "Bidir"), sc_base_s1, alpha=alpha_add)
    orders["Simp1_StaticCurve_OB"] = np.lexsort((tie_order, -(sc_base_s1 + d_ob_s1)))
    timings_ms["Simp1_StaticCurve_OB"] = (perf_counter() - t_s1) * 1000.0

    # Simp2: Replace all 6 empirical context components (F3+F4) with Offset + add Bidir
    fm_s2 = features.copy()
    fm_s2[:, 3] = align_to_target(sigs["Offset"], features[:, 3])
    fm_s2[:, 4] = align_to_target(sigs["Offset"], features[:, 4])
    d_b_s2 = combine_signals(sigs, ("Bidir",), s_eff, alpha=alpha_add)
    orders["Simp2_RepContext_Offset_AddBidir"] = replay_production_ksensitive(fm_s2, curves, order_ref, delta=d_b_s2, tie_order=tie_order)

    # Simp3: Keep ONLY F0 (coarse + recInt) and replace ALL 12 empirical rerank components with 3 math ops {Offset, Bidir, RankNorm}
    fm_s3 = features.copy()
    fm_s3[:, 1:] = 0.0
    sc_f0 = fm_s3[:, 0]
    d_obr = combine_signals(sigs, ("Offset", "Bidir", "RankNorm"), sc_f0, alpha=0.50)
    orders["Simp3_DropAll12Rerank_UseOBR"] = np.lexsort((tie_order, -(sc_f0 + d_obr)))

    # Simp4: StaticCurve + OBLR (alpha=0.25) -> single-sort ranker + length-aware budget (len_p075 / len_p100)
    t_s4 = perf_counter()
    d_oblr_s4 = combine_signals(sigs, ("Offset", "Bidir", "LowRank", "RankNorm"), sc_base_s1, alpha=0.25)
    sc_s4 = sc_base_s1 + d_oblr_s4
    ord_s4 = np.lexsort((tie_order, -sc_s4))
    timings_ms["Simp4_StaticCurve_OBLR_a025"] = (perf_counter() - t_s4) * 1000.0
    orders["Simp4_StaticCurve_OBLR_a025"] = ord_s4

    # Budget comparison: Static P vs Simp1 vs Simp4 under len_p050/p075/p100
    budgets_out = {}
    for b in (4096, 16000):
        bt = f"char{b}"
        budgets_out[f"P_static/{bt}"] = select_length_aware_budget(s_eff, order_ref, sizes, b, mode="static_pack")
        budgets_out[f"Simp4_static/{bt}"] = select_length_aware_budget(sc_s4, ord_s4, sizes, b, mode="static_pack")
        budgets_out[f"Simp4_len_p050/{bt}"] = select_length_aware_budget(sc_s4, ord_s4, sizes, b, mode="len_power", beta=0.50)
        budgets_out[f"Simp4_len_p075/{bt}"] = select_length_aware_budget(sc_s4, ord_s4, sizes, b, mode="len_power", beta=0.75)
        budgets_out[f"Simp4_len_p100/{bt}"] = select_length_aware_budget(sc_s4, ord_s4, sizes, b, mode="len_power", beta=1.00)

    return {
        "orders": orders,
        "budgets": budgets_out,
        "timingsMs": timings_ms,
        "extractMs": ext["extractMs"],
        "decompMaxErr": max_err,
    }
