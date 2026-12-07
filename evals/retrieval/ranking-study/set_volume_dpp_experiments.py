"""PR #222 Round 5 Experiments (Suites D1-D4): DPP, Regularized Log-Det Volume & Unified Residual Operator."""
from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter
import tracemalloc

import numpy as np
from scipy.stats import pearsonr, spearmanr

STUDY_DIR = Path(__file__).resolve().parent
SCORECARD_DIR = STUDY_DIR.parent / "scorecard-study"
for p in (STUDY_DIR, SCORECARD_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from brightness_graph_replay import store_parts
from common import (
    CHAR_BUDGETS,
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
from local_qkv_readout import beam_responses, branch_weights, choose_bundle, property_residual, response_correction
from local_qkv_readout_replay import K, paired_expansion
from query_innovation import evidence_turnover
from query_region import centered_target, project
from query_region_replay import PRIMARY as QR_PRIMARY, inputs as qr_inputs, readouts as qr_readouts
from residual_budget_selection import build_query_coverage
from set_volume_dpp import (
    adaptive_gamma_from_dispersion,
    build_six_spaces,
    exact_reg_logdet,
    map_relevance,
    select_mmr,
    select_raw_dpp,
    select_reg_logdet_budgeted,
    select_reg_logdet_chol,
    select_reg_logdet_sm,
    select_sep_rel_div,
    set_geometry_stats,
    transform_space,
)
from unified_tensor import exact_coverage

SCRATCH_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\dpp_study"
)


def _extract_item_context(item: dict, store: dict, content, parts) -> dict:
    """Run the frozen QKV pipeline once to extract all baselines, spaces, and relevance sources."""
    props, terms, idf = parts
    row, inv, ids = item["row"], item["inv"], item["ids"]
    sizes = item["sizes_row"]
    tie = np.argsort(ids)
    geometry: dict = {}

    fixed, pool, state, beams, ray, roots, matrix, e, executor, work = paired_expansion(
        item, store, content, props, projection=geometry
    )
    old = state.scores[:, state.selected]
    x_br, w_br = branch_weights(item["values"], roots, ray, "distinct")
    branch_distinct = x_br @ w_br

    # Beam demand + fallback matching local_qkv_readout_replay
    cov, qw = build_query_coverage(terms[inv], row["id"], content, idf)
    bin_terms = terms[inv]
    mask_all = np.ones(cov.shape, dtype=bool)
    target_scores = []
    for b in beams:
        tgt, _ = property_residual(np.ones(len(qw)), cov, mask_all, state.hits[:, b], qw)
        orig = state.scores[:, b]
        target_scores.append(orig + response_correction(e, tgt, orig, orthogonal=True))
    bank = np.column_stack(target_scores)
    orders = np.column_stack([rank_descending(col, tie) for col in bank.T])
    demand = beam_responses(bank, orders, K)

    tgt_top, _ = property_residual(np.ones(len(qw)), cov, mask_all, state.hits[:, state.selected].astype(float), qw)
    fallback_sc = old + response_correction(e, tgt_top, old, orthogonal=True)
    fallback_ord = rank_descending(fallback_sc, tie)
    multibeam_ord = choose_bundle(demand, fallback_ord, sizes, limit=len(sizes))

    # Query-region expanded backprojection view matching query_region_replay
    regions, _, _, _ = qr_inputs(item, content, parts, executor)
    values_qr = np.column_stack([reg.values for reg in regions.values()])
    masks_qr = np.column_stack([reg.observed for reg in regions.values()])
    mean_qr, centered_qr = centered_target(values_qr, masks_qr)
    old_qr = project(geometry["oldBasis"], centered_qr)
    exp_qr = old_qr + project(e, centered_qr)
    views_qr = {"old": old_qr + mean_qr, "expanded": exp_qr + mean_qr}
    qr_scores = {"inherit": old}
    qr_readouts(regions, views_qr, qr_scores, {})

    spaces = build_six_spaces(item, matrix, e, ray, state, views_qr["expanded"], beam_demand=demand)

    prod_ord = np.asarray(row["order"], dtype=np.int64)
    prod_rank_sc = np.empty(len(prod_ord), dtype=np.float64)
    prod_rank_sc[prod_ord] = np.arange(len(prod_ord), 0, -1, dtype=np.float64)

    rel_sources = {
        "fixed67IDF": fixed,
        "simplePool": pool,
        "inherit": old,
        "branchDistinct": branch_distinct,
        "queryRegion": qr_scores[QR_PRIMARY],
        "prodRank": prod_rank_sc,
    }
    baselines = {
        "production": prod_ord,
        "simplePool": rank_descending(pool, tie),
        "fixed67IDF": rank_descending(fixed, tie),
        "inherit": rank_descending(old, tie),
        "branch/distinct": rank_descending(branch_distinct, tie),
        "queryRegion": rank_descending(qr_scores[QR_PRIMARY], tie),
        "multibeam_cover": multibeam_ord,
    }
    return {
        "tie": tie,
        "bin_terms": bin_terms,
        "spaces": spaces,
        "rel_sources": rel_sources,
        "baselines": baselines,
        "demand": demand,
        "fallback_ord": fallback_ord,
    }


def _gold_mode_components(z_unit: np.ndarray, gold: np.ndarray, cos_thresh: float = 0.50) -> tuple[int, list[int]]:
    """Post-hoc offline clustering of positive candidate rows via connected components at cos >= 0.50."""
    pos_idx = np.flatnonzero(gold.any(axis=1))
    if len(pos_idx) == 0:
        return 0, []
    if len(pos_idx) == 1 or z_unit.shape[1] == 0:
        return 1, [0] * len(pos_idx)
    sub = z_unit[pos_idx]
    cos_m = sub @ sub.T
    adj = cos_m >= cos_thresh
    visited = np.zeros(len(pos_idx), dtype=bool)
    comp_id = [-1] * len(pos_idx)
    cur = 0
    for i in range(len(pos_idx)):
        if visited[i]:
            continue
        stack = [i]
        visited[i] = True
        while stack:
            u = stack.pop()
            comp_id[u] = cur
            nbrs = np.flatnonzero(adj[u] & (~visited))
            for nb in nbrs:
                visited[nb] = True
                stack.append(int(nb))
        cur += 1
    return cur, comp_id


def _multimodal_covered_count(selected_top: np.ndarray, pos_idx: np.ndarray, comp_id: list[int]) -> int:
    if len(pos_idx) == 0:
        return 0
    top_set = set(np.asarray(selected_top, dtype=np.int64).tolist())
    covered = {comp_id[i] for i, p in enumerate(pos_idx) if int(p) in top_set}
    return len(covered)


def _evaluate_selection_methods(methods, transformed, base_r, tie, ctx, raw_dpp_stop_stats, method_acc, corpus, gold, sizes, bin_terms, n_gold, menu_best_r20):
    # 3. 7-method objective ablation across 3 representative spaces
    for sn in ("S_illum_sub", "S_expanded", "S_query_region"):
        zu = transformed[sn, "unit_norm"]
        for mname in methods:
            if mname == "rel_only":
                ord_m = rank_descending(base_r, tie)
            elif mname == "vol_only":
                ord_m = select_reg_logdet_sm(zu, np.ones_like(base_r), 50)["order"]
            elif mname == "reg_logdet":
                ord_m = select_reg_logdet_sm(zu, base_r, 50)["order"]
            elif mname == "raw_dpp":
                dpp_stop = select_raw_dpp(zu, base_r, 20, stop_on_nonpos=True, backfill=False)
                raw_dpp_stop_stats[f"{sn}_stoppedLen"].append(float(len(dpp_stop["selected"])))
                raw_dpp_stop_stats[f"{sn}_stoppedFlag"].append(float(dpp_stop["singularStopped"]))
                ord_m = select_raw_dpp(zu, base_r, 50, stop_on_nonpos=False, backfill=True)["order"]
            elif mname == "sep_rel_div":
                ord_m = select_sep_rel_div(zu, base_r, 50, theta=0.5, eps=1e-3)["order"]
            elif mname == "mmr":
                ord_m = select_mmr(zu, base_r, 50, theta=0.65)["order"]
            else:
                ord_m = ctx["baselines"]["multibeam_cover"]
            method_acc[sn, mname].add(corpus, evaluate_order(ord_m, gold, sizes, bin_terms))
            menu_best_r20 = max(menu_best_r20, float(gold[ord_m[:20]].any(axis=0).sum()) / n_gold)
    return menu_best_r20


def _evaluate_relevance_mappings(ctx, z_il, rel_names, map_names, rel_map_acc, corpus, gold, sizes, bin_terms, n_gold, menu_best_r20):
    for rn in rel_names:
        sc = ctx["rel_sources"][rn]
        for mn in map_names:
            if mn == "exp_temp_1":
                rv = map_relevance(sc, "exp_temp", temp=1.0)
            elif mn == "exp_temp_2":
                rv = map_relevance(sc, "exp_temp", temp=2.0)
            elif mn == "rank_power_2":
                rv = map_relevance(sc, "rank_power", temp=2.0)
            else:
                rv = map_relevance(sc, mn)
            res = select_reg_logdet_sm(z_il, rv, 50)
            rel_map_acc[rn, mn].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
            menu_best_r20 = max(menu_best_r20, float(gold[res["order"][:20]].any(axis=0).sum()) / n_gold)
    return menu_best_r20


def run_suite_d1() -> dict:
    """Suite D1: 6 spaces x 4 reprs, 5 relevance x mappings, 7 methods, stress test & SM vs Chol solver check."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    space_names = ("S_raw67", "S_illum_sub", "S_expanded", "S_innov_only", "S_multibeam", "S_query_region")
    repr_names = ("raw_01", "unit_norm", "centered", "orth_basis")
    rel_names = ("simplePool", "fixed67IDF", "inherit", "branchDistinct", "queryRegion")
    map_names = ("min_max_01", "exp_temp_1", "exp_temp_2", "softplus", "rank_power_2", "relu_shift")
    methods = ("rel_only", "vol_only", "reg_logdet", "raw_dpp", "sep_rel_div", "mmr", "multibeam_cover")

    space_repr_acc: dict[tuple[str, str], MetricAccumulator] = {
        (s, rp): MetricAccumulator() for s in space_names for rp in repr_names
    }
    space_repr_geom: dict[tuple[str, str], list[dict]] = {(s, rp): [] for s in space_names for rp in repr_names}

    rel_map_acc: dict[tuple[str, str], MetricAccumulator] = {
        (rn, mn): MetricAccumulator() for rn in rel_names for mn in map_names
    }

    method_acc: dict[tuple[str, str], MetricAccumulator] = {
        (s, m): MetricAccumulator() for s in ("S_illum_sub", "S_expanded", "S_query_region") for m in methods
    }
    oracle_menu_r20: list[float] = []
    oracle_true_ceiling: list[float] = []
    raw_dpp_stop_stats: dict[str, list[float]] = defaultdict(list)

    solver_stats: dict[str, list[float]] = defaultdict(list)
    stress_records: list[dict] = []

    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        content = store["content"]
        parts = store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item in store["items"]:
            row = item["row"]
            if (corpus, row["userId"], row["id"]) not in sample_ids:
                continue
            gold, sizes = item["gold"], item["sizes_row"]
            n_gold = max(1, gold.shape[1])
            ctx = _extract_item_context(item, store, content, parts)
            tie, bin_terms = ctx["tie"], ctx["bin_terms"]
            base_r = map_relevance(ctx["rel_sources"]["fixed67IDF"], "exp_temp", temp=1.0)

            menu_best_r20 = 0.0
            oracle_true_ceiling.append((float(exact_coverage(gold, 20)), float(n_gold)))

            # 1. 6 spaces x 4 representations (fixed reg_logdet + fixed67IDF exp_temp)
            transformed: dict[tuple[str, str], np.ndarray] = {}
            for sn in space_names:
                for rp in repr_names:
                    z = transform_space(ctx["spaces"][sn], rp)
                    transformed[sn, rp] = z
                    res = select_reg_logdet_sm(z, base_r, 50)
                    space_repr_acc[sn, rp].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                    space_repr_geom[sn, rp].append(set_geometry_stats(z, base_r, res["selected"][:20]))
                    r20 = float(gold[res["order"][:20]].any(axis=0).sum()) / n_gold
                    menu_best_r20 = max(menu_best_r20, r20)

            # 2. Relevance sources x non-negative mappings on S_illum_sub (unit_norm)
            z_il = transformed["S_illum_sub", "unit_norm"]
            menu_best_r20 = _evaluate_relevance_mappings(ctx, z_il, rel_names, map_names,
                                                          rel_map_acc, corpus, gold, sizes, bin_terms,
                                                          n_gold, menu_best_r20)

            menu_best_r20 = _evaluate_selection_methods(methods, transformed, base_r, tie, ctx,
                                                        raw_dpp_stop_stats, method_acc, corpus, gold,
                                                        sizes, bin_terms, n_gold, menu_best_r20)

            oracle_menu_r20.append(menu_best_r20)

            # 4. Solver parity, latency & peak memory comparison (S_expanded, d~85)
            z_exp = transformed["S_expanded", "unit_norm"]
            sm_res = select_reg_logdet_sm(z_exp, base_r, 20, track_memory=True)
            ch_res = select_reg_logdet_chol(z_exp, base_r, 20, track_memory=True)
            t_ex0 = perf_counter()
            f_exact = exact_reg_logdet(z_exp, base_r, sm_res["selected"])
            ex_ms = (perf_counter() - t_ex0) * 1000.0
            f_sm = float(np.sum(sm_res["gains"]))
            f_ch = float(np.sum(ch_res["gains"]))
            solver_stats["sm_ms"].append(sm_res["ms"])
            solver_stats["chol_ms"].append(ch_res["ms"])
            solver_stats["exact_single_eval_ms"].append(ex_ms)
            solver_stats["sm_peak_bytes"].append(float(sm_res["peakBytes"]))
            solver_stats["chol_peak_bytes"].append(float(ch_res["peakBytes"]))
            solver_stats["sm_err"].append(abs(f_sm - f_exact))
            solver_stats["chol_err"].append(abs(f_ch - f_exact))
            solver_stats["sm_vs_chol_match"].append(float(np.array_equal(sm_res["selected"], ch_res["selected"])))

            # 5. Linear redundancy + 10x scaling stress test on S_illum_sub
            raw_il = ctx["spaces"]["S_illum_sub"]
            if raw_il.shape[1] >= 2:
                # Duplicate columns + linear combination + 10x feature amplification
                extra_lc = (2.0 * raw_il[:, :1] - 0.5 * raw_il[:, 1:2]) * 10.0
                stress_mat = np.column_stack((raw_il, raw_il * 10.0, extra_lc))
                z_r01 = transform_space(raw_il, "raw_01")
                z_r01_st = transform_space(stress_mat, "raw_01")
                z_ob = transform_space(raw_il, "orth_basis")
                z_ob_st = transform_space(stress_mat, "orth_basis")
                sel_r01 = select_reg_logdet_sm(z_r01, base_r, 20)["selected"]
                sel_r01_st = select_reg_logdet_sm(z_r01_st, base_r, 20)["selected"]
                sel_ob = select_reg_logdet_sm(z_ob, base_r, 20)["selected"]
                sel_ob_st = select_reg_logdet_sm(z_ob_st, base_r, 20)["selected"]
                stress_records.append(
                    {
                        "raw01_top20_overlap": len(set(sel_r01) & set(sel_r01_st)) / 20.0,
                        "orthBasis_top20_overlap": len(set(sel_ob) & set(sel_ob_st)) / 20.0,
                        "raw01_logdet_shift": abs(
                            exact_reg_logdet(z_r01_st, base_r, sel_r01_st) - exact_reg_logdet(z_r01, base_r, sel_r01)
                        ),
                        "orthBasis_logdet_shift": abs(
                            exact_reg_logdet(z_ob_st, base_r, sel_ob_st) - exact_reg_logdet(z_ob, base_r, sel_ob)
                        ),
                    }
                )

    def _pack_acc(acc: MetricAccumulator) -> dict:
        m = acc.summarize()["macro"]
        return {k: m[k] for k in ("R@5", "R@10", "R@20", "R@50", "Any@20", "All@20", "char4096", "char16000", "redundancy@char4096") if k in m}

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "D1_ablation_solvers_and_stress_100_queries",
        "queries": len(oracle_menu_r20),
        "spaceReprMatrix": {
            f"{sn}/{rp}": {
                **_pack_acc(space_repr_acc[sn, rp]),
                "setGeom": {
                    gk: float(np.mean([r[gk] for r in space_repr_geom[sn, rp]])) for gk in space_repr_geom[sn, rp][0]
                },
            }
            for sn in space_names
            for rp in repr_names
        },
        "relevanceMappingMatrix": {
            f"{rn}/{mn}": _pack_acc(rel_map_acc[rn, mn]) for rn in rel_names for mn in map_names
        },
        "sevenMethodMatrix": {
            f"{sn}/{m}": _pack_acc(method_acc[sn, m])
            for sn in ("S_illum_sub", "S_expanded", "S_query_region")
            for m in methods
        },
        "rawDppTerminationStats": {k: float(np.mean(v)) for k, v in raw_dpp_stop_stats.items()},
        "oracleVsFixedHierarchy": {
            "fixedBestMethod_R20": max(_pack_acc(method_acc[sn, m])["R@20"] for sn in ("S_illum_sub", "S_expanded", "S_query_region") for m in methods),
            "finiteMenuPerQueryOracle_R20": float(np.mean(oracle_menu_r20)),
            "trueCandidatePoolCeiling_R20_macro": float(np.mean([h / g for h, g in oracle_true_ceiling])),
            "trueCandidatePoolCeiling_R20_micro": float(sum(h for h, _ in oracle_true_ceiling) / max(1.0, sum(g for _, g in oracle_true_ceiling))),
        },
        "solverComparison_S_expanded_k20": {
            "sm_ms_p50": float(np.percentile(solver_stats["sm_ms"], 50)),
            "sm_ms_p95": float(np.percentile(solver_stats["sm_ms"], 95)),
            "chol_ms_p50": float(np.percentile(solver_stats["chol_ms"], 50)),
            "chol_ms_p95": float(np.percentile(solver_stats["chol_ms"], 95)),
            "exact_single_eval_ms_mean": float(np.mean(solver_stats["exact_single_eval_ms"])),
            "sm_max_abs_err": float(np.max(solver_stats["sm_err"])),
            "chol_max_abs_err": float(np.max(solver_stats["chol_err"])),
            "sm_chol_exact_match_rate": float(np.mean(solver_stats["sm_vs_chol_match"])),
            "sm_peak_kib_mean": float(np.mean(solver_stats["sm_peak_bytes"]) / 1024.0),
            "chol_peak_kib_mean": float(np.mean(solver_stats["chol_peak_bytes"]) / 1024.0),
        },
        "stressTest_duplicateAnd10xScale": {
            k: float(np.mean([r[k] for r in stress_records])) for k in stress_records[0]
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_d1.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def _summarize_distractor_strata(strat_rows):
    strat_summary = {}
    for bucket, by_tag in strat_rows.items():
        strat_summary[bucket] = {"queries": len(next(iter(by_tag.values())))}
        for tag, rows in by_tag.items():
            mm_vals = [r["missedModeRec"] for r in rows if r["missedModeRec"] is not None]
            strat_summary[bucket][tag] = {
                "meanDeltaR20": float(np.mean([r["deltaR20"] for r in rows])),
                "meanGained": float(np.mean([r["gainedLabels"] for r in rows])),
                "meanLost": float(np.mean([r["lostLabels"] for r in rows])),
                "meanNet": float(np.mean([r["netLabels"] for r in rows])),
                "meanModesCovered": float(np.mean([r["modesCovered"] for r in rows])),
                "missedModeRecoveryRate": float(np.mean(mm_vals)) if mm_vals else None,
                "meanLowRelDistractorsEntered": float(np.mean([r["lowRelHighInnovDistractors"] for r in rows])),
            }
    return strat_summary


def _record_gold_geometry(space_names, ctx, gold, pos_idx, r_wt, gold_geom):
    # Gold geometry across all 6 spaces (strictly offline post-hoc analysis)
    comp_primary: list[int] = []
    modes_primary = 1
    for sn in space_names:
        zu = transform_space(ctx["spaces"][sn], "unit_norm")
        n_modes, comp_id = _gold_mode_components(zu, gold, cos_thresh=0.50)
        if sn == "S_illum_sub":
            modes_primary, comp_primary = n_modes, comp_id
        if len(pos_idx) >= 2 and zu.shape[1] > 0:
            sub = zu[pos_idx]
            cos_m = np.clip(sub @ sub.T, -1.0, 1.0)
            tri = cos_m[np.triu_indices(len(pos_idx), k=1)]
            angles = np.degrees(np.arccos(tri))
            dists = np.sqrt(np.maximum(0.0, 2.0 * (1.0 - tri)))
            g_stats = set_geometry_stats(zu, r_wt, pos_idx)
            gold_geom[sn].append(
                {
                    "meanAngleDeg": float(np.mean(angles)),
                    "maxAngleDeg": float(np.max(angles)),
                    "meanDist": float(np.mean(dists)),
                    "effRank": g_stats["effRank"],
                    "modeCount": float(n_modes),
                }
            )
        else:
            gold_geom[sn].append(
                {"meanAngleDeg": 0.0, "maxAngleDeg": 0.0, "meanDist": 0.0, "effRank": 1.0, "modeCount": 1.0}
            )
    return modes_primary, comp_primary


def run_suite_d2() -> dict:
    """Suite D2: Post-hoc multimodal evidence geometry, turnover, missed-mode recovery & distractor crowding."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    space_names = ("S_raw67", "S_illum_sub", "S_expanded", "S_innov_only", "S_multibeam", "S_query_region")

    gold_geom: dict[str, list[dict]] = {s: [] for s in space_names}
    strat_rows: dict[str, dict[str, list[dict]]] = {"unimodal": defaultdict(list), "multimodal": defaultdict(list)}
    corr_rows: list[dict] = []

    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        content = store["content"]
        parts = store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item in store["items"]:
            row = item["row"]
            if (corpus, row["userId"], row["id"]) not in sample_ids:
                continue
            gold = item["gold"]
            pos_idx = np.flatnonzero(gold.any(axis=1))
            if len(pos_idx) == 0:
                continue
            ctx = _extract_item_context(item, store, content, parts)
            tie = ctx["tie"]
            rel_sc = ctx["rel_sources"]["inherit"]
            r_wt = map_relevance(rel_sc, "exp_temp", temp=1.0)
            ord_base = rank_descending(rel_sc, tie)
            n_gold = gold.shape[1]

            modes_primary, comp_primary = _record_gold_geometry(space_names, ctx, gold, pos_idx, r_wt, gold_geom)

            bucket = "multimodal" if modes_primary >= 2 else "unimodal"
            zu_il = transform_space(ctx["spaces"]["S_illum_sub"], "unit_norm")
            zu_ex = transform_space(ctx["spaces"]["S_expanded"], "unit_norm")

            # Compute distraction & missed-mode recovery metrics on S_illum_sub & S_expanded
            base_top20 = ord_base[:20]
            base_r20 = float(gold[base_top20].any(axis=0).sum()) / n_gold
            base_ld = exact_reg_logdet(zu_il, r_wt, base_top20)
            base_modes = {comp_primary[i] for i, p in enumerate(pos_idx) if int(p) in set(base_top20.tolist())}

            # Low-relevance high-innovation threshold for distractor crowding diagnosis
            r_med = float(np.median(r_wt))
            innov_norms = np.linalg.norm(zu_il - (zu_il @ zu_il[base_top20].T @ zu_il[base_top20]) / max(1, zu_il.shape[1]), axis=1)
            innov_med = float(np.median(innov_norms))

            for tag, z_mat, algo in (
                ("reg_logdet_illum", zu_il, "reg_logdet"),
                ("reg_logdet_exp", zu_ex, "reg_logdet"),
                ("vol_only_illum", zu_il, "vol_only"),
                ("mmr_illum", zu_il, "mmr"),
                ("raw_dpp_illum", zu_il, "raw_dpp"),
            ):
                if algo == "reg_logdet":
                    res = select_reg_logdet_sm(z_mat, r_wt, 20)
                elif algo == "vol_only":
                    res = select_reg_logdet_sm(z_mat, np.ones_like(r_wt), 20)
                elif algo == "mmr":
                    res = select_mmr(z_mat, r_wt, 20, theta=0.65)
                else:
                    res = select_raw_dpp(z_mat, r_wt, 20, backfill=True)
                ord_new = res["order"]
                top20 = ord_new[:20]
                r20 = float(gold[top20].any(axis=0).sum()) / n_gold
                turn = evidence_turnover(ord_base, ord_new, gold, 20)

                # Missed gold mode recovery
                missed_modes = set(range(modes_primary)) - base_modes
                now_modes = {comp_primary[i] for i, p in enumerate(pos_idx) if int(p) in set(top20.tolist())}
                rec_missed = len(missed_modes & now_modes) / len(missed_modes) if missed_modes else None

                # Distractor crowding: non-gold newly entered with r < median(r) & high orthogonal distance
                entered = np.setdiff1d(top20, base_top20, assume_unique=True)
                is_non_gold = ~gold.any(axis=1)
                low_rel_distractors = int(np.sum(is_non_gold[entered] & (r_wt[entered] < r_med) & (innov_norms[entered] >= innov_med)))

                strat_rows[bucket][tag].append(
                    {
                        "deltaR20": r20 - base_r20,
                        "gainedLabels": float(turn["gainedLabels"]),
                        "lostLabels": float(turn["lostLabels"]),
                        "netLabels": float(turn["netLabels"]),
                        "modesCovered": float(len(now_modes)),
                        "missedModeRec": rec_missed,
                        "lowRelHighInnovDistractors": float(low_rel_distractors),
                    }
                )
                if tag == "reg_logdet_illum":
                    new_ld = exact_reg_logdet(zu_il, r_wt, top20)
                    corr_rows.append(
                        {"deltaLogDet": new_ld - base_ld, "deltaR20": r20 - base_r20, "deltaModes": float(len(now_modes) - len(base_modes))}
                    )

    geom_summary = {
        sn: {k: float(np.mean([r[k] for r in rows])) for k in rows[0]} for sn, rows in gold_geom.items()
    }
    strat_summary = _summarize_distractor_strata(strat_rows)

    d_ld = np.array([r["deltaLogDet"] for r in corr_rows])
    d_r20 = np.array([r["deltaR20"] for r in corr_rows])
    d_m = np.array([r["deltaModes"] for r in corr_rows])
    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "D2_multimodal_diagnosis_and_crowding_100_queries",
        "goldGeometryAcross6Spaces": geom_summary,
        "stratifiedUnimodalVsMultimodal": strat_summary,
        "volumeVsCoverageCorrelation": {
            "pearson_deltaLogDet_vs_deltaR20": float(pearsonr(d_ld, d_r20).statistic) if np.ptp(d_ld) else 0.0,
            "spearman_deltaLogDet_vs_deltaR20": float(spearmanr(d_ld, d_r20).statistic) if np.ptp(d_ld) else 0.0,
            "pearson_deltaLogDet_vs_deltaModes": float(pearsonr(d_ld, d_m).statistic) if np.ptp(d_ld) else 0.0,
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_d2.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def _eval_budget_picks(pick: np.ndarray, gold: np.ndarray, sizes: np.ndarray, bin_terms, cap: int) -> dict[str, float]:
    hit = int(gold[pick].any(axis=0).sum()) if len(pick) else 0
    rec = {
        "goldCount": float(gold.shape[1]),
        "hits": float(hit),
        "any": float(hit > 0),
        "all": float(hit == gold.shape[1]),
        "usedChars": float(sizes[pick].sum()) if len(pick) else 0.0,
        "count": float(len(pick)),
        "redundancy": mean_pairwise_jaccard(bin_terms, pick) if cap == 4096 else 0.0,
    }
    return rec


def _summarize_budget_recs(by_corpus: dict[str, list[dict]]) -> dict:
    per_c = {}
    all_r = []
    for c, recs in sorted(by_corpus.items()):
        all_r.extend(recs)
        tot_g = max(1.0, sum(r["goldCount"] for r in recs))
        nq = len(recs)
        per_c[c] = {
            "recall": float(sum(r["hits"] for r in recs) / tot_g),
            "anyHit": float(sum(r["any"] for r in recs) / nq),
            "allHit": float(sum(r["all"] for r in recs) / nq),
            "meanUsedChars": float(np.mean([r["usedChars"] for r in recs])),
            "meanCount": float(np.mean([r["count"] for r in recs])),
            "redundancy": float(np.mean([r["redundancy"] for r in recs])),
        }
    tot_all_g = max(1.0, sum(r["goldCount"] for r in all_r))
    micro = {
        "recall": float(sum(r["hits"] for r in all_r) / tot_all_g),
        "anyHit": float(sum(r["any"] for r in all_r) / len(all_r)),
        "allHit": float(sum(r["all"] for r in all_r) / len(all_r)),
        "meanUsedChars": float(np.mean([r["usedChars"] for r in all_r])),
    }
    macro = {k: float(np.mean([v[k] for v in per_c.values()])) for k in per_c[next(iter(per_c))]}
    return {"macro": macro, "micro": micro}


def _summarize_arm_acc(acc: MetricAccumulator) -> dict:
    s = acc.summarize()
    keys = ("R@5", "R@10", "R@20", "R@50", "R@100", "Any@20", "All@20", "char4096", "char16000", "redundancy@char4096")
    return {
        "macro": {k: s["macro"][k] for k in keys if k in s["macro"]},
        "micro": {k: s["micro"][k] for k in keys if k in s["micro"]},
    }


def _record_dpp_budgets(zu_illum, r_fixed, sizes, gold, bin_terms, corpus, time_logs, budget_logs):
    # Budget integration ablation: hard_greedy, per_char, rubber_band stop, rubber_band backfill
    for cap in CHAR_BUDGETS:
        for bmode, bf, label in (
            ("hard_greedy", False, "reg_hard_greedy"),
            ("per_char", False, "reg_per_char"),
            ("rubber_band", False, "reg_rb_stop"),
            ("rubber_band", True, "reg_rb_backfill"),
        ):
            bout = select_reg_logdet_budgeted(
                zu_illum, r_fixed, sizes, cap, mode=bmode, lam=0.5, potential_kind="quadratic", backfill=bf
            )
            time_logs[f"budget/{label}_char{cap}_ms"].append(float(bout["ms"]))
            budget_logs[label, cap][corpus].append(_eval_budget_picks(bout["chosen"], gold, sizes, bin_terms, cap))


def _record_dpp_baselines(ctx, gold, sizes, bin_terms, corpus, time_logs, accs):
    # Baselines (with standard multibeam budgeted packing)
    for bname, bord in ctx["baselines"].items():
        rec = evaluate_order(bord, gold, sizes, bin_terms)
        if bname == "multibeam_cover":
            for cap in CHAR_BUDGETS:
                t_mb = perf_counter()
                pick_mb = choose_bundle(ctx["demand"], ctx["fallback_ord"], sizes, limit=len(sizes), budget=cap, elastic=False)
                time_logs[f"multibeam_cover_char{cap}_ms"].append((perf_counter() - t_mb) * 1000.0)
                hit = int(gold[pick_mb].any(axis=0).sum()) if len(pick_mb) else 0
                rec[f"charHits@{cap}"] = float(hit)
                rec[f"charUsed@{cap}"] = float(sizes[pick_mb].sum()) if len(pick_mb) else 0.0
                if cap == 4096:
                    rec["redundancy@char4096"] = mean_pairwise_jaccard(bin_terms, pick_mb)
        accs[f"base/{bname}"].add(corpus, rec)


def _select_dpp_arm(algo, z_m, r_m, track_mem):
    if algo == "reg_logdet":
        res = select_reg_logdet_sm(z_m, r_m, 50, track_memory=track_mem)
    elif algo == "raw_dpp":
        res = select_raw_dpp(z_m, r_m, 50, stop_on_nonpos=False, backfill=True)
    elif algo == "sep_rel_div":
        res = select_sep_rel_div(z_m, r_m, 50, theta=0.5, eps=1e-3)
    else:
        res = select_mmr(z_m, r_m, 50, theta=0.65)
    return res

def _scaling_check(n_arr, d_arr, t_arr):
    return {
        "minN": int(n_arr.min()) if len(n_arr) else 0,
        "maxN": int(n_arr.max()) if len(n_arr) else 0,
        "pearson_ND_vs_ms": float(np.corrcoef(n_arr * d_arr, t_arr)[0, 1]) if len(n_arr) > 2 else 0.0,
        "pearson_N2D_vs_ms": float(np.corrcoef((n_arr ** 2) * d_arr, t_arr)[0, 1]) if len(n_arr) > 2 else 0.0,
    }


def _run_full_corpus(stores_iter, suite_name: str, out_file: str, protocol_tag: str, full_note: float) -> dict:
    t0 = perf_counter()
    accs: dict[str, MetricAccumulator] = defaultdict(MetricAccumulator)
    geom_logs: dict[str, list[dict]] = defaultdict(list)
    turnover_logs: dict[str, list[dict]] = defaultdict(list)
    time_logs: dict[str, list[float]] = defaultdict(list)
    mem_logs: dict[str, list[float]] = defaultdict(list)
    budget_logs: dict[tuple[str, int], dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))
    ceil_rows: list[dict] = []
    scaling_pts: list[tuple[int, int, float]] = []
    sample_mem_indices = set(range(0, 2650, 25))  # trace exact peak memory without slowing all 2,639 runs

    q_counter = 0
    for store in stores_iter:
        corpus = store["corpus"]
        store_content = store["content"]
        store_parts_shared = (
            None if store_content is None else store_parts(store["snapshot"], store_content, store["items"][0]["row"])
        )
        for item in store["items"]:
            c = store_content if store_parts_shared is not None else item["content"]
            p = store_parts_shared if store_parts_shared is not None else store_parts(item["snapshot"], c, item["row"])
            gold, sizes = item["gold"], item["sizes_row"]
            ctx = _extract_item_context(item, store, c, p)
            bin_terms = ctx["bin_terms"]
            ord_inherit = ctx["baselines"]["inherit"]
            ceil_rows.append(stage1_ceiling(gold, ctx["baselines"]["production"], pool_limit=100))

            _record_dpp_baselines(ctx, gold, sizes, bin_terms, corpus, time_logs, accs)

            r_fixed = map_relevance(ctx["rel_sources"]["fixed67IDF"], "exp_temp", temp=1.0)
            r_branch = map_relevance(ctx["rel_sources"]["branchDistinct"], "exp_temp", temp=1.0)
            zu_illum = transform_space(ctx["spaces"]["S_illum_sub"], "unit_norm")
            zu_exp = transform_space(ctx["spaces"]["S_expanded"], "unit_norm")
            zu_raw67 = transform_space(ctx["spaces"]["S_raw67"], "unit_norm")
            zu_qr = transform_space(ctx["spaces"]["S_query_region"], "unit_norm")
            pos_idx = np.flatnonzero(gold.any(axis=1))
            n_modes_tot, comp_id = _gold_mode_components(zu_illum, gold, cos_thresh=0.50)

            track_mem = q_counter in sample_mem_indices
            arm_configs = (
                ("dpp/illum_reg_logdet", zu_illum, r_fixed, "reg_logdet"),
                ("dpp/illum_branch_reg_logdet", zu_illum, r_branch, "reg_logdet"),
                ("dpp/expanded_reg_logdet", zu_exp, r_fixed, "reg_logdet"),
                ("dpp/raw67_reg_logdet", zu_raw67, r_fixed, "reg_logdet"),
                ("dpp/qr_reg_logdet", zu_qr, r_fixed, "reg_logdet"),
                ("dpp/illum_vol_only", zu_illum, np.ones_like(r_fixed), "reg_logdet"),
                ("dpp/illum_raw_dpp", zu_illum, r_fixed, "raw_dpp"),
                ("dpp/illum_sep_rel_div", zu_illum, r_fixed, "sep_rel_div"),
                ("dpp/illum_mmr", zu_illum, r_fixed, "mmr"),
            )

            for aname, z_m, r_m, algo in arm_configs:
                res = _select_dpp_arm(algo, z_m, r_m, track_mem)
                ord_a = res["order"]
                accs[aname].add(corpus, evaluate_order(ord_a, gold, sizes, bin_terms))
                time_logs[aname].append(float(res["ms"]))
                if track_mem and "peakBytes" in res and res["peakBytes"] > 0:
                    mem_logs[aname].append(float(res["peakBytes"]))

                top20 = ord_a[:20]
                g_stats = set_geometry_stats(zu_illum, r_fixed, top20)
                g_stats["multimodalCovered"] = float(_multimodal_covered_count(top20, pos_idx, comp_id))
                g_stats["multimodalTotal"] = float(n_modes_tot)
                geom_logs[aname].append(g_stats)
                turn = evidence_turnover(ord_inherit, ord_a, gold, 20)
                turnover_logs[aname].append({k: float(turn[k]) for k in ("gainedLabels", "lostLabels", "netLabels")})
                if aname == "dpp/expanded_reg_logdet":
                    scaling_pts.append((len(sizes), zu_exp.shape[1], float(res["ms"])))

            # Baseline set geometry for comparison
            for btag in ("production", "inherit", "branch/distinct", "multibeam_cover"):
                top_b = ctx["baselines"][btag][:20]
                gb = set_geometry_stats(zu_illum, r_fixed, top_b)
                gb["multimodalCovered"] = float(_multimodal_covered_count(top_b, pos_idx, comp_id))
                gb["multimodalTotal"] = float(n_modes_tot)
                geom_logs[f"base/{btag}"].append(gb)

            _record_dpp_budgets(zu_illum, r_fixed, sizes, gold, bin_terms, corpus, time_logs, budget_logs)

            q_counter += 1

    tot_gc = max(1.0, sum(r["goldCount"] for r in ceil_rows))
    n_arr = np.array([p[0] for p in scaling_pts], dtype=np.float64)
    d_arr = np.array([p[1] for p in scaling_pts], dtype=np.float64)
    t_arr = np.array([p[2] for p in scaling_pts], dtype=np.float64)

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": len(ceil_rows),
        "stage1PoolCeiling_top100": float(sum(r["poolCeilingHits"] for r in ceil_rows) / tot_gc),
        "fullCorpusCeiling_measured": float(sum(r["fullCeilingHits"] for r in ceil_rows) / tot_gc),
        "fullCorpusCeilingNote": full_note,
        "arms": {k: _summarize_arm_acc(v) for k, v in accs.items()},
        "setGeometryTop20": {
            k: {gk: float(np.mean([r[gk] for r in rows])) for gk in rows[0]} for k, rows in geom_logs.items()
        },
        "turnoverVsInherit": {
            k: {tk: float(np.mean([r[tk] for r in rows])) for tk in rows[0]} for k, rows in turnover_logs.items()
        },
        "budgetAblation": {
            f"{label}/char{cap}": _summarize_budget_recs(by_c) for (label, cap), by_c in budget_logs.items()
        },
        "latencyMs": {
            k: {"p50": float(np.percentile(v, 50)), "p95": float(np.percentile(v, 95)), "mean": float(np.mean(v))}
            for k, v in time_logs.items()
        },
        "peakMemoryKiB": {k: float(np.mean(v) / 1024.0) for k, v in mem_logs.items()},
        "scalingCheck_expanded_reg_logdet": _scaling_check(n_arr, d_arr, t_arr),
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / out_file).write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def run_suite_d3() -> dict:
    return _run_full_corpus(
        iter_english_stores(include_qkv=True),
        suite_name="D3_full_english_2639_queries",
        out_file="suite_d3.json",
        protocol_tag="FULL_ENGLISH_TRACE_EVALUATION",
        full_note=0.9558,
    )


def run_suite_d4() -> dict:
    return _run_full_corpus(
        iter_zh_stores(include_qkv=True),
        suite_name="D4_zh_628_queries_repeated_check",
        out_file="suite_d4.json",
        protocol_tag="REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
        full_note=0.7064,
    )


def run_suite_gamma() -> dict:
    """Suite Gamma: Continuous diversity-strength sweep F_gamma(S) across 100 stratified, 2639 EN, and 628 ZH."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    gammas_full = (1e-4, 0.01, 0.05, 0.1, 0.25, 1.0, 5.0)
    gammas_100 = (1e-4, 1e-3, 1e-2, 0.05, 0.1, 0.25, 0.5, 1.0, 5.0, 20.0)

    # Part A (100 stratified): unimodal vs multimodal trajectory + repr/mapping parity
    p100_acc: dict[tuple[str, str, str], MetricAccumulator] = defaultdict(MetricAccumulator)
    p100_strat: dict[tuple[str, str, str], list[float]] = defaultdict(list)
    p100_geom: dict[tuple[str, str, str], list[dict]] = defaultdict(list)

    # Part B (full EN + repeated ZH)
    def _run_corpus_sweep(stores_iter, is_en: bool) -> dict:
        acc: dict[tuple[str, str, str], MetricAccumulator] = defaultdict(MetricAccumulator)
        g_logs: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
        t_logs: dict[tuple[str, str, str], list[float]] = defaultdict(list)
        ad_vals: list[float] = []
        nq = 0
        for store in stores_iter:
            corpus = store["corpus"]
            sc = store["content"]
            sp_shared = None if sc is None else store_parts(store["snapshot"], sc, store["items"][0]["row"])
            for item in store["items"]:
                row = item["row"]
                c = sc if sp_shared is not None else item["content"]
                p = sp_shared if sp_shared is not None else store_parts(item["snapshot"], c, row)
                gold, sizes = item["gold"], item["sizes_row"]
                ctx = _extract_item_context(item, store, c, p)
                bin_terms = ctx["bin_terms"]
                tie = ctx["tie"]
                nq += 1

                zu_il = transform_space(ctx["spaces"]["S_illum_sub"], "unit_norm")
                zu_ex = transform_space(ctx["spaces"]["S_expanded"], "unit_norm")
                r_sp_mm = map_relevance(ctx["rel_sources"]["simplePool"], "min_max_01")
                r_fx_mm = map_relevance(ctx["rel_sources"]["fixed67IDF"], "min_max_01")
                r_fx_ex = map_relevance(ctx["rel_sources"]["fixed67IDF"], "exp_temp", temp=1.0)
                r_in_ex = map_relevance(ctx["rel_sources"]["inherit"], "exp_temp", temp=1.0)

                rel_cfgs = (
                    ("simplePool_mm", r_sp_mm),
                    ("fixed67_mm", r_fx_mm),
                    ("fixed67_exp", r_fx_ex),
                )
                g_ad_il = adaptive_gamma_from_dispersion(zu_il, r_sp_mm, top_k=20, gamma_min=0.01, gamma_max=0.50)
                ad_vals.append(g_ad_il)

                for rtag, rv in rel_cfgs:
                    ord_rel = rank_descending(rv, tie)
                    r_base_20 = float(gold[ord_rel[:20]].any(axis=0).sum()) / max(1, gold.shape[1])
                    for sn, zm in (("S_illum_sub", zu_il), ("S_expanded", zu_ex)):
                        g_ad = adaptive_gamma_from_dispersion(zm, rv, top_k=20, gamma_min=0.01, gamma_max=0.50)
                        for g_lbl, g_val in [(str(g), g) for g in gammas_full] + [("adaptive", g_ad)]:
                            out = select_reg_logdet_sm(zm, rv, 20, gamma=g_val, fallback_order=ord_rel)
                            acc[rtag, sn, g_lbl].add(corpus, evaluate_order(out["order"], gold, sizes, bin_terms))
                            gs = set_geometry_stats(zm, rv, out["selected"], gamma=g_val)
                            g_logs[rtag, sn, g_lbl].append({"effRank": gs["effRank"], "meanCos": gs["meanCos"]})
                            turn = evidence_turnover(ord_rel, out["order"], gold, 20)
                            t_logs[rtag, sn, g_lbl].append(float(turn["netLabels"]))

                if is_en and (corpus, row["userId"], row["id"]) in sample_ids and gold.any():
                    n_modes, _ = _gold_mode_components(zu_il, gold, cos_thresh=0.50)
                    bucket = "multimodal" if n_modes >= 2 else "unimodal"
                    n_g = max(1, gold.shape[1])
                    for rtag, rv in (("simplePool_mm", r_sp_mm), ("fixed67_exp", r_fx_ex), ("inherit_exp", r_in_ex)):
                        ord_rel = rank_descending(rv, tie)
                        r_b20 = float(gold[ord_rel[:20]].any(axis=0).sum()) / n_g
                        for sn, zm in (("S_illum_sub", zu_il), ("S_expanded", zu_ex)):
                            g_ad = adaptive_gamma_from_dispersion(zm, rv, top_k=20, gamma_min=0.01, gamma_max=0.50)
                            for g_lbl, g_val in [(str(g), g) for g in gammas_100] + [("adaptive", g_ad)]:
                                out = select_reg_logdet_sm(zm, rv, 20, gamma=g_val, fallback_order=ord_rel)
                                p100_acc[rtag, sn, g_lbl].add(corpus, evaluate_order(out["order"], gold, sizes, bin_terms))
                                r20_new = float(gold[out["order"][:20]].any(axis=0).sum()) / n_g
                                p100_strat[bucket, f"{rtag}/{sn}", g_lbl].append(r20_new - r_b20)
                                gs = set_geometry_stats(zm, rv, out["selected"], gamma=g_val)
                                p100_geom[rtag, sn, g_lbl].append({"effRank": gs["effRank"], "meanCos": gs["meanCos"]})

        summary = {}
        for (rtag, sn, g_lbl), a in acc.items():
            m = a.summarize()["macro"]
            gl = g_logs[rtag, sn, g_lbl]
            summary[f"{rtag}/{sn}/gamma={g_lbl}"] = {
                "R@5": m["R@5"],
                "R@20": m["R@20"],
                "Any@20": m["Any@20"],
                "All@20": m["All@20"],
                "char4096": m["char4096"],
                "char16000": m["char16000"],
                "effRank": float(np.mean([x["effRank"] for x in gl])),
                "meanCos": float(np.mean([x["meanCos"] for x in gl])),
                "netLabelsVsRelOnly": float(np.mean(t_logs[rtag, sn, g_lbl])),
            }
        return {"queries": nq, "adaptiveGammaMean": float(np.mean(ad_vals)), "curves": summary}

    en_res = _run_corpus_sweep(iter_english_stores(include_qkv=True), is_en=True)
    zh_res = _run_corpus_sweep(iter_zh_stores(include_qkv=True), is_en=False)

    part_a_curves = {}
    for (rtag, sn, g_lbl), a in p100_acc.items():
        m = a.summarize()["macro"]
        gl = p100_geom[rtag, sn, g_lbl]
        part_a_curves[f"{rtag}/{sn}/gamma={g_lbl}"] = {
            "R@5": m["R@5"],
            "R@20": m["R@20"],
            "char4096": m["char4096"],
            "effRank": float(np.mean([x["effRank"] for x in gl])),
            "meanCos": float(np.mean([x["meanCos"] for x in gl])),
            "unimodalDeltaR20": float(np.mean(p100_strat["unimodal", f"{rtag}/{sn}", g_lbl])),
            "multimodalDeltaR20": float(np.mean(p100_strat["multimodal", f"{rtag}/{sn}", g_lbl])),
        }

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "Gamma_continuous_diversity_transition",
        "stratified100_curvesAndModalSplit": part_a_curves,
        "fullEnglish2639": en_res,
        "zhRepeatedCheck628": {**zh_res, "protocolTag": "REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST"},
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_gamma.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "3", "4", "gamma", "all"), default="all")
    args = parser.parse_args()
    if args.suite == "gamma":
        sg = run_suite_gamma()
        print(f"[Suite Gamma] done in {sg['elapsedSec']:.1f}s")
        return
    if args.suite in ("1", "all"):
        d1 = run_suite_d1()
        print(f"[Suite D1] {d1['queries']} queries done in {d1['elapsedSec']:.1f}s")
    if args.suite in ("2", "all"):
        d2 = run_suite_d2()
        print(f"[Suite D2] diagnosis done in {d2['elapsedSec']:.1f}s")
    if args.suite in ("3", "all"):
        d3 = run_suite_d3()
        print(f"[Suite D3] {d3['queries']} EN queries done in {d3['elapsedSec']:.1f}s")
    if args.suite in ("4", "all"):
        d4 = run_suite_d4()
        print(f"[Suite D4] {d4['queries']} ZH repeated-check queries done in {d4['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
