"""Unified 4-metric geometry reporting & cross-space evaluation of A + B across 58/67/81/203/full-offset."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
SCORECARD_DIR = STUDY_DIR.parent / "scorecard-study"
for p in (STUDY_DIR, SCORECARD_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from common import EN_FROZEN, EN_TRACE, iter_english_stores, rank_descending, stratified_sample_ids
from geometry import read_json
from joint_reachability import solve_coverage_mip
from qkv_factor import CHANNELS, Plan, generate
from qkv_factor_replay import STATIC_NAMES
from qkv_offset_retrieval import BASE, offsets_at
from residual_directions import _safe_unit, _softmax, aggregate_multi_direction_scores
from shared_property_space import compute_relation_and_interactions, extract_store_shared_properties

REF_203_PATH = (
    STUDY_DIR.parent.parent.parent
    / "docs/experiments/retrieval/scorecard-qkv-factorization-results-2026-12-06.json"
)
SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\cross_space_study\cross_space_results.json"
)


def measure_space_geometry(raw_mat: np.ndarray, tol: float = 1e-10) -> dict:
    """Measure the mandatory geometry numbers: raw count, active count, local linear SVD rank, energy rank, PR."""
    n_cand, raw_dim = raw_mat.shape
    lo = raw_mat.min(axis=0)
    hi = raw_mat.max(axis=0)
    ptp = hi - lo
    active = ptp > 1e-12
    act_cnt = int(np.sum(active))

    if act_cnt == 0 or n_cand < 2:
        return {
            "rawCoordCount": int(raw_dim),
            "activeCoordCount": act_cnt,
            "localLinearRank": 0,
            "rank90": 0,
            "participationRatio": 0.0,
            "u_full": np.zeros_like(raw_mat, dtype=np.float64),
            "active_mask": active,
        }

    u_act = np.clip((raw_mat[:, active] - lo[active]) / ptp[active], 0.0, 2.0)
    u_full = np.zeros_like(raw_mat, dtype=np.float64)
    u_full[:, active] = u_act

    centered = u_act - u_act.mean(axis=0, keepdims=True)
    s = np.linalg.svd(centered, compute_uv=False)

    if len(s) == 0 or s[0] <= 1e-15:
        lin_rank = 0
        rank90 = 0
        pr = 0.0
    else:
        lin_rank = int(np.sum(s > s[0] * tol))
        e = s ** 2
        tot = float(e.sum())
        cum = np.cumsum(e) / max(1e-15, tot)
        rank90 = int(np.searchsorted(cum, 0.90) + 1)
        pr = float((tot ** 2) / max(1e-15, float(np.sum(e ** 2))))

    return {
        "rawCoordCount": int(raw_dim),
        "activeCoordCount": act_cnt,
        "localLinearRank": lin_rank,
        "rank90": rank90,
        "participationRatio": pr,
        "u_full": u_full,
        "active_mask": active,
    }


def evaluate_ab_on_any_space(
    raw_mat: np.ndarray,
    gold: np.ndarray,
    sizes: np.ndarray,
    turn_rel,
    m16: np.ndarray,
    q16: np.ndarray,
    qk16: np.ndarray,
    seed: int = 222,
    run_mip: bool = True,
) -> dict:
    """Run identical dimension-agnostic p90, A_only, A+B, fixed-A 5-param search, and full search on any R^{NxD}."""
    n_cand = len(raw_mat)
    n_gold = gold.shape[1]
    geom = measure_space_geometry(raw_mat)
    u = geom["u_full"]
    act = geom["active_mask"]

    def _score_eval(sc: np.ndarray) -> dict[str, float]:
        ord_i = rank_descending(sc)
        r20 = float(gold[ord_i[:20]].any(axis=0).sum()) / n_gold if n_gold else 0.0
        r5 = float(gold[ord_i[:5]].any(axis=0).sum()) / n_gold if n_gold else 0.0
        # 4096 char budget greedy pack
        used = 0
        picked = []
        for idx in ord_i:
            c_sz = int(sizes[idx])
            if used + c_sz <= 4096:
                picked.append(int(idx))
                used += c_sz
        c4k = float(gold[np.array(picked, dtype=np.int64)].any(axis=0).sum()) / n_gold if (n_gold and picked) else 0.0
        return {"R@5": r5, "R@20": r20, "char4096": c4k}

    # 0. Existing unsupervised pooling baseline in this exact space: p90_excess
    u_act = u[:, act]
    if u_act.shape[1] > 0:
        p90_act = np.percentile(u_act, 90, axis=0)
        s_p90 = np.maximum(0.0, u_act - p90_act[None, :]).mean(axis=1)
    else:
        s_p90 = np.zeros(n_cand, dtype=np.float64)

    # 1. Common direction A_tidf in R^D (dimension-agnostic)
    df_cont = u.sum(axis=0)
    w_tidf = np.log((n_cand + 1.0) / (df_cont + 1.0)) * act
    a_vec = _safe_unit(w_tidf, act)
    s_a = u @ a_vec

    # 2. Second-pass A-weighted addressing pooling generating 5 dimension-agnostic residuals B1..B5
    p_r_mean = u.mean(axis=0)
    p_r_p90 = np.percentile(u, 90, axis=0)
    s0_sd = max(1e-6, float(s_a.std()))
    s0_z = (s_a - float(s_a.mean())) / s0_sd
    g_top = _softmax(2.0 * s0_z)
    g_low = _softmax(-2.0 * s0_z)
    g_nbr = np.asarray(turn_rel @ g_top, dtype=np.float64).ravel()
    nbr_sum = float(g_nbr.sum())
    g_nbr = g_nbr / nbr_sum if nbr_sum > 1e-12 else g_top

    p_r_a = g_top @ u
    p_r_not_a = g_low @ u
    p_r_nbr = g_nbr @ u
    p_m_a = g_top @ m16

    uc = u - p_r_mean[None, :]
    mc = m16 - m16.mean(axis=0, keepdims=True)
    sigma_rm = (uc.T @ mc) / max(1, n_cand)
    delta_m = (q16 - p_m_a) * qk16

    # Exact dimension-agnostic B1..B5 (works identically for D = 58, 67, 81, 255, 1084+)
    b1 = _safe_unit((p_r_p90 - p_r_a) * (1.0 + w_tidf), act)
    raw_b2 = (p_r_a - p_r_not_a) * (w_tidf ** 2)
    b2 = _safe_unit(raw_b2 - float(np.dot(raw_b2, a_vec)) * a_vec, act)
    b3 = _safe_unit(sigma_rm @ delta_m, act)
    b4 = _safe_unit((p_r_nbr - p_r_a) * (1.0 + w_tidf), act)
    # B5: top-focus dispersion disagreement relative to corpus mean (variance contrast weighted by w_tidf)
    std_all = np.sqrt(np.mean(uc ** 2, axis=0))
    std_top = np.sqrt(g_top @ (uc ** 2))
    raw_b5 = (std_top - std_all) * w_tidf
    b5 = _safe_unit(raw_b5 - float(np.dot(raw_b5, a_vec)) * a_vec, act)

    b_bank = np.vstack((b1, b2, b3, b4, b5))
    s_b = u @ b_bank.T  # (N, 5)
    s_mat = np.column_stack((s_a, s_a[:, None] + 0.5 * s_b))
    aggs = aggregate_multi_direction_scores(s_mat)

    arms_eval = {
        "unsup_p90_excess": _score_eval(s_p90),
        "A_only_tidf": _score_eval(s_a),
        "A_plus_B3_prop": _score_eval(s_mat[:, 3]),
        "A_plus_B4_addr": _score_eval(s_mat[:, 4]),
        "A_plus_multiB_mean": _score_eval(aggs["multi_mean"]),
        "A_plus_multiB_roundRobin": _score_eval(aggs["multi_round_robin"]),
    }

    # 3. Fixed-A 5-parameter residual search vs Full-space search + MILP comparison
    rng = np.random.default_rng(seed)

    def _batch_search(x_mat: np.ndarray, bias: np.ndarray | None, draws_target: int) -> dict[str, float]:
        d = x_mat.shape[1]
        if d == 0 or n_gold == 0:
            return {"max256": 0.0, "max20ms": 0.0, "draws20ms": 0}
        # 256 signed unit-bounded random weight draws
        w_256 = rng.uniform(-1.0, 1.0, size=(d, draws_target))
        sc_256 = x_mat @ w_256
        if bias is not None:
            sc_256 = sc_256 + bias[:, None]
        idx_256 = np.argpartition(-sc_256, min(20, n_cand) - 1, axis=0)[: min(20, n_cand)]
        max_256 = max(float(gold[idx_256[:, b]].any(axis=0).sum()) / n_gold for b in range(draws_target))

        tb0 = perf_counter()
        best_20 = 0.0
        tot_draws = 0
        while True:
            wb = rng.uniform(-1.0, 1.0, size=(d, 32))
            scb = x_mat @ wb
            if bias is not None:
                scb = scb + bias[:, None]
            idx_b = np.argpartition(-scb, min(20, n_cand) - 1, axis=0)[: min(20, n_cand)]
            best_20 = max(best_20, *(float(gold[idx_b[:, b]].any(axis=0).sum()) / n_gold for b in range(32)))
            tot_draws += 32
            if (perf_counter() - tb0) * 1000.0 >= 20.0:
                break
        return {"max256": max_256, "max20ms": best_20, "draws20ms": float(tot_draws)}

    # Scale residual score columns cleanly for numerical search conditioning
    def _scale_cols(m: np.ndarray) -> np.ndarray:
        c = m - m.mean(axis=0, keepdims=True)
        sc = np.max(np.abs(c), axis=0)
        act_c = sc > 1e-12
        return np.ascontiguousarray(c[:, act_c] / sc[act_c], dtype=np.float64) if np.any(act_c) else np.zeros((len(m), 0))

    s_a_scaled = _scale_cols(s_a[:, None]).ravel() if np.ptp(s_a) > 1e-12 else np.zeros(n_cand)
    x_res5 = _scale_cols(s_b)
    x_a_b5 = _scale_cols(np.column_stack((s_a, s_b)))

    search_5_fixed_a = _batch_search(x_res5, bias=s_a_scaled, draws_target=256)
    search_full = _batch_search(u_act, bias=None, draws_target=256)

    mip_info = {}
    if run_mip and n_gold > 0:
        mip_6 = solve_coverage_mip(x_a_b5, gold, 20, -1.0, 0.25, 1e-3)
        # Also test full-space MILP under identical 0.25s limit (on active columns centered/scaled)
        x_full_c = _scale_cols(u_act)
        mip_full = solve_coverage_mip(x_full_c, gold, 20, -1.0, 0.25, 1e-3)
        mip_info = {
            "mip_AplusPooled5_lower": float(mip_6["coverage_incumbent"]) / n_gold,
            "mip_AplusPooled5_upper": float(mip_6["upper_bound_int"]) / n_gold,
            "mip_AplusPooled5_opt": float(mip_6["optimal"]),
            "mip_fullSpace_lower": float(mip_full["coverage_incumbent"]) / n_gold,
            "mip_fullSpace_upper": float(mip_full["upper_bound_int"]) / n_gold,
            "mip_fullSpace_opt": float(mip_full["optimal"]),
        }

    return {
        "geometry": {
            "rawCoordCount": geom["rawCoordCount"],
            "activeCoordCount": geom["activeCoordCount"],
            "localLinearRank": geom["localLinearRank"],
            "rank90": geom["rank90"],
            "participationRatio": geom["participationRatio"],
        },
        "arms": arms_eval,
        "search_5param_fixedA": search_5_fixed_a,
        "search_full_space": search_full,
        "mip": mip_info,
    }


def run_cross_space_study() -> dict:
    """Evaluate exact same A+B algorithm across 58 / 67 / 81 / 203 / full-offset spaces on 100 queries."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    ref203 = read_json(REF_203_PATH)
    generated_idx = np.asarray([i for i in ref203["ablationColumns"]["expanded"] if i >= BASE], dtype=int)
    graphs = tuple(dict.fromkeys(generate()))
    lane = [STATIC_NAMES.index(n) for n in CHANNELS]
    m203_cols = np.r_[np.arange(BASE), generated_idx]

    space_names = ("S1_orig58", "S2_qkv67", "S0_r3_81", "S3_menu203", "S4_offset_full")
    records: dict[str, list[dict]] = {s: [] for s in space_names}

    q_counter = 0
    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        match = store["match"]
        plan = Plan(graphs, match)
        sp = extract_store_shared_properties(snap, content, store["items"][0]["row"])

        for item in store["items"]:
            row = item["row"]
            key = (corpus, row["userId"], row["id"])
            if key not in sample_ids:
                continue
            q_counter += 1
            ids = item["ids"]
            inv = item["inv"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values67 = item["values"]
            curves = item["curves"]
            turn_row = content.relations["turn"][np.ix_(inv, inv)]

            rel = compute_relation_and_interactions(row, content, inv, sp)
            m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(len(values67), 16)
            q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
            qk16 = rel["q_mask"].reshape(16)

            # Build menu203 and full signed offset space faithfully matching weight_regions.py
            lookup = dict(zip(STATIC_NAMES, values67[ids].T, strict=True))
            gen_cand = plan.execute(lookup, content.relations)
            values283 = np.column_stack((values67, gen_cand[inv]))
            source_full = values283[np.ix_(ids, lane)]
            q_radius = int(match.offsets[-1]) if len(match.offsets) else 0
            taps_full, _ = offsets_at(match, source_full, ids, q_radius)

            space_mats = {
                "S1_orig58": values67[:, :58],
                "S2_qkv67": values67,
                "S0_r3_81": np.column_stack((values67[:, :58], rel["r_core"])),
                "S3_menu203": values283[:, m203_cols],
                "S4_offset_full": np.column_stack((values67, taps_full * curves[25, 0])),
            }

            for sname, raw_m in space_mats.items():
                out = evaluate_ab_on_any_space(
                    raw_m,
                    gold,
                    sizes,
                    turn_row,
                    m16,
                    q16,
                    qk16,
                    seed=222 + q_counter,
                    run_mip=True,
                )
                records[sname].append(out)

    summary = {}
    for sname, rows in records.items():
        geom = {k: float(np.mean([r["geometry"][k] for r in rows])) for k in rows[0]["geometry"]}
        arms = {
            arm: {mk: float(np.mean([r["arms"][arm][mk] for r in rows])) for mk in ("R@5", "R@20", "char4096")}
            for arm in rows[0]["arms"]
        }
        s5 = {k: float(np.mean([r["search_5param_fixedA"][k] for r in rows])) for k in ("max256", "max20ms", "draws20ms")}
        s5["searchParamCount"] = 5.0
        sf = {k: float(np.mean([r["search_full_space"][k] for r in rows])) for k in ("max256", "max20ms", "draws20ms")}
        sf["searchParamCount"] = geom["activeCoordCount"]
        mip = {k: float(np.mean([r["mip"][k] for r in rows])) for k in rows[0]["mip"]}
        summary[sname] = {
            "queries": len(rows),
            "fourMandatoryNumbers": {
                "rawCoordCount": geom["rawCoordCount"],
                "meanActiveCoordCount": geom["activeCoordCount"],
                "meanLocalLinearRank": geom["localLinearRank"],
                "searchParamCount_fixedA_B": 5,
            },
            "geometryDetail": geom,
            "deployableArms_searchParam0": arms,
            "search5Param_fixedA": s5,
            "searchFullSpace": sf,
            "mipComparison_025s": mip,
        }

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "protocol": "unified_4_metric_cross_space_evaluation_100_stratified_queries",
        "spaces": summary,
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


if __name__ == "__main__":
    out = run_cross_space_study()
    print("Cross-space protocol done in", round(out["elapsedSec"], 1), "s")
    print(f'{"Space":15s} {"Raw":>6s} {"Act":>6s} {"Rank":>6s} {"p90_R20":>8s} {"A_R20":>8s} {"AB_RR":>8s} {"AB3_c4k":>8s} {"5p_20ms":>8s} {"Full20ms":>8s} {"MIP5+1":>8s} {"MIPFull":>8s}')
    for sname, obj in out["spaces"].items():
        g = obj["fourMandatoryNumbers"]
        arms = obj["deployableArms_searchParam0"]
        s5 = obj["search5Param_fixedA"]
        sf = obj["searchFullSpace"]
        mp = obj["mipComparison_025s"]
        print(
            f'{sname:15s} {g["rawCoordCount"]:6.0f} {g["meanActiveCoordCount"]:6.2f} {g["meanLocalLinearRank"]:6.2f} '
            f'{arms["unsup_p90_excess"]["R@20"]:8.4f} {arms["A_only_tidf"]["R@20"]:8.4f} '
            f'{arms["A_plus_multiB_roundRobin"]["R@20"]:8.4f} {arms["A_plus_B3_prop"]["char4096"]:8.4f} '
            f'{s5["max20ms"]:8.4f} {sf["max20ms"]:8.4f} '
            f'{mp["mip_AplusPooled5_lower"]:8.4f} {mp["mip_fullSpace_lower"]:8.4f}'
        )
