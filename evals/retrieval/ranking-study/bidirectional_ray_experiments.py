"""PR #222 Round 4 Experiments (Suites B1-B4): Reverse Residual Addressing & Bidirectional Ray Retrieval."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
from scipy.stats import spearmanr

STUDY_DIR = Path(__file__).resolve().parent
SCORECARD_DIR = STUDY_DIR.parent / "scorecard-study"
for p in (STUDY_DIR, SCORECARD_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from bidirectional_ray import score_bidirectional_bundle
from common import (
    EN_FROZEN,
    EN_TRACE,
    MetricAccumulator,
    evaluate_order,
    iter_english_stores,
    iter_zh_stores,
    mean_pairwise_jaccard,
    rank_descending,
    stage1_ceiling,
    stratified_sample_ids,
)
from cross_space_protocol import REF_203_PATH
from geometry import read_json
from joint_reachability import solve_coverage_mip
from pooling_and_tidf import binary_term_matrix
from qkv_factor import CHANNELS, Plan, generate
from qkv_factor_replay import STATIC_NAMES, character_selection
from qkv_offset_retrieval import BASE, offsets_at
from residual_budget_selection import build_query_coverage
from shared_property_space import compute_relation_and_interactions, extract_store_shared_properties

SCRATCH_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\bidir_ray_study"
)

ALL_ARMS = (
    "1_prod_order",
    "2_simple_addr_pool",
    "3_common_A",
    "4_forward_AB",
    "4b_forward_AB_rr",
    "5_pure_reverse_loo",
    "6_reverse_svd_pool",
    "7_bidir_joint",
    "8_bidir_addr_prop",
    "9_bidir_multi_rb",
    "ctrl_rev_self_leak",
    "ctrl_rev_raw_norm",
    "ctrl_rev_raw_density",
)


def _eval_arm(order: np.ndarray, gold: np.ndarray, sizes: np.ndarray, bin_terms) -> dict[str, float]:
    """Evaluate ranking using repo-canonical evaluate_order metrics."""
    return evaluate_order(order, gold, sizes, binary_terms=bin_terms)


def _eval_multi_rb(bundle: dict, gold: np.ndarray, sizes: np.ndarray, bin_terms) -> dict[str, float]:
    """Evaluate 9_bidir_multi_rb top-100 list and rubber-band char4096/char16000 picks cleanly."""
    ord100 = bundle["multi_rb_order_100"]
    rec = evaluate_order(ord100, gold, sizes, binary_terms=bin_terms)
    n_gold = gold.shape[1]
    for budget, pick in ((4096, bundle["multi_rb_pick_4k"]), (16000, bundle["multi_rb_pick_16k"])):
        cov = int(gold[pick].any(axis=0).sum()) if len(pick) else 0
        used = float(sizes[pick].sum()) if len(pick) else 0.0
        rec[f"charHits@{budget}"] = float(cov)
        rec[f"charUsed@{budget}"] = used
        rec[f"charCount@{budget}"] = float(len(pick))
        rec[f"charAny@{budget}"] = float(cov >= 1)
        rec[f"charAll@{budget}"] = float(cov == n_gold)
        if budget == 4096:
            rec["redundancy@char4096"] = mean_pairwise_jaccard(bin_terms, pick)
    return rec


def _scale_cols_centered(mat: np.ndarray) -> np.ndarray:
    if mat.shape[1] == 0:
        return np.zeros((len(mat), 0), dtype=np.float64)
    c = mat - mat.mean(axis=0, keepdims=True)
    sc = np.max(np.abs(c), axis=0)
    act = sc > 1e-12
    return np.ascontiguousarray(c[:, act] / sc[act], dtype=np.float64) if np.any(act) else np.zeros((len(mat), 0))


def _signed_search(x_mat: np.ndarray, gold: np.ndarray, rng: np.random.Generator, k_top: int = 20) -> dict[str, float]:
    n_cand, d = x_mat.shape
    n_gold = gold.shape[1]
    if d == 0 or n_gold == 0:
        return {"max256": 0.0, "max20ms": 0.0, "draws20ms": 0.0}
    w_256 = rng.uniform(-1.0, 1.0, size=(d, 256))
    sc_256 = x_mat @ w_256
    k_eff = min(k_top, n_cand)
    idx_256 = np.argpartition(-sc_256, k_eff - 1, axis=0)[:k_eff]
    max_256 = max(float(gold[idx_256[:, b]].any(axis=0).sum()) / n_gold for b in range(256))

    t0 = perf_counter()
    best_20 = 0.0
    draws = 0
    while True:
        wb = rng.uniform(-1.0, 1.0, size=(d, 32))
        scb = x_mat @ wb
        idx_b = np.argpartition(-scb, k_eff - 1, axis=0)[:k_eff]
        best_20 = max(best_20, *(float(gold[idx_b[:, b]].any(axis=0).sum()) / n_gold for b in range(32)))
        draws += 32
        if (perf_counter() - t0) * 1000.0 >= 20.0:
            break
    return {"max256": max_256, "max20ms": best_20, "draws20ms": float(draws)}


def _extract_row_relations(content, inv: np.ndarray) -> dict:
    rels = {}
    for key in ("turn", "time", "session"):
        m = content.relations.get(key)
        if m is not None:
            rels[key] = m[inv, :][:, inv].tocsr()
    return rels


def run_suite_b1() -> dict:
    """Suite B1: 100 stratified English queries across all 5 spaces (58, 67, 81, 203, full_offset)."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    ref203 = read_json(REF_203_PATH)
    generated_idx = np.asarray([i for i in ref203["ablationColumns"]["expanded"] if i >= BASE], dtype=int)
    graphs = tuple(dict.fromkeys(generate()))
    lane = [STATIC_NAMES.index(n) for n in CHANNELS]
    m203_cols = np.r_[np.arange(BASE), generated_idx]

    space_names = ("S1_orig58", "S2_qkv67", "S0_r3_81", "S3_menu203", "S4_offset_full")
    records: dict[str, list[dict]] = {s: [] for s in space_names}
    prod_records: list[dict] = []

    q_idx = 0
    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        match = store["match"]
        plan = Plan(graphs, match)
        n_mem = len(snap["ordinal"])
        term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
        sp = extract_store_shared_properties(snap, content, store["items"][0]["row"])
        bin_store = binary_term_matrix(content, np.arange(n_mem, dtype=np.int64))

        for item in store["items"]:
            row = item["row"]
            key = (corpus, row["userId"], row["id"])
            if key not in sample_ids:
                continue
            q_idx += 1
            ids = item["ids"]
            inv = item["inv"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values67 = item["values"]
            curves = item["curves"]
            n_cand = len(inv)
            n_gold = max(1, gold.shape[1])

            bin_terms = bin_store[inv]
            cov, q_w = build_query_coverage(bin_terms, row["id"], content, term_idf)
            rels_row = _extract_row_relations(content, inv)

            prod_ord = np.asarray(row["order"], dtype=np.int64)
            prod_records.append(_eval_arm(prod_ord, gold, sizes, bin_terms))

            rel = compute_relation_and_interactions(row, content, inv, sp)
            m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(n_cand, 16)
            q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
            qk16 = rel["q_mask"].reshape(16)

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

            rng = np.random.default_rng(444 + q_idx)
            for sname, raw_m in space_mats.items():
                bundle = score_bidirectional_bundle(
                    raw_m, rels_row, m16, q16, qk16, sizes=sizes, cov=cov, q_w=q_w, bin_terms=bin_terms
                )
                geom = bundle["base"]["geom"]
                arm_metrics = {}
                for arm_name, sc in bundle["scores"].items():
                    arm_metrics[arm_name] = _eval_arm(rank_descending(sc), gold, sizes, bin_terms)
                arm_metrics["9_bidir_multi_rb"] = _eval_multi_rb(bundle, gold, sizes, bin_terms)

                # Subspace MILP & signed search comparison (Reverse r_eff vs Bidir r<=10 vs Full active)
                u = bundle["base"]["u"]
                act = bundle["base"]["act"]
                u_act = u[:, act]
                x_rev = _scale_cols_centered(u @ bundle["rev_spec"]["b_rev"].T)
                x_bidir = _scale_cols_centered(u @ bundle["sub_basis"].T)
                x_full = _scale_cols_centered(u_act)

                sr_rev = _signed_search(x_rev, gold, rng)
                sr_bidir = _signed_search(x_bidir, gold, rng)
                sr_full = _signed_search(x_full, gold, rng)

                mip_rev = solve_coverage_mip(x_rev, gold, 20, -1.0, 0.25, 1e-3)
                mip_bidir = solve_coverage_mip(x_bidir, gold, 20, -1.0, 0.25, 1e-3)
                mip_full = solve_coverage_mip(x_full, gold, 20, -1.0, 0.25, 1e-3)

                records[sname].append(
                    {
                        "n_cand": int(n_cand),
                        "geometry": {
                            "rawCoordCount": float(geom["rawCoordCount"]),
                            "activeCoordCount": float(geom["activeCoordCount"]),
                            "localLinearRank": float(geom["localLinearRank"]),
                            "rank90": float(geom["rank90"]),
                            "participationRatio": float(geom["participationRatio"]),
                        },
                        "spectral": {
                            "r_eff": float(bundle["rev_spec"]["r_eff"]),
                            "pr_rev": float(bundle["rev_spec"]["pr_rev"]),
                            "energy_captured": float(bundle["rev_spec"]["energy_captured"]),
                            "novelty_vs_forward": float(bundle["rev_spec"]["novelty_vs_forward"]),
                            "sub_basis_dim": float(len(bundle["sub_basis"])),
                            "addr_prop_maxAbs": float(bundle["addr"]["maxAbs"]),
                        },
                        "arms": arm_metrics,
                        "search": {
                            "reverse_subspace": {**sr_rev, "paramCount": float(x_rev.shape[1])},
                            "bidir_subspace": {**sr_bidir, "paramCount": float(x_bidir.shape[1])},
                            "full_space": {**sr_full, "paramCount": float(x_full.shape[1])},
                        },
                        "mip_025s": {
                            "rev_lower": float(mip_rev["coverage_incumbent"]) / n_gold,
                            "rev_upper": float(mip_rev["upper_bound_int"]) / n_gold,
                            "rev_opt": float(mip_rev["optimal"]),
                            "bidir_lower": float(mip_bidir["coverage_incumbent"]) / n_gold,
                            "bidir_upper": float(mip_bidir["upper_bound_int"]) / n_gold,
                            "bidir_opt": float(mip_bidir["optimal"]),
                            "full_lower": float(mip_full["coverage_incumbent"]) / n_gold,
                            "full_upper": float(mip_full["upper_bound_int"]) / n_gold,
                            "full_opt": float(mip_full["optimal"]),
                        },
                        "timings_ms": bundle["timings_ms"],
                        "bytes_used": float(bundle["bytes_used"]),
                    }
                )

    prod_summary = {
        k: float(np.mean([r[k] for r in prod_records]))
        for k in ("hits@5", "hits@10", "hits@20", "hits@50", "any@20", "all@20", "charHits@4096", "charHits@16000", "redundancy@char4096")
    }

    spaces_out = {}
    for sname, rows in records.items():
        geom = {k: float(np.mean([r["geometry"][k] for r in rows])) for k in rows[0]["geometry"]}
        spec = {k: float(np.mean([r["spectral"][k] for r in rows])) for k in rows[0]["spectral"]}
        arms_out = {}
        for arm_name in rows[0]["arms"]:
            arms_out[arm_name] = {
                mk: float(np.mean([r["arms"][arm_name][mk] for r in rows]))
                for mk in ("hits@5", "hits@10", "hits@20", "hits@50", "any@20", "all@20", "charHits@4096", "charHits@16000", "redundancy@char4096")
            }
        search_out = {
            mode: {k: float(np.mean([r["search"][mode][k] for r in rows])) for k in rows[0]["search"][mode]}
            for mode in rows[0]["search"]
        }
        mip_out = {k: float(np.mean([r["mip_025s"][k] for r in rows])) for k in rows[0]["mip_025s"]}
        t_out = {k: float(np.mean([r["timings_ms"][k] for r in rows])) for k in rows[0]["timings_ms"]}
        t_out["total_bidir_p95_ms"] = float(np.percentile([r["timings_ms"]["total_bidir_ms"] for r in rows], 95))
        mem_mean = float(np.mean([r["bytes_used"] for r in rows]))

        spaces_out[sname] = {
            "queries": len(rows),
            "fourMandatoryNumbers": {
                "rawCoordCount": geom["rawCoordCount"],
                "meanActiveCoordCount": geom["activeCoordCount"],
                "meanLocalLinearRank": geom["localLinearRank"],
                "searchParamCount_deployableArms": 0,
                "searchParamCount_reverseSubspace": spec["r_eff"],
                "searchParamCount_bidirSubspace": spec["sub_basis_dim"],
                "searchParamCount_fullSpace": geom["activeCoordCount"],
            },
            "geometryDetail": geom,
            "reverseSpectral": spec,
            "deployableArms_searchParam0": arms_out,
            "searchComparison": search_out,
            "mipComparison_025s": mip_out,
            "timingsMs": t_out,
            "meanBytesUsed": mem_mean,
        }

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "B1_100_stratified_queries_5_spaces",
        "queries": len(prod_records),
        "prodBaseline": prod_summary,
        "spaces": spaces_out,
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_b1.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def _roc_auc_binary(scores: np.ndarray, labels: np.ndarray) -> float | None:
    pos = scores[labels]
    neg = scores[~labels]
    if len(pos) == 0 or len(neg) == 0:
        return None
    # Exact rank-based Mann-Whitney AUC in O(n log n)
    order = np.argsort(scores, kind="mergesort")
    ranks = np.empty(len(scores), dtype=np.float64)
    ranks[order] = np.arange(1, len(scores) + 1, dtype=np.float64)
    sum_pos = float(ranks[labels].sum())
    return (sum_pos - len(pos) * (len(pos) + 1) / 2.0) / (len(pos) * len(neg))


def _complete_ray_distances(z_sub, w0, in_w0, dist_est, n_cand, k_eff):
    # Also check 1D line search along +Z_i / ||Z_i|| for any candidate still inf
    z_norms = np.linalg.norm(z_sub, axis=1)
    need_line = np.where((~in_w0) & np.isinf(dist_est) & (z_norms > 1e-12))[0]
    if len(need_line) > 0:
        alphas = np.array([0.5, 1.0, 2.0, 4.0, 8.0, 16.0], dtype=np.float64)
        for cand_i in need_line:
            u_dir = z_sub[cand_i] / z_norms[cand_i]
            w_line = w0[None, :] + alphas[:, None] * u_dir[None, :]
            sc_l = z_sub @ w_line.T
            th_l = np.partition(sc_l, max(0, n_cand - k_eff), axis=0)[max(0, n_cand - k_eff)]
            hits_l = sc_l[cand_i] >= th_l
            if np.any(hits_l):
                dist_est[cand_i] = float(alphas[int(np.argmax(hits_l))])
            else:
                dist_est[cand_i] = 16.0


def _brightness_mass_correlation(bright, mc_mass):
    rho = float(spearmanr(bright, mc_mass).statistic)
    return 0.0 if np.isnan(rho) else rho


def _claim_region_overlaps(gold, in_omega_20, m_mc):
    # Multi-gold Omega intersection & complementarity across gold claims
    g_cols = [np.where(gold[:, col])[0] for col in range(gold.shape[1])]
    # Represent each gold evidence claim by the union of chunks satisfying that claim
    claim_masks = []
    for idxs in g_cols:
        if len(idxs):
            claim_masks.append(in_omega_20[idxs].any(axis=0))
    pair_overlaps = []
    pair_unions = []
    disjoint_pairs = 0
    total_pairs = 0
    if len(claim_masks) >= 2:
        for a_i in range(len(claim_masks)):
            for b_j in range(a_i + 1, len(claim_masks)):
                inter = float(np.sum(claim_masks[a_i] & claim_masks[b_j]))
                uni = float(np.sum(claim_masks[a_i] | claim_masks[b_j]))
                jacc = inter / uni if uni > 0 else 0.0
                pair_overlaps.append(jacc)
                pair_unions.append(uni / m_mc)
                total_pairs += 1
                if jacc < 0.25:
                    disjoint_pairs += 1
    return pair_overlaps, pair_unions, disjoint_pairs, total_pairs


def _summarize_ray_metrics(accum, m_mc):
    per_space = {}
    for sname, rows in accum.items():
        pair_rows = [r for r in rows if r["pair_count"] > 0]
        tot_pairs = sum(r["pair_count"] for r in pair_rows)
        disj_pairs = sum(r["disjoint_pair_count"] for r in pair_rows)
        per_space[sname] = {
            "queries": len(rows),
            "mcDrawsPerQuery": m_mc,
            "gold_meanBrightness": float(np.mean([r["gold_brightness"] for r in rows])),
            "nongold_meanBrightness": float(np.mean([r["nongold_brightness"] for r in rows])),
            "gold_meanMcOmegaMass": float(np.mean([r["gold_mc_mass"] for r in rows])),
            "nongold_meanMcOmegaMass": float(np.mean([r["nongold_mc_mass"] for r in rows])),
            "gold_meanDistAtoOmega": float(np.mean([r["gold_dist"] for r in rows])),
            "nongold_meanDistAtoOmega": float(np.mean([r["nongold_dist"] for r in rows])),
            "gold_insideA_frac": float(np.mean([r["gold_w0_hit_frac"] for r in rows])),
            "spearman_analyticBrightness_vs_mcMass": float(np.mean([r["spearman_bright_vs_mc"] for r in rows])),
            "rocAuc_analyticBrightness": float(np.mean([r["auc_bright"] for r in rows])),
            "rocAuc_mcOmegaMass": float(np.mean([r["auc_mc"] for r in rows])),
            "multiGoldComplementarity": {
                "multiGoldQueries": len(pair_rows),
                "totalClaimPairs": tot_pairs,
                "disjointPairFraction_jaccardLt025": float(disj_pairs / max(1, tot_pairs)),
                "meanPairwiseOmegaJaccard": float(np.mean([r["mean_pair_jaccard"] for r in pair_rows])) if pair_rows else 0.0,
                "meanPairwiseOmegaUnionMass": float(np.mean([r["mean_pair_union"] for r in pair_rows])) if pair_rows else 0.0,
            },
        }
    return per_space


def run_suite_b2(m_mc: int = 1024) -> dict:
    """Suite B2: Omega_i^(20) reachable cone geometry, analytic brightness vs MC, and multi-gold overlap."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    rng = np.random.default_rng(2026)

    space_list = ("S1_orig58", "S2_qkv67")
    accum: dict[str, list[dict]] = {s: [] for s in space_list}

    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        sp = extract_store_shared_properties(snap, content, store["items"][0]["row"])

        for item in store["items"]:
            row = item["row"]
            key = (corpus, row["userId"], row["id"])
            if key not in sample_ids:
                continue
            inv = item["inv"]
            gold = item["gold"]
            values67 = item["values"]
            n_cand = len(inv)
            if n_cand < 5 or gold.shape[1] == 0:
                continue

            rels_row = _extract_row_relations(content, inv)
            rel = compute_relation_and_interactions(row, content, inv, sp)
            m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(n_cand, 16)
            q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
            qk16 = rel["q_mask"].reshape(16)

            for sname, raw_m in (("S1_orig58", values67[:, :58]), ("S2_qkv67", values67)):
                bundle = score_bidirectional_bundle(raw_m, rels_row, m16, q16, qk16)
                om = bundle["omega"]
                z_sub = om["z_sub"]
                w0 = om["w0_sub"]
                bright = om["brightness"]
                r_dim = z_sub.shape[1]
                if r_dim == 0:
                    continue

                # Sample M=1024 rays w^(m) = w0 + 0.65 * eps matching Gaussian ray cloud
                eps = rng.normal(0.0, 0.65, size=(m_mc, r_dim))
                w_mc = w0[None, :] + eps  # (M, r)
                radii = np.linalg.norm(eps, axis=1)  # ||w - w0||_2

                scores_mc = z_sub @ w_mc.T  # (N, M)
                k_eff = min(20, n_cand)
                # Rank < 20 mask via partition threshold per column
                thresh_mc = np.partition(scores_mc, max(0, n_cand - k_eff), axis=0)[max(0, n_cand - k_eff)]
                in_omega_20 = scores_mc >= thresh_mc[None, :]  # (N, M) boolean

                mc_mass = in_omega_20.mean(axis=1)
                scores_w0 = z_sub @ w0
                thresh_w0 = float(np.partition(scores_w0, max(0, n_cand - k_eff))[max(0, n_cand - k_eff)])
                in_w0 = scores_w0 >= thresh_w0

                # Upper bound on dist(w0, Omega_i^(20)) from MC + greedy Z_i directional step
                dist_est = np.where(in_w0, 0.0, np.inf)
                hit_any = in_omega_20.any(axis=1)
                if np.any(hit_any & (~in_w0)):
                    masked_rad = np.where(in_omega_20, radii[None, :], np.inf)
                    dist_est = np.where(~in_w0, np.minimum(dist_est, masked_rad.min(axis=1)), 0.0)

                _complete_ray_distances(z_sub, w0, in_w0, dist_est, n_cand, k_eff)

                is_gold = gold.any(axis=1)
                if not np.any(is_gold) or np.all(is_gold):
                    continue

                rho_val = _brightness_mass_correlation(bright, mc_mass)
                auc_bright = _roc_auc_binary(bright, is_gold)
                auc_mc = _roc_auc_binary(mc_mass, is_gold)

                pair_overlaps, pair_unions, disjoint_pairs, total_pairs = _claim_region_overlaps(gold, in_omega_20, m_mc)

                accum[sname].append(
                    {
                        "gold_brightness": float(bright[is_gold].mean()),
                        "nongold_brightness": float(bright[~is_gold].mean()),
                        "gold_mc_mass": float(mc_mass[is_gold].mean()),
                        "nongold_mc_mass": float(mc_mass[~is_gold].mean()),
                        "gold_dist": float(dist_est[is_gold].mean()),
                        "nongold_dist": float(dist_est[~is_gold].mean()),
                        "gold_w0_hit_frac": float(in_w0[is_gold].mean()),
                        "spearman_bright_vs_mc": rho_val,
                        "auc_bright": float(auc_bright) if auc_bright is not None else 0.5,
                        "auc_mc": float(auc_mc) if auc_mc is not None else 0.5,
                        "pair_count": total_pairs,
                        "disjoint_pair_count": disjoint_pairs,
                        "mean_pair_jaccard": float(np.mean(pair_overlaps)) if pair_overlaps else None,
                        "mean_pair_union": float(np.mean(pair_unions)) if pair_unions else None,
                    }
                )

    per_space = _summarize_ray_metrics(accum, m_mc)

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "B2_omega_i_k_cone_geometry_100_stratified_queries",
        "spaces": per_space,
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_b2.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def _summarize_acc_metrics(acc: MetricAccumulator) -> dict:
    s = acc.summarize()
    keys = (
        "R@5",
        "R@10",
        "R@20",
        "R@50",
        "R@100",
        "Any@20",
        "All@20",
        "char4096",
        "char16000",
        "redundancy@char4096",
    )
    return {
        "macro": {k: s["macro"][k] for k in keys if k in s["macro"]},
        "micro": {k: s["micro"][k] for k in keys if k in s["micro"]},
        "perCorpus": {c: {k: v[k] for k in keys if k in v} for c, v in s["perCorpus"].items()},
    }


def _run_full_corpus_suite(
    stores_iter,
    suite_name: str,
    out_filename: str,
    protocol_tag: str,
    full_ceiling_note: float | None = None,
) -> dict:
    """Evaluate all 9+ arms on full English (2,639) or ZH (628) trace across S1_orig58 and S2_qkv67."""
    t0 = perf_counter()
    spaces = ("S1_orig58", "S2_qkv67")
    accs: dict[tuple[str, str], MetricAccumulator] = {
        (sname, arm): MetricAccumulator()
        for sname in spaces
        for arm in ALL_ARMS
        if arm != "1_prod_order"
    }
    prod_acc = MetricAccumulator()
    ceil_vals: list[float] = []

    geom_rows: dict[str, list[dict]] = {s: [] for s in spaces}
    spec_rows: dict[str, list[dict]] = {s: [] for s in spaces}
    time_rows: dict[str, list[dict]] = {s: [] for s in spaces}
    mem_rows: dict[str, list[float]] = {s: [] for s in spaces}
    scaling_pts: list[tuple[int, int, float, float]] = []

    for store in stores_iter:
        corpus = store["corpus"]
        store_snap = store["snapshot"]
        store_content = store["content"]
        if store_content is not None:
            n_mem_store = len(store_snap["ordinal"])
            store_idf = np.log1p((n_mem_store - store_content.df + 0.5) / (store_content.df + 0.5))
            sp_store = extract_store_shared_properties(store_snap, store_content, store["items"][0]["row"])
            bin_store_shared = binary_term_matrix(store_content, np.arange(n_mem_store, dtype=np.int64))
        else:
            store_idf = None
            sp_store = None
            bin_store_shared = None

        for item in store["items"]:
            row = item["row"]
            snap = item.get("snapshot", store_snap) if store_content is None else store_snap
            content = item["content"] if store_content is None else store_content
            n_mem = len(snap["ordinal"])
            if store_content is None:
                term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
                sp = extract_store_shared_properties(snap, content, row)
                bin_store = binary_term_matrix(content, np.arange(n_mem, dtype=np.int64))
            else:
                term_idf = store_idf
                sp = sp_store
                bin_store = bin_store_shared

            inv = item["inv"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values67 = item["values"]
            n_cand = len(inv)

            bin_terms = bin_store[inv]
            cov, q_w = build_query_coverage(bin_terms, row["id"], content, term_idf)
            rels_row = _extract_row_relations(content, inv)

            prod_ord = np.asarray(row["order"], dtype=np.int64)
            prod_acc.add(corpus, _eval_arm(prod_ord, gold, sizes, bin_terms))
            ceil_vals.append(stage1_ceiling(gold, prod_ord, pool_limit=100))

            rel = compute_relation_and_interactions(row, content, inv, sp)
            m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(n_cand, 16)
            q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
            qk16 = rel["q_mask"].reshape(16)

            for sname, raw_m in (("S1_orig58", values67[:, :58]), ("S2_qkv67", values67)):
                bundle = score_bidirectional_bundle(
                    raw_m, rels_row, m16, q16, qk16, sizes=sizes, cov=cov, q_w=q_w, bin_terms=bin_terms
                )
                geom = bundle["base"]["geom"]
                geom_rows[sname].append(
                    {
                        "rawCoordCount": float(geom["rawCoordCount"]),
                        "activeCoordCount": float(geom["activeCoordCount"]),
                        "localLinearRank": float(geom["localLinearRank"]),
                        "rank90": float(geom["rank90"]),
                        "participationRatio": float(geom["participationRatio"]),
                    }
                )
                spec_rows[sname].append(
                    {
                        "r_eff": float(bundle["rev_spec"]["r_eff"]),
                        "pr_rev": float(bundle["rev_spec"]["pr_rev"]),
                        "energy_captured": float(bundle["rev_spec"]["energy_captured"]),
                        "novelty_vs_forward": float(bundle["rev_spec"]["novelty_vs_forward"]),
                        "addr_prop_maxAbs": float(bundle["addr"]["maxAbs"]),
                    }
                )
                time_rows[sname].append(bundle["timings_ms"])
                mem_rows[sname].append(float(bundle["bytes_used"]))
                if sname == "S2_qkv67":
                    scaling_pts.append(
                        (
                            int(n_cand),
                            int(geom["activeCoordCount"]),
                            float(bundle["timings_ms"]["reverse_loo_ms"]),
                            float(bundle["timings_ms"]["total_bidir_ms"]),
                        )
                    )

                for arm_name, sc in bundle["scores"].items():
                    accs[sname, arm_name].add(corpus, _eval_arm(rank_descending(sc), gold, sizes, bin_terms))
                accs[sname, "9_bidir_multi_rb"].add(corpus, _eval_multi_rb(bundle, gold, sizes, bin_terms))

    # Empirical O(ND) vs O(N^2 D) scaling correlation on exact timings
    n_arr = np.array([p[0] for p in scaling_pts], dtype=np.float64)
    d_arr = np.array([p[1] for p in scaling_pts], dtype=np.float64)
    t_total_arr = np.array([p[3] for p in scaling_pts], dtype=np.float64)
    corr_nd = float(np.corrcoef(n_arr * d_arr, t_total_arr)[0, 1]) if len(n_arr) > 2 else 0.0
    corr_n2d = float(np.corrcoef((n_arr ** 2) * d_arr, t_total_arr)[0, 1]) if len(n_arr) > 2 else 0.0

    spaces_summary = {}
    for sname in spaces:
        geom = {k: float(np.mean([r[k] for r in geom_rows[sname]])) for k in geom_rows[sname][0]}
        spec = {k: float(np.mean([r[k] for r in spec_rows[sname]])) for k in spec_rows[sname][0]}
        t_mean = {k: float(np.mean([r[k] for r in time_rows[sname]])) for k in time_rows[sname][0]}
        t_p95 = {f"{k}_p95": float(np.percentile([r[k] for r in time_rows[sname]], 95)) for k in time_rows[sname][0]}
        arms_summary = {
            arm: _summarize_acc_metrics(accs[sname, arm])
            for arm in ALL_ARMS
            if arm != "1_prod_order"
        }
        spaces_summary[sname] = {
            "fourMandatoryNumbers": {
                "rawCoordCount": geom["rawCoordCount"],
                "meanActiveCoordCount": geom["activeCoordCount"],
                "meanLocalLinearRank": geom["localLinearRank"],
                "searchParamCount": 0,
            },
            "geometryDetail": geom,
            "reverseSpectral": spec,
            "arms": arms_summary,
            "timingsMs": {**t_mean, **t_p95},
            "meanBytesUsed": float(np.mean(mem_rows[sname])),
            "p95BytesUsed": float(np.percentile(mem_rows[sname], 95)),
        }

    tot_gold_ceil = max(1.0, sum(r["goldCount"] for r in ceil_vals))
    pool_ceil_rate = float(sum(r["poolCeilingHits"] for r in ceil_vals) / tot_gold_ceil)
    full_ceil_rate = float(sum(r["fullCeilingHits"] for r in ceil_vals) / tot_gold_ceil)

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": len(ceil_vals),
        "stage1PoolCeiling_top100": pool_ceil_rate,
        "fullCorpusCeiling_measured": full_ceil_rate,
        "fullCorpusCeilingNote": full_ceiling_note,
        "prodBaseline": _summarize_acc_metrics(prod_acc),
        "scalingCheck_S2_qkv67": {
            "minN": int(n_arr.min()) if len(n_arr) else 0,
            "maxN": int(n_arr.max()) if len(n_arr) else 0,
            "pearson_ND_vs_totalMs": corr_nd,
            "pearson_N2D_vs_totalMs": corr_n2d,
        },
        "spaces": spaces_summary,
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / out_filename).write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def run_suite_b3() -> dict:
    """Suite B3: Full 2,639-query English trace on S1_orig58 and S2_qkv67."""
    return _run_full_corpus_suite(
        iter_english_stores(include_qkv=True),
        suite_name="B3_full_english_2639_queries",
        out_filename="suite_b3.json",
        protocol_tag="FULL_ENGLISH_TRACE_EVALUATION",
        full_ceiling_note=0.9558,
    )


def run_suite_b4() -> dict:
    """Suite B4: Repeated cross-lingual check on 628 Chinese benchmark-2.2 queries (NOT unseen test)."""
    return _run_full_corpus_suite(
        iter_zh_stores(include_qkv=True),
        suite_name="B4_zh_628_queries_repeated_check",
        out_filename="suite_b4.json",
        protocol_tag="REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
        full_ceiling_note=0.7064,
    )


def refresh_suite_b1_arms() -> dict:
    """Refresh Suite B1 deployable arms & prodBaseline with exact recall rates while preserving MILP/search."""
    t0 = perf_counter()
    b1_path = SCRATCH_DIR / "suite_b1.json"
    existing = json.loads(b1_path.read_text(encoding="utf-8"))
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    ref203 = read_json(REF_203_PATH)
    generated_idx = np.asarray([i for i in ref203["ablationColumns"]["expanded"] if i >= BASE], dtype=int)
    graphs = tuple(dict.fromkeys(generate()))
    lane = [STATIC_NAMES.index(n) for n in CHANNELS]
    m203_cols = np.r_[np.arange(BASE), generated_idx]

    space_names = ("S1_orig58", "S2_qkv67", "S0_r3_81", "S3_menu203", "S4_offset_full")
    accs: dict[tuple[str, str], MetricAccumulator] = {
        (s, arm): MetricAccumulator()
        for s in space_names
        for arm in ALL_ARMS
        if arm != "1_prod_order"
    }
    prod_acc = MetricAccumulator()

    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        match = store["match"]
        plan = Plan(graphs, match)
        n_mem = len(snap["ordinal"])
        term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
        sp = extract_store_shared_properties(snap, content, store["items"][0]["row"])
        bin_store = binary_term_matrix(content, np.arange(n_mem, dtype=np.int64))

        for item in store["items"]:
            row = item["row"]
            key = (corpus, row["userId"], row["id"])
            if key not in sample_ids:
                continue
            ids = item["ids"]
            inv = item["inv"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values67 = item["values"]
            curves = item["curves"]
            n_cand = len(inv)
            bin_terms = bin_store[inv]
            cov, q_w = build_query_coverage(bin_terms, row["id"], content, term_idf)
            rels_row = _extract_row_relations(content, inv)
            prod_acc.add(corpus, _eval_arm(np.asarray(row["order"], dtype=np.int64), gold, sizes, bin_terms))

            rel = compute_relation_and_interactions(row, content, inv, sp)
            m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(n_cand, 16)
            q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
            qk16 = rel["q_mask"].reshape(16)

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
                bundle = score_bidirectional_bundle(
                    raw_m, rels_row, m16, q16, qk16, sizes=sizes, cov=cov, q_w=q_w, bin_terms=bin_terms
                )
                for arm_name, sc in bundle["scores"].items():
                    accs[sname, arm_name].add(corpus, _eval_arm(rank_descending(sc), gold, sizes, bin_terms))
                accs[sname, "9_bidir_multi_rb"].add(corpus, _eval_multi_rb(bundle, gold, sizes, bin_terms))

    existing["prodBaseline"] = _summarize_acc_metrics(prod_acc)["macro"]
    existing["prodBaselineMicro"] = _summarize_acc_metrics(prod_acc)["micro"]
    for sname in space_names:
        existing["spaces"][sname]["deployableArms_searchParam0"] = {
            arm: _summarize_acc_metrics(accs[sname, arm])["macro"]
            for arm in ALL_ARMS
            if arm != "1_prod_order"
        }
        existing["spaces"][sname]["deployableArmsMicro"] = {
            arm: _summarize_acc_metrics(accs[sname, arm])["micro"]
            for arm in ALL_ARMS
            if arm != "1_prod_order"
        }
    existing["armsRefreshedAt"] = datetime.now(timezone.utc).isoformat()
    b1_path.write_text(json.dumps(existing, indent=2), encoding="utf-8")
    print(f"[Suite B1 arms refresh] done in {perf_counter() - t0:.1f}s")
    return existing


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "1arms", "2", "3", "4", "all"), default="all")
    args = parser.parse_args()
    if args.suite == "1arms":
        refresh_suite_b1_arms()
        return
    if args.suite in ("1", "all"):
        b1 = run_suite_b1()
        print(f"[Suite B1] {b1['queries']} queries x 5 spaces done in {b1['elapsedSec']:.1f}s")
    if args.suite in ("2", "all"):
        b2 = run_suite_b2()
        print(f"[Suite B2] Omega cone done in {b2['elapsedSec']:.1f}s")
    if args.suite in ("3", "all"):
        b3 = run_suite_b3()
        print(f"[Suite B3] {b3['queries']} EN queries done in {b3['elapsedSec']:.1f}s")
    if args.suite in ("4", "all"):
        b4 = run_suite_b4()
        print(f"[Suite B4] {b4['queries']} ZH repeated-check queries done in {b4['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
