"""PR #222 Round 7 Experiments (Suites E1-E3): Expected Recall vs Information Matrix (D/A/Goal-OED)."""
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
from expected_recall import (
    build_evidence_needs,
    exact_expected_recall,
    select_expected_recall,
    select_expected_recall_budgeted,
)
from goal_oed import build_target_factors, select_oed, select_oed_budgeted
from local_qkv_readout import beam_responses, choose_bundle, property_residual, response_correction
from local_qkv_readout_replay import K, paired_expansion
from query_innovation import evidence_turnover
from query_region import centered_target, project
from query_region_replay import inputs as qr_inputs
from residual_budget_selection import build_query_coverage
from set_volume_dpp import build_six_spaces, map_relevance, transform_space
from set_volume_dpp_experiments import _gold_mode_components, _summarize_arm_acc, _summarize_budget_recs

SCRATCH_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\er_study"
)


def _extract_er_context(item: dict, store: dict, content, parts) -> dict:
    """Reuse exact frozen QKV expansion and build spaces, cov/qw, qr_view, target factors, and baselines."""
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
    qr_view = exp_qr + mean_qr

    spaces = build_six_spaces(item, matrix, e, ray, state, qr_view, beam_demand=demand)
    prod_ord = np.asarray(row["order"], dtype=np.int64)

    return {
        "tie": tie,
        "bin_terms": bin_terms,
        "cov": cov,
        "qw": qw,
        "state": state,
        "utility": pool,
        "beams": beams,
        "demand": demand,
        "fallback_ord": fallback_ord,
        "regions": regions,
        "qr_view": qr_view,
        "spaces": spaces,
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


def run_suite_e1() -> dict:
    """Suite E1: 100 stratified queries comparing 5 ER need builders x alpha vs OED (D/A/Goal) and modal split."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    need_kinds = ("terms", "rays", "query_region", "hybrid", "hybrid_pure")
    alphas = (0.01, 0.25, 0.50, 0.80, 1.00)

    er_acc: dict[tuple[str, str, float], MetricAccumulator] = defaultdict(MetricAccumulator)
    oed_acc: dict[tuple[str, str], MetricAccumulator] = defaultdict(MetricAccumulator)
    modal_deltas: dict[tuple[str, str], list[float]] = defaultdict(list)
    num_errs: dict[str, list[float]] = defaultdict(list)
    timings: dict[str, list[float]] = defaultdict(list)
    peak_mem: dict[str, list[float]] = defaultdict(list)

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
            ctx = _extract_er_context(item, store, content, parts)
            tie, bin_terms = ctx["tie"], ctx["bin_terms"]
            r_sp = map_relevance(ctx["rel_sources"]["simplePool"], "min_max_01")
            r_fx = map_relevance(ctx["rel_sources"]["fixed67IDF"], "min_max_01")

            zu_il = transform_space(ctx["spaces"]["S_illum_sub"], "unit_norm")
            zu_ex = transform_space(ctx["spaces"]["S_expanded"], "unit_norm")
            n_modes, _ = _gold_mode_components(zu_il, gold, cos_thresh=0.50) if gold.any() else (0, [])
            bucket = "multimodal" if n_modes >= 2 else "unimodal"

            # 1. Expected Recall grid over builders x alpha on both relevance anchors
            for rtag, rv in (("simplePool", r_sp), ("fixed67", r_fx)):
                ord_rel = rank_descending(rv, tie)
                r20_b = float(gold[ord_rel[:20]].any(axis=0).sum()) / n_g
                for nk in need_kinds:
                    a_mat, p_vec = build_evidence_needs(
                        ctx["cov"], ctx["qw"], ctx["state"], ctx["utility"], ctx["regions"], ctx["qr_view"], rv, kind=nk
                    )
                    for alp in alphas:
                        track_m = (rtag == "simplePool" and alp == 0.50)
                        res = select_expected_recall(
                            a_mat, p_vec, 20, alpha=alp, fallback_order=ord_rel, track_memory=track_m
                        )
                        er_acc[rtag, nk, alp].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                        if rtag == "simplePool" and alp == 0.50:
                            timings[f"ER/{nk}"].append(res["ms"])
                            if res["peakBytes"] > 0:
                                peak_mem[f"ER/{nk}"].append(float(res["peakBytes"]))
                            ex_v = exact_expected_recall(a_mat, p_vec, res["selected"], alpha=alp)
                            num_errs[f"ER/{nk}"].append(abs(float(np.sum(res["gains"])) - ex_v))
                            if gold.any():
                                r20_new = float(gold[res["order"][:20]].any(axis=0).sum()) / n_g
                                modal_deltas[bucket, f"ER/{nk}_a050"].append(r20_new - r20_b)

            # 2. Head-to-head Information Matrix OED baselines on S_expanded (simplePool, gamma=0.25)
            ord_sp = rank_descending(r_sp, tie)
            r20_sp = float(gold[ord_sp[:20]].any(axis=0).sum()) / n_g
            tf_beam = build_target_factors(zu_ex, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, "beam_softmax")
            for crit, tag in (("D", "OED/D"), ("A", "OED/A"), ("Goal", "OED/Goal_beam")):
                res = select_oed(zu_ex, r_sp, 20, crit, gamma=0.25, u_q=tf_beam["u_q"], fallback_order=ord_sp, track_memory=True)
                oed_acc["simplePool", tag].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                timings[tag].append(res["ms"])
                if res["peakBytes"] > 0:
                    peak_mem[tag].append(float(res["peakBytes"]))
                if gold.any():
                    r20_o = float(gold[res["order"][:20]].any(axis=0).sum()) / n_g
                    modal_deltas[bucket, tag].append(r20_o - r20_sp)

    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": "E1_expected_recall_vs_oed_100_queries",
        "queries": len(num_errs["ER/hybrid"]),
        "erGrid": {f"{rt}/{nk}/a={alp}": _pack(a) for (rt, nk, alp), a in er_acc.items()},
        "oedRefs_S_expanded_g025": {f"{rt}/{tg}": _pack(a) for (rt, tg), a in oed_acc.items()},
        "unimodalVsMultimodal_simplePool_dR20": {f"{bk}/{tg}": float(np.mean(v)) for (bk, tg), v in modal_deltas.items()},
        "numericalMaxAbsError": {k: float(np.max(v)) for k, v in num_errs.items()},
        "latencyMs_k20": {k: {"p50": float(np.percentile(v, 50)), "p95": float(np.percentile(v, 95))} for k, v in timings.items()},
        "peakMemoryKiB_k20": {k: float(np.mean(v) / 1024.0) for k, v in peak_mem.items()},
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "suite_e1.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    return out


def _run_er_corpus(stores_iter, suite_name: str, out_file: str, protocol_tag: str, full_note: float) -> dict:
    t0 = perf_counter()
    accs: dict[str, MetricAccumulator] = defaultdict(MetricAccumulator)
    turnover_logs: dict[str, list[dict]] = defaultdict(list)
    time_logs: dict[str, list[float]] = defaultdict(list)
    mem_logs: dict[str, list[float]] = defaultdict(list)
    budget_logs: dict[tuple[str, int], dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))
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
            ctx = _extract_er_context(item, store, c, p)
            bin_terms = ctx["bin_terms"]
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
            tf_beam_sp = build_target_factors(zu_exp, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_sp, "beam_softmax")
            tf_beam_fx = build_target_factors(zu_exp, ctx["state"], ctx["utility"], ctx["beams"], ctx["demand"], r_fx, "beam_softmax")

            track_m = q_idx in sample_mem

            # 1. Expected Recall arms anchored on simplePool and fixed67IDF
            er_specs = []
            for rtag, rv, fb in (("sp", r_sp, ord_sp), ("fx", r_fx, ord_fx)):
                for nk, alp in (("terms", 0.50), ("rays", 0.50), ("query_region", 0.50), ("hybrid", 0.50), ("hybrid", 0.80)):
                    a_m, p_v = build_evidence_needs(
                        ctx["cov"], ctx["qw"], ctx["state"], ctx["utility"], ctx["regions"], ctx["qr_view"], rv, kind=nk
                    )
                    er_specs.append((f"er/{rtag}_{nk}_a{int(alp*100)}", a_m, p_v, alp, fb))
            # Pure ungated control (r_anchor unused)
            a_pure, p_pure = build_evidence_needs(
                ctx["cov"], ctx["qw"], ctx["state"], ctx["utility"], ctx["regions"], ctx["qr_view"], r_sp, kind="hybrid_pure"
            )
            er_specs.append(("er/ungated_hybrid_pure_a50", a_pure, p_pure, 0.50, ord_sp))

            for aname, a_m, p_v, alp, fb in er_specs:
                res = select_expected_recall(a_m, p_v, 20, alpha=alp, fallback_order=fb, track_memory=track_m)
                accs[aname].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                time_logs[aname].append(float(res["ms"]))
                if track_m and res["peakBytes"] > 0:
                    mem_logs[aname].append(float(res["peakBytes"]))
                t_rel = evidence_turnover(fb, res["order"], gold, 20)
                turnover_logs[aname].append(
                    {"netVsAnchor": float(t_rel["netLabels"]), "gained": float(t_rel["gainedLabels"]), "lost": float(t_rel["lostLabels"])}
                )

            # 2. Information Matrix head-to-head OED references (S_expanded, gamma=0.25)
            oed_refs = (
                ("oed/sp_D_g025", r_sp, "D", tf_beam_sp, ord_sp),
                ("oed/sp_Goal_beam_g025", r_sp, "Goal", tf_beam_sp, ord_sp),
                ("oed/fx_D_g025", r_fx, "D", tf_beam_fx, ord_fx),
                ("oed/fx_Goal_beam_g025", r_fx, "Goal", tf_beam_fx, ord_fx),
            )
            for aname, rv, crit, tf, fb in oed_refs:
                res = select_oed(zu_exp, rv, 20, crit, gamma=0.25, u_q=tf["u_q"], fallback_order=fb, track_memory=track_m)
                accs[aname].add(corpus, evaluate_order(res["order"], gold, sizes, bin_terms))
                time_logs[aname].append(float(res["ms"]))
                if track_m and res["peakBytes"] > 0:
                    mem_logs[aname].append(float(res["peakBytes"]))
                t_rel = evidence_turnover(fb, res["order"], gold, 20)
                turnover_logs[aname].append(
                    {"netVsAnchor": float(t_rel["netLabels"]), "gained": float(t_rel["gainedLabels"]), "lost": float(t_rel["lostLabels"])}
                )

            # 3. Character budget head-to-head: ER[hybrid] vs D-optimal vs Goal-OED (anchored on simplePool)
            a_hyb_sp, p_hyb_sp = build_evidence_needs(
                ctx["cov"], ctx["qw"], ctx["state"], ctx["utility"], ctx["regions"], ctx["qr_view"], r_sp, kind="hybrid"
            )
            for cap in CHAR_BUDGETS:
                for bmode, bf, mtag in (
                    ("hard_greedy", False, "hard_greedy"),
                    ("per_char", False, "per_char"),
                    ("rubber_band", False, "rb_stop"),
                    ("rubber_band", True, "rb_backfill"),
                ):
                    b_er = select_expected_recall_budgeted(
                        a_hyb_sp, p_hyb_sp, r_sp, sizes, cap, alpha=0.50, mode=bmode, lam=0.5, backfill=bf
                    )
                    hit_e = int(gold[b_er["chosen"]].any(axis=0).sum()) if len(b_er["chosen"]) else 0
                    budget_logs[f"ER_hybrid_{mtag}", cap][corpus].append(
                        {
                            "goldCount": float(gold.shape[1]),
                            "hits": float(hit_e),
                            "any": float(hit_e > 0),
                            "all": float(hit_e == gold.shape[1]),
                            "usedChars": float(b_er["usedChars"]),
                            "count": float(len(b_er["chosen"])),
                            "redundancy": mean_pairwise_jaccard(bin_terms, b_er["chosen"]) if cap == 4096 else 0.0,
                        }
                    )
                    for crit, lpref in (("D", "D_oed"), ("Goal", "Goal_oed")):
                        b_o = select_oed_budgeted(
                            zu_exp, r_sp, sizes, cap, crit, gamma=0.25, u_q=tf_beam_sp["u_q"], mode=bmode, lam=0.5, backfill=bf
                        )
                        hit_o = int(gold[b_o["chosen"]].any(axis=0).sum()) if len(b_o["chosen"]) else 0
                        budget_logs[f"{lpref}_{mtag}", cap][corpus].append(
                            {
                                "goldCount": float(gold.shape[1]),
                                "hits": float(hit_o),
                                "any": float(hit_o > 0),
                                "all": float(hit_o == gold.shape[1]),
                                "usedChars": float(b_o["usedChars"]),
                                "count": float(len(b_o["chosen"])),
                                "redundancy": mean_pairwise_jaccard(bin_terms, b_o["chosen"]) if cap == 4096 else 0.0,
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
        "arms": {k: _summarize_arm_acc(v) for k, v in accs.items()},
        "turnoverVsAnchor": {k: {tk: float(np.mean([r[tk] for r in rows])) for tk in rows[0]} for k, rows in turnover_logs.items()},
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


def run_suite_e2() -> dict:
    return _run_er_corpus(
        iter_english_stores(include_qkv=True),
        suite_name="E2_full_english_2639_queries",
        out_file="suite_e2.json",
        protocol_tag="FULL_ENGLISH_TRACE_EVALUATION",
        full_note=0.9558,
    )


def run_suite_e3() -> dict:
    return _run_er_corpus(
        iter_zh_stores(include_qkv=True),
        suite_name="E3_zh_628_queries_repeated_check",
        out_file="suite_e3.json",
        protocol_tag="REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
        full_note=0.7064,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "3", "all"), default="all")
    args = parser.parse_args()
    if args.suite in ("1", "all"):
        e1 = run_suite_e1()
        print(f"[Suite E1] {e1['queries']} queries done in {e1['elapsedSec']:.1f}s")
    if args.suite in ("2", "all"):
        e2 = run_suite_e2()
        print(f"[Suite E2] {e2['queries']} EN queries done in {e2['elapsedSec']:.1f}s")
    if args.suite in ("3", "all"):
        e3 = run_suite_e3()
        print(f"[Suite E3] {e3['queries']} ZH repeated-check queries done in {e3['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
