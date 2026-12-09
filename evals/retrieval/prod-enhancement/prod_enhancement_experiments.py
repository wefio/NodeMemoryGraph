"""PR #223 Suites P1 (100 EN), P2 (2639 EN), & P3 (628 ZH repeated check) experiments."""
from __future__ import annotations

import os

for _env_k in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_env_k, "1")

import argparse
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter
import tracemalloc

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import prod_anchors  # noqa: E402,F401  (initializes ranking-study & scorecard-study sys.path)
from brightness_graph_replay import store_parts
from common import (
    EN_CONTENT,
    EN_FROZEN,
    EN_TRACE,
    iter_english_stores,
    iter_zh_stores,
    rank_descending,
    stage1_ceiling,
    stratified_sample_ids,
)
from enhancement_operators import (
    apply_scalar_delta_order,
    build_feature_contexts,
    run_fair_budget_isolation,
    run_set_and_oed_arms,
)
from goal_oed import build_target_factors, select_oed
from incremental_space import (
    analyze_spaces_around_prod,
    local_weight_search_oracle,
    prod_driven_illumination_and_k_modes,
    solve_additive_coverage_mip,
)
from local_qkv_readout_replay import paired_expansion
from prod_anchors import (
    PairedStatsAccumulator,
    evaluate_order_full,
    orthonormal_basis_with_rank,
    precompute_anchor_stats,
    production_scalar_anchor,
    replay_production_ksensitive,
)
from qkv_factor_replay import character_selection
from query_region_replay import projections
from residual_budget_selection import build_query_coverage
from set_volume_dpp import map_relevance, transform_space

OUT_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375\scratch\pr223_study"
)

SCALAR_OPS_221 = ("low_rank_mix", "ortho_basis_search", "rank_norm", "offset_resp")
SCALAR_OPS_222 = ("forward_B", "reverse_B", "bidir_B", "K_expand", "query_residual", "local_id", "query_region", "multidir")
INTERACTION_PAIRS = (
    ("ortho_basis_search", "bidir_B"),
    ("algebraic_basis", "K_expand"),
    ("s_prod_residual", "reverse_B"),
    ("K_expand", "Goal_OED"),
    ("Goal_OED", "rubber_band"),
    ("multidir", "query_region"),
)


def _k_expand_oed_interaction_orders(
    s_eff: np.ndarray,
    delta_k: np.ndarray,
    z_fixed: np.ndarray,
    u_q: np.ndarray,
    k_limit: int,
    tie_order: np.ndarray,
    fallback_order: np.ndarray,
    *,
    gamma: float = 0.25,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return X-only, Y-only, XY orders under a fixed-space OED interaction."""
    r_prod = map_relevance(s_eff, "exp_temp", temp=1.0)
    r_k = map_relevance(s_eff + delta_k, "exp_temp", temp=1.0)
    x_order = rank_descending(s_eff + delta_k, tie_order=tie_order)
    y_order = select_oed(z_fixed, r_prod, k_limit, criterion="Goal", u_q=u_q, gamma=gamma, fallback_order=fallback_order)["order"]
    xy_order = select_oed(z_fixed, r_k, k_limit, criterion="Goal", u_q=u_q, gamma=gamma, fallback_order=fallback_order)["order"]
    return x_order, y_order, xy_order



    n_gold = max(1, gold.shape[1])
    cov = int(gold[chosen].any(axis=0).sum()) if len(chosen) else 0
    return {
        "goldCount": float(n_gold),
        "hits": float(cov),
        "any": float(cov >= 1),
        "all": float(cov == n_gold),
        "count": float(len(chosen)),
        "used": float(sizes[chosen].sum()) if len(chosen) else 0.0,
    }


def _reduce_budget(recs: list[dict[str, float]]) -> dict[str, float]:
    total_gold = max(1.0, sum(r["goldCount"] for r in recs))
    n_q = len(recs)
    return {
        "queries": n_q,
        "recall": float(sum(r["hits"] for r in recs) / total_gold),
        "anyHit": float(sum(r["any"] for r in recs) / n_q),
        "allHit": float(sum(r["all"] for r in recs) / n_q),
        "meanCount": float(np.mean([r["count"] for r in recs])),
        "meanUsedChars": float(np.mean([r["used"] for r in recs])),
    }


def _percentile_stats(vals: list[float]) -> dict[str, float]:
    if not vals:
        return {"p50": 0.0, "p95": 0.0, "p99": 0.0}
    a = np.asarray(vals, dtype=np.float64)
    return {
        "p50": float(np.percentile(a, 50)),
        "p95": float(np.percentile(a, 95)),
        "p99": float(np.percentile(a, 99)),
    }


def _process_stores(
    stores_iter,
    *,
    run_mip: bool = False,
    shard_idx: int = 0,
    num_shards: int = 1,
    suite_label: str = "suite",
    progress_every: int = 200,
) -> dict:
    """Process assigned stores and return raw per-store/per-query records for deterministic merging."""
    t_start = perf_counter()
    arm_recs: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    arm_ms: dict[str, list[float]] = defaultdict(list)
    budget_recs: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    space_stats_rows: dict[str, list[dict]] = defaultdict(list)
    oracle_rows: list[dict] = []
    stage_timings: dict[str, list[float]] = defaultdict(list)
    stage_mem_kib: dict[str, list[float]] = defaultdict(list)
    interaction_rows: dict[str, list[dict[str, float]]] = defaultdict(list)
    wq_ranks_multi: list[float] = []
    wq_ranks_pooled: list[float] = []
    exact_top25_ok = 0
    exact_full_ok = 0
    decomp_max_err = 0.0
    n_queries = 0

    for store_idx, store in enumerate(stores_iter):
        if num_shards > 1 and (store_idx % num_shards) != shard_idx:
            continue
        content, corpus = store["content"], store["corpus"]
        parts = None if content is None else store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item_idx, item in enumerate(store["items"]):
            c = content if parts is not None else item["content"]
            p = parts if parts is not None else store_parts(item["snapshot"], c, item["row"])
            row, inv, ids = item["row"], item["inv"], item["ids"]
            gold, sizes = item["gold"], item["sizes_row"]
            terms = p[1][inv]
            tie_order = np.argsort(ids)
            n = len(inv)
            n_queries += 1

            # 1. Production anchors & parity verification
            features = np.asarray(row["features"], dtype=np.float64)
            curves = item["curves"]
            order_ref = np.asarray(row["order"], dtype=np.int64)
            components = np.asarray(row["components"], dtype=np.float64)
            coarse = np.asarray(row["coarse"], dtype=np.float64)

            decomp_err = max(
                float(np.max(np.abs(coarse.sum(axis=1) - components[:, 0]))),
                float(np.max(np.abs((components[:, 0] + components[:, 1]) - features[:, 0]))),
            )
            decomp_max_err = max(decomp_max_err, decomp_err)

            zero_rec = replay_production_ksensitive(features, curves, order_ref, delta=None)
            head_k = min(25, n)
            used_chk = np.zeros(n, dtype=bool)
            head_seq = np.empty(head_k, dtype=np.int64)
            for kk in range(head_k):
                sc_k = features @ curves[kk]
                cand_k = np.flatnonzero(~used_chk)
                w_k = int(cand_k[np.lexsort((np.argsort(order_ref)[cand_k], -sc_k[cand_k]))[0]])
                used_chk[w_k] = True
                head_seq[kk] = w_k
            if np.array_equal(head_seq, order_ref[:head_k]):
                exact_top25_ok += 1
            if np.array_equal(zero_rec, order_ref):
                exact_full_ok += 1

            anchor_info = production_scalar_anchor(features, curves, order_ref, components, coarse)
            s_eff = anchor_info["s_eff"]

            # 2. Frozen PR #222 pipeline: paired_expansion & projections
            t0 = perf_counter()
            paired_res = paired_expansion(item, store, c, p[0])
            idf, utility, state, beams, ray, _, matrix, e_cols, _, _ = paired_res
            stage_timings["paired_expansion"].append((perf_counter() - t0) * 1000.0)

            t0 = perf_counter()
            regions, views, qr_scores, _, _, _, _ = projections(item, store, c, p, verify=False)
            cov, qw = build_query_coverage(terms, row["id"], c, p[2])
            qr_bundle = (regions, views, qr_scores, cov, qw)
            stage_timings["query_region_proj"].append((perf_counter() - t0) * 1000.0)

            sp_analysis = analyze_spaces_around_prod(s_eff, features, item["values"], matrix, gold)
            for sname, svals in sp_analysis.items():
                space_stats_rows[sname].append(svals)

            # 3. Feature & operator deltas
            tracemalloc.start()
            t0 = perf_counter()
            ctx = build_feature_contexts(item, c, p, paired_res, qr_bundle, anchor_info)
            stage_timings["feature_contexts"].append((perf_counter() - t0) * 1000.0)
            _, pk = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            stage_mem_kib["feature_contexts"].append(pk / 1024.0)

            # 4. Production-driven illumination & K-expansion modes
            t0 = perf_counter()
            illum_deltas = prod_driven_illumination_and_k_modes(
                s_eff, item["values"], matrix, e_cols, state, utility, beams, order_ref, ray,
                expansion_providers=paired_res[9]["providerIndices"],
                provider_columns=paired_res[9]["providerColumns"],
            )
            stage_timings["prod_illumination"].append((perf_counter() - t0) * 1000.0)

            base_scores = {
                "production": s_eff,
                "simplePool": utility,
                "fixed67IDF": idf,
                "inherit": state.scores[:, state.selected],
            }
            base_orders = {
                "production": order_ref,
                "simplePool": rank_descending(utility, tie_order=tie_order),
                "fixed67IDF": rank_descending(idf, tie_order=tie_order),
                "inherit": rank_descending(state.scores[:, state.selected], tie_order=tie_order),
            }
            prod_anc_stats = precompute_anchor_stats(order_ref, gold, sizes)
            for bname, bord in base_orders.items():
                arm_recs[f"base/{bname}"][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(bord, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )

            all_prod_orders: dict[str, np.ndarray] = {"production": order_ref}
            for mname, dvec in illum_deltas.items():
                if mname.endswith("_indices"):
                    continue
                t0 = perf_counter()
                mord = apply_scalar_delta_order("production", s_eff, dvec, tie_order, anchor_info, order_ref, alpha=0.15)
                ms = (perf_counter() - t0) * 1000.0
                arm_recs[f"prod+{mname}"][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(mord, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )
                arm_ms[f"prod+{mname}"].append(ms)
                all_prod_orders[mname] = mord

            # 5. Independent operator ablations on production (#221 + #222 + extensions)
            for op in (*SCALAR_OPS_221, *SCALAR_OPS_222, "algebraic_basis", "s_prod_residual", "ext_MaxSim"):
                dvec = ctx["deltas"][op]
                t0 = perf_counter()
                op_ord = apply_scalar_delta_order("production", s_eff, dvec, tie_order, anchor_info, order_ref, alpha=0.15)
                ms = (perf_counter() - t0) * 1000.0
                arm_recs[f"prod+{op}"][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(op_ord, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )
                arm_ms[f"prod+{op}"].append(ms)
                all_prod_orders[op] = op_ord

            tracemalloc.start()
            t0 = perf_counter()
            oed_out = run_set_and_oed_arms(s_eff, order_ref, ctx, tie_order, k_limit=100, gamma=0.25)
            stage_timings["set_oed_all"].append((perf_counter() - t0) * 1000.0)
            _, pk_oed = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            stage_mem_kib["set_oed_all"].append(pk_oed / 1024.0)
            wq_ranks_multi.append(oed_out["wqEffRankMulti"])
            wq_ranks_pooled.append(oed_out["wqEffRankPooled"])

            for oname, oord in oed_out["orders"].items():
                arm_recs[f"prod+{oname}"][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(oord, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )
                arm_ms[f"prod+{oname}"].append(oed_out["timings"].get(oname, 0.0))
                all_prod_orders[oname] = oord

            # 6. Cross-ranker check (apply same operators on simplePool, fixed67IDF, inherit)
            for bname in ("simplePool", "fixed67IDF", "inherit"):
                bs = base_scores[bname]
                bo = base_orders[bname]
                b_anc_stats = precompute_anchor_stats(bo, gold, sizes)
                for op in ("ortho_basis_search", "bidir_B", "K_expand", "query_region", "multidir"):
                    ord_b = apply_scalar_delta_order(bname, bs, ctx["deltas"][op], tie_order, anchor_info, bo, alpha=0.15)
                    arm_recs[f"{bname}+{op}"][corpus].append(
                        (store_idx, item_idx, evaluate_order_full(ord_b, gold, sizes, terms, anchor_stats=b_anc_stats))
                    )
                oed_b = run_set_and_oed_arms(bs, bo, ctx, tie_order, k_limit=100, gamma=0.25, which=("DPP", "Goal_OED", "ext_ER_rays"))
                for oname in ("DPP", "Goal_OED", "ext_ER_rays"):
                    arm_recs[f"{bname}+{oname}"][corpus].append(
                        (store_idx, item_idx, evaluate_order_full(oed_b["orders"][oname], gold, sizes, terms, anchor_stats=b_anc_stats))
                    )

            # 7. Fair 8-way character-budget isolation (4096 and 16000)
            t0 = perf_counter()
            bud_out = run_fair_budget_isolation(order_ref, s_eff, sizes, ctx, oed_out["u_q"], gamma=0.25)
            stage_timings["budget_isolation"].append((perf_counter() - t0) * 1000.0)
            for bkey, chosen in bud_out.items():
                budget_recs[bkey][corpus].append((store_idx, item_idx, _eval_budget_subset(chosen, gold, sizes)))

            # 8. Interaction synergy I(X, Y) = R(P+X+Y) - R(P+X) - R(P+Y) + R(P)
            n_g = max(1, gold.shape[1])
            r_p = int(gold[order_ref[:20]].any(axis=0).sum()) / n_g
            r_p_c4k = int(gold[character_selection(order_ref, sizes, 4096)].any(axis=0).sum()) / n_g
            for op_x, op_y in INTERACTION_PAIRS:
                key = f"{op_x}__x__{op_y}"
                if op_y == "rubber_band":
                    r_x = int(gold[bud_out["Prod_GoalOED_per_char/char4096"]].any(axis=0).sum()) / n_g
                    r_y = int(gold[bud_out["Prod_rb_stop/char4096"]].any(axis=0).sum()) / n_g
                    r_xy = int(gold[bud_out["Prod_GoalOED_rb_stop/char4096"]].any(axis=0).sum()) / n_g
                    r_y_bf = int(gold[bud_out["Prod_rb_backfill/char4096"]].any(axis=0).sum()) / n_g
                    r_xy_bf = int(gold[bud_out["Prod_GoalOED_rb_backfill/char4096"]].any(axis=0).sum()) / n_g
                    interaction_rows[key + "_stop@c4k"].append({"P": r_p_c4k, "X": r_x, "Y": r_y, "XY": r_xy, "I": r_xy - r_x - r_y + r_p_c4k})
                    interaction_rows[key + "_backfill@c4k"].append({"P": r_p_c4k, "X": r_x, "Y": r_y_bf, "XY": r_xy_bf, "I": r_xy_bf - r_x - r_y_bf + r_p_c4k})
                    continue

                if op_y == "Goal_OED":
                    z_fixed = ctx["z_expanded"]
                    r_prod = oed_out["r_vec"]
                    delta_k = ctx["deltas"]["K_expand"]
                    r_k_expand = map_relevance(s_eff + delta_k, "exp_temp", temp=1.0)
                    tf_fixed = build_target_factors(z_fixed, state, utility, beams, np.zeros((n, 0)), r_prod, kind="ray_softmax")
                    ord_y_only = select_oed(z_fixed, r_prod, min(100, n), criterion="Goal", u_q=tf_fixed["u_q"], gamma=0.25, fallback_order=order_ref)["order"]
                    ord_x_only = rank_descending(s_eff + delta_k, tie_order=tie_order)
                    ord_xy = select_oed(z_fixed, r_k_expand, min(100, n), criterion="Goal", u_q=tf_fixed["u_q"], gamma=0.25, fallback_order=order_ref)["order"]
                else:
                    ord_x_only = all_prod_orders[op_x]
                    ord_y_only = all_prod_orders[op_y]
                    dx = ctx["deltas"][op_x]
                    dy = ctx["deltas"][op_y]
                    ord_xy = apply_scalar_delta_order("production", s_eff, 0.5 * dx + 0.5 * dy, tie_order, anchor_info, order_ref, alpha=0.15)
                rx = int(gold[ord_x_only[:20]].any(axis=0).sum()) / n_g
                ry = int(gold[ord_y_only[:20]].any(axis=0).sum()) / n_g
                rxy = int(gold[ord_xy[:20]].any(axis=0).sum()) / n_g
                interaction_rows[key + "@R20"].append({"P": r_p, "X": rx, "Y": ry, "XY": rxy, "I": rxy - rx - ry + r_p})

            # 9. Offline Oracle / Reachability / MIP Gap Attribution (Suite P1 only; strictly offline!)
            ceil = stage1_ceiling(gold, order_ref, pool_limit=100)
            menu_best_r20 = max(
                int(gold[o[:20]].any(axis=0).sum()) / n_g
                for k_o, o in all_prod_orders.items()
                if not k_o.startswith("ext_")
            )
            orec = {
                "goldCount": float(gold.shape[1]),
                "prodR@20": r_p,
                "finiteMenuOracleR@20": menu_best_r20,
                "stage1CeilingHits": ceil["poolCeilingHits"],
                "fullCeilingHits": ceil["fullCeilingHits"],
                "prodHits": float(int(gold[order_ref[:20]].any(axis=0).sum())),
                "menuHits": float(int(round(menu_best_r20 * gold.shape[1]))),
            }
            if run_mip:
                loc_res = local_weight_search_oracle(s_eff, features, curves, order_ref, item["values"], gold, budget=200)
                q20, _, _ = orthonormal_basis_with_rank(item["values"])
                mip_candidate_idx = order_ref[: min(100, n)]
                mip_base = np.asarray(s_eff)[mip_candidate_idx]
                x_mip = q20[mip_candidate_idx, : min(20, q20.shape[1])]
                mip_gold = gold[mip_candidate_idx]
                mip_bnd = solve_additive_coverage_mip(mip_base, x_mip, mip_gold, k=20, w_bound=2.0, max_delta_abs=0.25, time_limit=3.0)
                mip_unc = solve_additive_coverage_mip(mip_base, x_mip, mip_gold, k=20, w_bound=5.0, max_delta_abs=None, time_limit=3.0)
                orec.update(
                    coneR20=loc_res["coneR@20"],
                    signedR20=loc_res["signedR@20"],
                    localOrthoR20=loc_res["localOrthoR@20"],
                    mipBoundedR20=mip_bnd["recall"],
                    mipUnconstrainedR20=mip_unc["recall"],
                    mipBoundedHits=float(mip_bnd["coverage"]),
                    mipUnconstrainedHits=float(mip_unc["coverage"]),
                )
            oracle_rows.append(orec)

            if progress_every and (n_queries % progress_every == 0):
                print(f"  [{suite_label}|shard {shard_idx}/{num_shards}] processed {n_queries} queries in {perf_counter()-t_start:.1f}s", flush=True)

    return {
        "arm_recs": {k: dict(v) for k, v in arm_recs.items()},
        "arm_ms": dict(arm_ms),
        "budget_recs": {k: dict(v) for k, v in budget_recs.items()},
        "space_stats_rows": dict(space_stats_rows),
        "oracle_rows": oracle_rows,
        "stage_timings": dict(stage_timings),
        "stage_mem_kib": dict(stage_mem_kib),
        "interaction_rows": dict(interaction_rows),
        "wq_ranks_multi": wq_ranks_multi,
        "wq_ranks_pooled": wq_ranks_pooled,
        "exact_top25_ok": exact_top25_ok,
        "exact_full_ok": exact_full_ok,
        "decomp_max_err": decomp_max_err,
        "n_queries": n_queries,
    }


def _run_en_worker(args: tuple[int, int, set | None]) -> dict:
    shard_idx, num_shards, sample_ids = args
    return _process_stores(
        iter_english_stores(sample_ids=sample_ids),
        run_mip=False,
        shard_idx=shard_idx,
        num_shards=num_shards,
        suite_label="P2_full_english_2639",
        progress_every=100,
    )


def merge_and_finalize_suite(
    shards: list[dict],
    suite_name: str,
    protocol_tag: str,
    elapsed_sec: float,
    *,
    run_mip: bool = False,
) -> dict:
    """Merge raw shard outputs in canonical store order and compute paired CIs & summaries."""
    n_queries = sum(s["n_queries"] for s in shards)
    exact_top25_ok = sum(s["exact_top25_ok"] for s in shards)
    exact_full_ok = sum(s["exact_full_ok"] for s in shards)
    decomp_max_err = max(s["decomp_max_err"] for s in shards)
    assert exact_top25_ok == n_queries, f"Production exact Top-25 parity failed: {exact_top25_ok}/{n_queries}"
    assert exact_full_ok == n_queries, f"Zero-enhancement recovery failed: {exact_full_ok}/{n_queries}"

    arms: dict[str, PairedStatsAccumulator] = defaultdict(PairedStatsAccumulator)
    arm_recs_merged: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    arm_ms_merged: dict[str, list[float]] = defaultdict(list)
    budget_recs_merged: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    space_stats_rows: dict[str, list[dict]] = defaultdict(list)
    oracle_rows: list[dict] = []
    stage_timings: dict[str, list[float]] = defaultdict(list)
    stage_mem_kib: dict[str, list[float]] = defaultdict(list)
    interaction_rows: dict[str, list[dict[str, float]]] = defaultdict(list)
    wq_ranks_multi: list[float] = []
    wq_ranks_pooled: list[float] = []

    for sh in shards:
        for ak, cdict in sh["arm_recs"].items():
            for corp, rlist in cdict.items():
                arm_recs_merged[ak][corp].extend(rlist)
        for ak, mlist in sh["arm_ms"].items():
            arm_ms_merged[ak].extend(mlist)
        for bk, cdict in sh["budget_recs"].items():
            for corp, rlist in cdict.items():
                budget_recs_merged[bk][corp].extend(rlist)
        for sk, rlist in sh["space_stats_rows"].items():
            space_stats_rows[sk].extend(rlist)
        oracle_rows.extend(sh["oracle_rows"])
        for tk, tlist in sh["stage_timings"].items():
            stage_timings[tk].extend(tlist)
        for mk, mlist in sh["stage_mem_kib"].items():
            stage_mem_kib[mk].extend(mlist)
        for ik, ilist in sh["interaction_rows"].items():
            interaction_rows[ik].extend(ilist)
        wq_ranks_multi.extend(sh["wq_ranks_multi"])
        wq_ranks_pooled.extend(sh["wq_ranks_pooled"])

    for ak, cdict in arm_recs_merged.items():
        acc = arms[ak]
        for corp, rlist in cdict.items():
            for _, _, rec in sorted(rlist, key=lambda x: (x[0], x[1])):
                acc.add(corp, rec)
        acc.timings_ms = list(arm_ms_merged.get(ak, []))

    space_summary = {sn: {k: float(np.mean([r[k] for r in rs])) for k in rs[0]} for sn, rs in space_stats_rows.items()}
    inter_summary = {ik: {k: float(np.mean([r[k] for r in rs])) for k in ("P", "X", "Y", "XY", "I")} for ik, rs in interaction_rows.items()}

    tot_g = max(1.0, sum(r["goldCount"] for r in oracle_rows))
    oracle_summary = {
        "protocolNote": "STRICTLY_OFFLINE_ORACLE_REACHABILITY_NOT_LIVE_RANKING",
        "fullCorpusCeilingMicro": float(sum(r["fullCeilingHits"] for r in oracle_rows) / tot_g),
        "stage1PoolCeilingMicro": float(sum(r["stage1CeilingHits"] for r in oracle_rows) / tot_g),
        "productionMicroR@20": float(sum(r["prodHits"] for r in oracle_rows) / tot_g),
        "finiteMenuOracleMicroR@20": float(sum(r["menuHits"] for r in oracle_rows) / tot_g),
        "finiteMenuOracleMacroR@20": float(np.mean([r["finiteMenuOracleR@20"] for r in oracle_rows])),
    }
    if run_mip:
        oracle_summary["localSearchConeMacroR@20"] = float(np.mean([r["coneR20"] for r in oracle_rows]))
        oracle_summary["localSearchSignedMacroR@20"] = float(np.mean([r["signedR20"] for r in oracle_rows]))
        oracle_summary["localSearchOrthoMacroR@20"] = float(np.mean([r["localOrthoR20"] for r in oracle_rows]))
        oracle_summary["mipBoundedMicroR@20"] = float(sum(r["mipBoundedHits"] for r in oracle_rows) / tot_g)
        oracle_summary["mipUnconstrainedMicroR@20"] = float(sum(r["mipUnconstrainedHits"] for r in oracle_rows) / tot_g)
        best_live = max(v.summarize()["micro"]["R@20"] for k, v in arms.items() if k.startswith("prod+") and "ext_" not in k)
        oracle_summary["gapAttributionMicro"] = {
            "totalGapToStage1": float(oracle_summary["stage1PoolCeilingMicro"] - oracle_summary["productionMicroR@20"]),
            "expressionInsufficiency": float(oracle_summary["stage1PoolCeilingMicro"] - oracle_summary["mipUnconstrainedMicroR@20"]),
            "searchInsufficiency": float(oracle_summary["mipUnconstrainedMicroR@20"] - oracle_summary["mipBoundedMicroR@20"]),
            "evaluationInsufficiency": float(oracle_summary["mipBoundedMicroR@20"] - best_live),
        }

    budget_summary = {}
    for bkey, by_corp in budget_recs_merged.items():
        per_c = {cn: _reduce_budget([x[2] for x in sorted(rs, key=lambda t: (t[0], t[1]))]) for cn, rs in sorted(by_corp.items())}
        all_rs = [x[2] for rs in by_corp.values() for x in sorted(rs, key=lambda t: (t[0], t[1]))]
        micro_b = _reduce_budget(all_rs)
        macro_b = {m: float(np.mean([cv[m] for cv in per_c.values()])) for m in micro_b if m != "queries"}
        budget_summary[bkey] = {"macro": macro_b, "micro": micro_b}

    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": n_queries,
        "productionAnchorVerification": {
            "exactTop25Parity": f"{exact_top25_ok}/{n_queries}",
            "zeroEnhancementExactRecovery": f"{exact_full_ok}/{n_queries}",
            "decompositionMaxAbsErr": decomp_max_err,
        },
        "spaceGeometryAroundProd": space_summary,
        "wqTargetMatrixRankDiagnostic": {
            "meanEffRankMultiBeam": float(np.mean(wq_ranks_multi)),
            "meanEffRankPooledSingleRay": float(np.mean(wq_ranks_pooled)),
        },
        "offlineReachabilityAndGapAttribution": oracle_summary,
        "arms": {k: v.summarize() for k, v in arms.items()},
        "budgetIsolation": budget_summary,
        "interactionSynergy": inter_summary,
        "stageTimingsMs": {k: _percentile_stats(v) for k, v in stage_timings.items()},
        "stagePeakMemKiB": {k: float(np.mean(v)) for k, v in stage_mem_kib.items()},
        "elapsedSec": float(elapsed_sec),
    }


def run_suite(
    stores,
    suite_name: str,
    protocol_tag: str,
    *,
    run_mip: bool = False,
    progress_every: int = 200,
) -> dict:
    t0 = perf_counter()
    raw = _process_stores(stores, run_mip=run_mip, suite_label=suite_name, progress_every=progress_every)
    return merge_and_finalize_suite([raw], suite_name, protocol_tag, perf_counter() - t0, run_mip=run_mip)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "3", "all"), required=True)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    if args.suite in ("1", "all"):
        s_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
        res1 = run_suite(
            iter_english_stores(sample_ids=s_ids),
            "P1_stratified_english_100",
            "STRATIFIED_EN_DEVELOPMENT_WITH_OFFLINE_MIP",
            run_mip=True,
            progress_every=25,
        )
        (OUT_DIR / "suite_p1.json").write_bytes((json.dumps(res1, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite P1] {res1['queries']} queries done in {res1['elapsedSec']:.1f}s")

    if args.suite in ("2", "all"):
        t0 = perf_counter()
        if args.workers > 1:
            tasks = [(k, args.workers, None) for k in range(args.workers)]
            with ProcessPoolExecutor(max_workers=args.workers) as pool:
                shards = list(pool.map(_run_en_worker, tasks))
            res2 = merge_and_finalize_suite(shards, "P2_full_english_2639", "FULL_ENGLISH_EVALUATION", perf_counter() - t0)
        else:
            res2 = run_suite(
                iter_english_stores(),
                "P2_full_english_2639",
                "FULL_ENGLISH_EVALUATION",
                run_mip=False,
                progress_every=300,
            )
        (OUT_DIR / "suite_p2.json").write_bytes((json.dumps(res2, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite P2] {res2['queries']} queries done in {res2['elapsedSec']:.1f}s (workers={args.workers})")

    if args.suite in ("3", "all"):
        res3 = run_suite(
            iter_zh_stores(),
            "P3_zh_628_repeated_check",
            "REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
            run_mip=False,
            progress_every=150,
        )
        (OUT_DIR / "suite_p3.json").write_bytes((json.dumps(res3, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite P3] {res3['queries']} queries done in {res3['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
