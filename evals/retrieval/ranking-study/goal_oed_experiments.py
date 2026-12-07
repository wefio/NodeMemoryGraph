"""PR #222 Round 6 Experiments (Suites O1-O3): Goal-Oriented Optimal Experimental Design vs D/A/E/C Optimal."""
from __future__ import annotations

import argparse
from collections import defaultdict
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
from goal_oed import (
    build_target_factors,
    exact_a_opt,
    exact_c_opt,
    exact_goal_oed,
    select_oed,
    select_oed_budgeted,
)
from local_qkv_readout import beam_responses, choose_bundle, property_residual, response_correction
from local_qkv_readout_replay import K, paired_expansion
from query_innovation import evidence_turnover
from query_region import centered_target, project
from query_region_replay import inputs as qr_inputs
from residual_budget_selection import build_query_coverage
from set_volume_dpp import build_six_spaces, map_relevance, set_geometry_stats, transform_space
from set_volume_dpp_experiments import _gold_mode_components, _summarize_arm_acc, _summarize_budget_recs

SCRATCH_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\oed_study"
)


def _extract_oed_context(item: dict, store: dict, content, parts) -> dict:
    """Reuse exact frozen QKV expansion and build spaces, target ingredients, and baselines."""
    props, terms, idf = parts
    row, inv, ids = item["row"], item["inv"], item["ids"]
    sizes = item["sizes_row"]
    tie = np.argsort(ids)
    geometry: dict = {}

    fixed, pool, state, beams, ray, _, matrix, e, executor, _ = paired_expansion(
        item, store, content, props, projection=geometry
    )
    old = state.scores[:, state.selected]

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

    regions, _, _, _ = qr_inputs(item, content, parts, executor)
    values_qr = np.column_stack([reg.values for reg in regions.values()])
    masks_qr = np.column_stack([reg.observed for reg in regions.values()])
    mean_qr, centered_qr = centered_target(values_qr, masks_qr)
    old_qr = project(geometry["oldBasis"], centered_qr)
    exp_qr = old_qr + project(e, centered_qr)

    spaces = build_six_spaces(item, matrix, e, ray, state, exp_qr + mean_qr, beam_demand=demand)
    prod_ord = np.asarray(row["order"], dtype=np.int64)

    return {
        "tie": tie,
        "bin_terms": bin_terms,
        "spaces": spaces,
        "state": state,
        "utility": pool,
        "beams": beams,
        "demand": demand,
        "fallback_ord": fallback_ord,
        "rel_sources": {"simplePool": pool, "fixed67IDF": fixed, "inherit": old},
        "baselines": {
            "production": prod_ord,
            "simplePool": rank_descending(pool, tie),
            "fixed67IDF": rank_descending(fixed, tie),
            "inherit": rank_descending(old, tie),
            "multibeam_cover": multibeam_ord,
        },
    }


def _pack(acc: MetricAccumulator) -> dict:
    m = acc.summarize()["macro"]
    keys = ("R@5", "R@10", "R@20", "R@50", "Any@20", "All@20", "char4096", "char16000", "redundancy@char4096")
    return {k: m[k] for k in keys if k in m}


def _audit_oed_result(res, sn, rtag, crit, gold, n_g, bucket, r20_base, zm, rv, tf_ray, timings, peak_bytes, modal_deltas, num_errs):
    if sn == "S_expanded" and rtag == "simplePool":
        timings[crit].append(res["ms"])
        if res["peakBytes"] > 0:
            peak_bytes[crit].append(float(res["peakBytes"]))
        if gold.any():
            r20_c = float(gold[res["order"][:20]].any(axis=0).sum()) / n_g
            modal_deltas[bucket, crit].append(r20_c - r20_base)

    # Numerical drift verification on S_raw67 for A, C, Goal
    if sn == "S_raw67" and rtag == "simplePool" and crit in ("A", "C", "Goal"):
        if crit == "A":
            ex_val = exact_a_opt(zm, rv, res["selected"], gamma=0.25)
        elif crit == "C":
            ex_val = exact_c_opt(zm, rv, res["selected"], tf_ray["c_dom"], gamma=0.25)
        else:
            ex_val = exact_goal_oed(zm, rv, res["selected"], tf_ray["u_q"], gamma=0.25)
        num_errs[crit].append(abs(float(np.sum(res["gains"])) - ex_val))


def _evaluate_oed_criteria(criteria, spaces_to_test, ctx, r_sp, r_fx, tie, gold, sizes, bin_terms, corpus, n_g, bucket, wq_rank_by_bucket, crit_acc, timings, peak_bytes, modal_deltas, num_errs):
    # 1. All 6 OED criteria across 4 spaces & 2 relevance anchors at gamma=0.25
    for rtag, rv in (("simplePool", r_sp), ("fixed67", r_fx)):
        ord_rel = rank_descending(rv, tie)
        r20_base = float(gold[ord_rel[:20]].any(axis=0).sum()) / n_g
        for sn in spaces_to_test:
            zm = transform_space(ctx["spaces"][sn], "unit_norm")
            tf_ray = build_target_factors(zm, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], rv, "ray_softmax")
            if sn == "S_expanded" and rtag == "simplePool" and gold.any():
                wq_rank_by_bucket[bucket, "ray_softmax"].append(tf_ray["wqEffRank"])
                tf_bm = build_target_factors(zm, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], rv, "beam_softmax")
                wq_rank_by_bucket[bucket, "beam_softmax"].append(tf_bm["wqEffRank"])

            for crit in criteria:
                track_m = (sn == "S_expanded" and rtag == "simplePool")
                res = select_oed(
                    zm,
                    rv,
                    20,
                    crit,
                    gamma=0.25,
                    u_q=tf_ray["u_q"],
                    c_vec=tf_ray["c_dom"],
                    fallback_order=ord_rel,
                    track_memory=track_m,
                )
                crit_acc[rtag, sn, crit].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                _audit_oed_result(res, sn, rtag, crit, gold, n_g, bucket, r20_base, zm, rv,
                                  tf_ray, timings, peak_bytes, modal_deltas, num_errs)


def run_suite_o1() -> dict:
    """Suite O1: 100 stratified queries comparing D/A/E/C/Goal, W_Q builders, gamma, numerical error, and modal split."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    criteria = ("D", "A", "E_full", "E_sub", "C", "Goal")
    spaces_to_test = ("S_raw67", "S_expanded", "S_illum_sub", "S_query_region")
    wq_kinds = ("ray_softmax", "beam_softmax", "beam_uniform", "top_rel_cov")
    gammas = (0.05, 0.10, 0.25, 1.0, 5.0)

    crit_acc: dict[tuple[str, str, str], MetricAccumulator] = defaultdict(MetricAccumulator)
    wq_acc: dict[tuple[str, str], MetricAccumulator] = defaultdict(MetricAccumulator)
    gamma_acc: dict[tuple[str, float, str], MetricAccumulator] = defaultdict(MetricAccumulator)
    modal_deltas: dict[tuple[str, str], list[float]] = defaultdict(list)
    wq_rank_by_bucket: dict[tuple[str, str], list[float]] = defaultdict(list)

    num_errs: dict[str, list[float]] = defaultdict(list)
    timings: dict[str, list[float]] = defaultdict(list)
    peak_bytes: dict[str, list[float]] = defaultdict(list)

    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        content = store["content"]
        parts = store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item in store["items"]:
            row = item["row"]
            if (corpus, row["userId"], row["id"]) not in sample_ids:
                continue
            gold, sizes = item["gold"], item["sizes_row"]
            n_g = max(1, gold.shape[1])
            ctx = _extract_oed_context(item, store, content, parts)
            tie, bin_terms = ctx["tie"], ctx["bin_terms"]
            r_sp = map_relevance(ctx["rel_sources"]["simplePool"], "min_max_01")
            r_fx = map_relevance(ctx["rel_sources"]["fixed67IDF"], "min_max_01")

            zu_il = transform_space(ctx["spaces"]["S_illum_sub"], "unit_norm")
            n_modes, _ = _gold_mode_components(zu_il, gold, cos_thresh=0.50) if gold.any() else (0, [])
            bucket = "multimodal" if n_modes >= 2 else "unimodal"

            _evaluate_oed_criteria(criteria, spaces_to_test, ctx, r_sp, r_fx, tie, gold, sizes,
                                   bin_terms, corpus, n_g, bucket, wq_rank_by_bucket, crit_acc,
                                   timings, peak_bytes, modal_deltas, num_errs)

            # 2. Compare W_Q constructions & gamma sweep on S_expanded (simplePool)
            zm_ex = transform_space(ctx["spaces"]["S_expanded"], "unit_norm")
            ord_sp = rank_descending(r_sp, tie)
            for wk in wq_kinds:
                tf = build_target_factors(zm_ex, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, wk)
                for sn_tag, zm_use, tf_use in (
                    ("S_expanded", zm_ex, tf),
                    ("S_raw67", transform_space(ctx["spaces"]["S_raw67"], "unit_norm"), build_target_factors(transform_space(ctx["spaces"]["S_raw67"], "unit_norm"), ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, wk)),
                ):
                    res = select_oed(zm_use, r_sp, 20, "Goal", gamma=0.25, u_q=tf_use["u_q"], fallback_order=ord_sp)
                    wq_acc[sn_tag, wk].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))

            tf_ex_ray = build_target_factors(zm_ex, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, "ray_softmax")
            for gv in gammas:
                for crit in ("D", "A", "E_sub", "C", "Goal"):
                    res = select_oed(
                        zm_ex, r_sp, 20, crit, gamma=gv, u_q=tf_ex_ray["u_q"], c_vec=tf_ex_ray["c_dom"], fallback_order=ord_sp
                    )
                    gamma_acc["S_expanded", gv, crit].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "O1_oed_comparison_wq_builders_and_modal_split_100_queries",
        "queries": len(num_errs["Goal"]),
        "criteriaAcrossSpaces": {f"{rt}/{sn}/{cr}": _pack(a) for (rt, sn, cr), a in crit_acc.items()},
        "wqBuilderComparison": {f"{sn}/{wk}": _pack(a) for (sn, wk), a in wq_acc.items()},
        "gammaSweep_S_expanded_simplePool": {f"gamma={gv}/{cr}": _pack(a) for (_, gv, cr), a in gamma_acc.items()},
        "unimodalVsMultimodal_S_expanded": {
            f"{bk}/{cr}": float(np.mean(vals)) for (bk, cr), vals in modal_deltas.items()
        },
        "wqEffRankByModal": {
            f"{bk}/{wk}": float(np.mean(vals)) for (bk, wk), vals in wq_rank_by_bucket.items()
        },
        "numericalMaxAbsError_vs_inv": {k: float(np.max(v)) for k, v in num_errs.items()},
        "latencyMs_S_expanded_k20": {
            k: {"p50": float(np.percentile(v, 50)), "p95": float(np.percentile(v, 95))} for k, v in timings.items()
        },
        "peakMemoryKiB_S_expanded_k20": {k: float(np.mean(v) / 1024.0) for k, v in peak_bytes.items()},
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_o1.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def _run_oed_corpus(stores_iter, suite_name: str, out_file: str, protocol_tag: str, full_note: float) -> dict:
    t0 = perf_counter()
    accs: dict[str, MetricAccumulator] = defaultdict(MetricAccumulator)
    geom_logs: dict[str, list[dict]] = defaultdict(list)
    turnover_logs: dict[str, list[dict]] = defaultdict(list)
    time_logs: dict[str, list[float]] = defaultdict(list)
    mem_logs: dict[str, list[float]] = defaultdict(list)
    budget_logs: dict[tuple[str, int], dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))
    wq_eff_ranks: dict[str, list[float]] = defaultdict(list)
    ceil_rows: list[dict] = []
    sample_mem = set(range(0, 2650, 25))
    q_idx = 0

    for store in stores_iter:
        corpus = store["corpus"]
        sc = store["content"]
        sp_shared = None if sc is None else store_parts(store["snapshot"], sc, store["items"][0]["row"])
        for item in store["items"]:
            c = sc if sp_shared is not None else item["content"]
            p = sp_shared if sp_shared is not None else store_parts(item["snapshot"], c, item["row"])
            gold, sizes = item["gold"], item["sizes_row"]
            ctx = _extract_oed_context(item, store, c, p)
            bin_terms = ctx["bin_terms"]
            ord_inherit = ctx["baselines"]["inherit"]
            ceil_rows.append(stage1_ceiling(gold, ctx["baselines"]["production"], pool_limit=100))

            for bname, bord in ctx["baselines"].items():
                rec = evaluate_order(bord, gold, sizes, bin_terms)
                if bname == "multibeam_cover":
                    for cap in CHAR_BUDGETS:
                        pick_mb = choose_bundle(ctx["demand"], ctx["fallback_ord"], sizes, limit=len(sizes), budget=cap, elastic=False)
                        hit = int(gold[pick_mb].any(axis=0).sum()) if len(pick_mb) else 0
                        rec[f"charHits@{cap}"] = float(hit)
                        rec[f"charUsed@{cap}"] = float(sizes[pick_mb].sum()) if len(pick_mb) else 0.0
                        if cap == 4096:
                            rec["redundancy@char4096"] = mean_pairwise_jaccard(bin_terms, pick_mb)
                accs[f"base/{bname}"].add(corpus, rec)

            r_sp = map_relevance(ctx["rel_sources"]["simplePool"], "min_max_01")
            r_fx = map_relevance(ctx["rel_sources"]["fixed67IDF"], "min_max_01")
            ord_sp = ctx["baselines"]["simplePool"]
            ord_fx = ctx["baselines"]["fixed67IDF"]

            zu_exp = transform_space(ctx["spaces"]["S_expanded"], "unit_norm")
            zu_raw67 = transform_space(ctx["spaces"]["S_raw67"], "unit_norm")
            zu_il = transform_space(ctx["spaces"]["S_illum_sub"], "unit_norm")

            tf_exp_ray = build_target_factors(zu_exp, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, "ray_softmax")
            tf_exp_bm = build_target_factors(zu_exp, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, "beam_softmax")
            tf_raw_ray = build_target_factors(zu_raw67, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_fx, "ray_softmax")
            tf_il_ray = build_target_factors(zu_il, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_fx, "ray_softmax")

            wq_eff_ranks["exp_ray_softmax"].append(tf_exp_ray["wqEffRank"])
            wq_eff_ranks["exp_beam_softmax"].append(tf_exp_bm["wqEffRank"])
            wq_eff_ranks["raw67_ray_softmax"].append(tf_raw_ray["wqEffRank"])

            track_m = q_idx in sample_mem
            arm_defs = (
                ("oed/sp_exp_D_g025", zu_exp, r_sp, "D", 0.25, tf_exp_ray, ord_sp),
                ("oed/sp_exp_A_g025", zu_exp, r_sp, "A", 0.25, tf_exp_ray, ord_sp),
                ("oed/sp_exp_Esub_g025", zu_exp, r_sp, "E_sub", 0.25, tf_exp_ray, ord_sp),
                ("oed/sp_exp_C_g025", zu_exp, r_sp, "C", 0.25, tf_exp_ray, ord_sp),
                ("oed/sp_exp_Goal_ray_g025", zu_exp, r_sp, "Goal", 0.25, tf_exp_ray, ord_sp),
                ("oed/sp_exp_Goal_beam_g025", zu_exp, r_sp, "Goal", 0.25, tf_exp_bm, ord_sp),
                ("oed/sp_exp_Goal_ray_g100", zu_exp, r_sp, "Goal", 1.0, tf_exp_ray, ord_sp),
                ("oed/fx_raw67_D_g025", zu_raw67, r_fx, "D", 0.25, tf_raw_ray, ord_fx),
                ("oed/fx_raw67_Goal_ray_g025", zu_raw67, r_fx, "Goal", 0.25, tf_raw_ray, ord_fx),
                ("oed/fx_illum_Goal_ray_g025", zu_il, r_fx, "Goal", 0.25, tf_il_ray, ord_fx),
            )

            for aname, zm, rv, crit, gv, tf, fb in arm_defs:
                res = select_oed(
                    zm,
                    rv,
                    20,
                    crit,
                    gamma=gv,
                    u_q=tf["u_q"],
                    c_vec=tf["c_dom"],
                    fallback_order=fb,
                    track_memory=track_m,
                )
                accs[aname].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                time_logs[aname].append(float(res["ms"]))
                if track_m and res["peakBytes"] > 0:
                    mem_logs[aname].append(float(res["peakBytes"]))

                gs = set_geometry_stats(zm, rv, res["selected"], gamma=gv)
                geom_logs[aname].append({"effRank": gs["effRank"], "meanCos": gs["meanCos"], "meanRel": gs["meanRel"]})
                # Turnover against own anchor relevance ordering + inherit baseline
                t_rel = evidence_turnover(fb, res["order"], gold, 20)
                t_inh = evidence_turnover(ord_inherit, res["order"], gold, 20)
                turnover_logs[aname].append(
                    {
                        "netVsAnchor": float(t_rel["netLabels"]),
                        "gainedVsAnchor": float(t_rel["gainedLabels"]),
                        "lostVsAnchor": float(t_rel["lostLabels"]),
                        "netVsInherit": float(t_inh["netLabels"]),
                    }
                )

            # Budget integration comparison: Goal-OED vs D-optimal on S_expanded (simplePool, gamma=0.25)
            for cap in CHAR_BUDGETS:
                for crit, lbl_pref in (("Goal", "Goal"), ("D", "D")):
                    for bmode, bf, mtag in (
                        ("hard_greedy", False, "hard_greedy"),
                        ("per_char", False, "per_char"),
                        ("rubber_band", False, "rb_stop"),
                        ("rubber_band", True, "rb_backfill"),
                    ):
                        bout = select_oed_budgeted(
                            zu_exp,
                            r_sp,
                            sizes,
                            cap,
                            crit,
                            gamma=0.25,
                            u_q=tf_exp_ray["u_q"],
                            mode=bmode,
                            lam=0.5,
                            backfill=bf,
                        )
                        hit = int(gold[bout["chosen"]].any(axis=0).sum()) if len(bout["chosen"]) else 0
                        budget_logs[f"{lbl_pref}_{mtag}", cap][corpus].append(
                            {
                                "goldCount": float(gold.shape[1]),
                                "hits": float(hit),
                                "any": float(hit > 0),
                                "all": float(hit == gold.shape[1]),
                                "usedChars": float(bout["usedChars"]),
                                "count": float(len(bout["chosen"])),
                                "redundancy": mean_pairwise_jaccard(bin_terms, bout["chosen"]) if cap == 4096 else 0.0,
                            }
                        )
            q_idx += 1

    tot_gc = max(1.0, sum(r["goldCount"] for r in ceil_rows))
    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": len(ceil_rows),
        "stage1PoolCeiling_top100": float(sum(r["poolCeilingHits"] for r in ceil_rows) / tot_gc),
        "fullCorpusCeiling_measured": float(sum(r["fullCeilingHits"] for r in ceil_rows) / tot_gc),
        "fullCorpusCeilingNote": full_note,
        "wqEffRankMean": {k: float(np.mean(v)) for k, v in wq_eff_ranks.items()},
        "arms": {k: _summarize_arm_acc(v) for k, v in accs.items()},
        "setGeometryTop20": {k: {gk: float(np.mean([r[gk] for r in rows])) for gk in rows[0]} for k, rows in geom_logs.items()},
        "turnover": {k: {tk: float(np.mean([r[tk] for r in rows])) for tk in rows[0]} for k, rows in turnover_logs.items()},
        "budgetComparison": {f"{lbl}/char{cap}": _summarize_budget_recs(by_c) for (lbl, cap), by_c in budget_logs.items()},
        "latencyMs": {
            k: {"p50": float(np.percentile(v, 50)), "p95": float(np.percentile(v, 95))} for k, v in time_logs.items()
        },
        "peakMemoryKiB": {k: float(np.mean(v) / 1024.0) for k, v in mem_logs.items()},
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / out_file).write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def run_suite_o2() -> dict:
    return _run_oed_corpus(
        iter_english_stores(include_qkv=True),
        suite_name="O2_full_english_2639_queries",
        out_file="suite_o2.json",
        protocol_tag="FULL_ENGLISH_TRACE_EVALUATION",
        full_note=0.9558,
    )


def run_suite_o3() -> dict:
    return _run_oed_corpus(
        iter_zh_stores(include_qkv=True),
        suite_name="O3_zh_628_queries_repeated_check",
        out_file="suite_o3.json",
        protocol_tag="REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
        full_note=0.7064,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "3", "all"), default="all")
    args = parser.parse_args()
    if args.suite in ("1", "all"):
        o1 = run_suite_o1()
        print(f"[Suite O1] {o1['queries']} queries done in {o1['elapsedSec']:.1f}s")
    if args.suite in ("2", "all"):
        o2 = run_suite_o2()
        print(f"[Suite O2] {o2['queries']} EN queries done in {o2['elapsedSec']:.1f}s")
    if args.suite in ("3", "all"):
        o3 = run_suite_o3()
        print(f"[Suite O3] {o3['queries']} ZH repeated-check queries done in {o3['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
