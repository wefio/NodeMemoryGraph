"""PR #225 experiment runner: N1 (100 EN + MIP), N2 (2,639 EN), & N3 (628 ZH repeated check)."""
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
import pickle
import sys
from time import perf_counter

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import __init__  # noqa: F401
from brightness_graph_replay import store_parts
from common import (
    EN_FROZEN,
    EN_TRACE,
    iter_english_stores,
    iter_zh_stores,
    rank_descending,
    stratified_sample_ids,
)
from direction_layers import (
    L3_OPERATORS,
    assign_store_folds,
    evaluate_direction_layers_cv,
    evaluate_fixed_weight_transfer,
    order_with_sup_delta,
    score_order_hits,
)
from enhancement_operators import build_feature_contexts
from local_qkv_readout_replay import paired_expansion
from prod_anchors import production_scalar_anchor
from query_region_replay import projections
from reachability_bounds import (
    best_rank_lower_bound,
    box_bound_exact,
    build_unified_pool,
    slot_reachable_relaxed,
    solve_space_mip,
    space_basis_full_and_pc,
    zscore_columns,
)
from residual_budget_selection import build_query_coverage

OUT_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375\scratch\direction_nav"
)

ALPHAS: tuple[float, ...] = (0.0, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 4.0, float("inf"))
ALPHA_KEYS: tuple[str, ...] = tuple("inf" if not np.isfinite(a) else f"{a:g}" for a in ALPHAS)
K_TOP = 20
POOL_LIMIT = 250


def _alpha_key(alpha: float) -> str:
    return "inf" if not np.isfinite(alpha) else f"{alpha:g}"


def _extract_store_shard(args: tuple[str, int, int, set | None, bool]) -> dict:
    """Extract unified pools, L3 deltas, z-scored 67D spaces, and analytic bounds per shard."""
    suite, shard_idx, num_shards, sample_ids, keep_q_bases = args
    stores_iter = (
        iter_english_stores(sample_ids=sample_ids) if suite == "en" else iter_zh_stores()
    )

    records: list[dict] = []
    for store_idx, store in enumerate(stores_iter):
        if num_shards > 1 and (store_idx % num_shards) != shard_idx:
            continue
        content, corpus = store["content"], store["corpus"]
        parts = None if content is None else store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item in store["items"]:
            c = content if parts is not None else item["content"]
            p = parts if parts is not None else store_parts(item["snapshot"], c, item["row"])
            row, inv = item["row"], item["inv"]
            gold = item["gold"]
            terms = p[1][inv]

            features = np.asarray(row["features"], dtype=np.float64)
            curves = item["curves"]
            order_ref = np.asarray(row["order"], dtype=np.int64)
            components = np.asarray(row["components"], dtype=np.float64)
            coarse = np.asarray(row["coarse"], dtype=np.float64)
            anchor_info = production_scalar_anchor(features, curves, order_ref, components, coarse)
            s_eff = anchor_info["s_eff"]

            paired_res = paired_expansion(item, store, c, p[0])
            regions, views, qr_scores, _, _, _, _ = projections(item, store, c, p, verify=False)
            cov, qw = build_query_coverage(terms, row["id"], c, p[2])
            ctx = build_feature_contexts(item, c, p, paired_res, (regions, views, qr_scores, cov, qw), anchor_info)

            pool = build_unified_pool(s_eff, gold, order_ref, pool_limit=POOL_LIMIT, k=K_TOP)
            pidx = pool["poolIdx"]
            base_c = pool["baseC"]
            gold_pool = pool["goldPool"]
            tie = pool["tieOrder"]

            # Z-scored 67D features inside unified pool (for L1/L2)
            v_pool = np.asarray(item["values"], dtype=np.float64)[pidx]
            z_pool = zscore_columns(v_pool)

            # L3 label-free operator vectors restricted to pool
            l3_pool = {
                op: np.asarray(ctx["deltas"][op], dtype=np.float32)[pidx]
                for op in L3_OPERATORS
                if op in ctx["deltas"]
            }

            # Analytic slot & exact box bounds across alpha grid
            slot_hits_by_a: dict[str, int] = {}
            box_hits_by_a: dict[str, int] = {}
            unreach_by_a: dict[str, int] = {}
            for a, ak in zip(ALPHAS, ALPHA_KEYS):
                sl = slot_reachable_relaxed(base_c, gold_pool, K_TOP, a)
                bx = box_bound_exact(base_c, gold_pool, K_TOP, a, tie_order=tie)
                assert bx["coverage"] <= sl["coverage"] <= pool["poolCeilingHits"], (
                    f"Bound invariant violated on {row['id']} alpha={ak}: "
                    f"box={bx['coverage']} slot={sl['coverage']} pool={pool['poolCeilingHits']}"
                )
                slot_hits_by_a[ak] = int(sl["coverage"])
                box_hits_by_a[ak] = int(bx["coverage"])
                unreach_by_a[ak] = int(sl["provablyUnreachableInPool"])

            # Per-slot anchor & pool provenance for failure logging
            # Since pool_idx is already descending by s_eff, rank inside pool is index + 1
            ref_rank_of = np.empty(pool["nCand"], dtype=np.int64)
            ref_rank_of[order_ref] = np.arange(1, pool["nCand"] + 1)
            s_order_full = rank_descending(s_eff, np.argsort(order_ref))
            seff_rank_of = np.empty(pool["nCand"], dtype=np.int64)
            seff_rank_of[s_order_full] = np.arange(1, pool["nCand"] + 1)

            base_c_cut20 = float(base_c[K_TOP - 1]) if pool["nPool"] >= K_TOP else float(base_c[-1]) if pool["nPool"] > 0 else 0.0
            slot_info = []
            for g_idx in range(pool["nGold"]):
                full_supp = np.flatnonzero(gold[:, g_idx])
                pool_supp = np.flatnonzero(gold_pool[:, g_idx])
                best_ref_rank = int(np.min(ref_rank_of[full_supp])) if len(full_supp) else None
                best_seff_rank = int(np.min(seff_rank_of[full_supp])) if len(full_supp) else None
                in_pool = len(pool_supp) > 0
                if in_pool:
                    best_base = float(np.max(base_c[pool_supp]))
                    min_alpha_slot = 0.0 if best_seff_rank is not None and best_seff_rank <= K_TOP else max(
                        0.0, 0.5 * (base_c_cut20 - best_base)
                    )
                else:
                    min_alpha_slot = None
                slot_info.append(
                    {
                        "slotIdx": g_idx,
                        "inFullCorpus": len(full_supp) > 0,
                        "inPool": in_pool,
                        "bestOrderRefRank": best_ref_rank,
                        "bestSEffRank": best_seff_rank,
                        "minAlphaSlot": None if min_alpha_slot is None else float(min_alpha_slot),
                    }
                )

            rec = {
                "corpus": corpus,
                "userId": row["userId"],
                "queryId": row["id"],
                "rawCategory": str(row.get("category", "unknown")),
                "categoryKey": f"{corpus}:{row.get('category', 'unknown')}",
                "nCand": pool["nCand"],
                "nPool": pool["nPool"],
                "nGold": pool["nGold"],
                "fullCorpusHits": pool["fullCorpusHits"],
                "poolCeilingHits": pool["poolCeilingHits"],
                "sEffAnchorHits": pool["sEffAnchorHits"],
                "orderRefHits": pool["orderRefHits"],
                "topKSetAgreement": pool["topKSetAgreement"],
                "sTopKExactSeqMatch": pool["sTopKExactSeqMatch"],
                "baseC": base_c.astype(np.float64),
                "goldPool": gold_pool,
                "tieOrder": tie,
                "ZPool": z_pool.astype(np.float32),
                "l3DeltasPool": l3_pool,
                "hasTemporalQuery": bool((row.get("temporal") or {}).get("query") is not None),
                "nQueryTerms": int(len(qw)),
                "slotHits": slot_hits_by_a,
                "boxHits": box_hits_by_a,
                "unreachSlots": unreach_by_a,
                "slotInfo": slot_info,
            }
            if keep_q_bases:
                q_full, q_pc20, num_rk = space_basis_full_and_pc(v_pool, n_pc=20)
                rec["qFull"] = q_full
                rec["qPc20"] = q_pc20
                rec["numRank67"] = int(num_rk)

            records.append(rec)
    return {"records": records}


def _extract_records(suite: str, sample_ids: set | None, workers: int, keep_q_bases: bool) -> list[dict]:
    if workers <= 1:
        return _extract_store_shard((suite, 0, 1, sample_ids, keep_q_bases))["records"]
    tasks = [(suite, idx, workers, sample_ids, keep_q_bases) for idx in range(workers)]
    out: list[dict] = []
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for res in pool.map(_extract_store_shard, tasks):
            out.extend(res["records"])
    out.sort(key=lambda r: (r["corpus"], r["userId"], r["queryId"]))
    return out


def _mip_worker(task: tuple) -> dict:
    q_idx, query_id, space_name, akey, base_c, x_space, gold_pool, tie_order, alpha, box_cov, time_limit = task
    t0 = perf_counter()
    res = solve_space_mip(
        base_c,
        x_space,
        gold_pool,
        k=K_TOP,
        alpha=alpha,
        w_bound=50.0,
        time_limit=time_limit,
        tie_order=tie_order,
    )
    elapsed = perf_counter() - t0
    if not res["infeasible"]:
        assert res["coverage"] <= box_cov, (
            f"MIP realized {res['coverage']} > box_bound {box_cov} on {query_id} {space_name} alpha={akey}"
        )
    # Record which slots were actually covered in the realized Top-20
    slot_covered = None
    if not res["infeasible"]:
        s_sol = base_c + x_space @ res["w"] if x_space.shape[1] > 0 else base_c
        top_k = rank_descending(s_sol, tie_order)[:K_TOP]
        slot_covered = [bool(x) for x in gold_pool[top_k].any(axis=0)]

    return {
        "qIdx": q_idx,
        "queryId": query_id,
        "space": space_name,
        "alphaKey": akey,
        "coverage": res["coverage"],
        "dualUpperBound": res["dualUpperBound"],
        "optimal": res["optimal"],
        "infeasible": res["infeasible"],
        "status": res["status"],
        "mipGap": res["mipGap"],
        "wAtBound": res["wAtBound"],
        "slotCovered": slot_covered,
        "elapsedSec": float(elapsed),
    }


def _aggregate_bound_curves(records: list[dict]) -> dict:
    """Aggregate pool, slot, and box bounds across alpha grid."""
    tot_g = max(1, sum(r["nGold"] for r in records))
    n_q = len(records)
    by_c_idx: dict[str, list[int]] = defaultdict(list)
    for i, r in enumerate(records):
        by_c_idx[r["corpus"]].append(i)

    def _agg(vals: list[int], anys: list[int] | None = None) -> dict:
        micro = float(sum(vals) / tot_g)
        macro = float(
            np.mean([sum(vals[i] for i in idxs) / max(1, sum(records[i]["nGold"] for i in idxs)) for idxs in by_c_idx.values()])
        )
        out = {"microR@20": micro, "macroR@20": macro}
        if anys is not None:
            out["Any@20"] = float(sum(anys) / max(1, n_q))
        else:
            out["Any@20"] = float(sum(int(v >= 1) for v in vals) / max(1, n_q))
        return out

    pool_c = _agg([r["poolCeilingHits"] for r in records])
    full_c = _agg([r["fullCorpusHits"] for r in records])
    seff_a = _agg([r["sEffAnchorHits"] for r in records])
    oref_a = _agg([r["orderRefHits"] for r in records])

    slot_curve = {}
    box_curve = {}
    unreach_curve = {}
    for ak in ALPHA_KEYS:
        slot_curve[ak] = _agg([r["slotHits"][ak] for r in records])
        box_curve[ak] = _agg([r["boxHits"][ak] for r in records])
        unreach_curve[ak] = {
            "totalProvablyUnreachableSlots": int(sum(r["unreachSlots"][ak] for r in records)),
            "inPoolSlots": int(sum(r["poolCeilingHits"] for r in records)),
        }

    return {
        "queries": n_q,
        "goldSlots": int(sum(r["nGold"] for r in records)),
        "anchorParity": {
            "meanTop20SetAgreement": float(np.mean([r["topKSetAgreement"] for r in records])),
            "minTop20SetAgreement": float(np.min([r["topKSetAgreement"] for r in records])),
            "exactTop20SeqMatch": f"{sum(int(r['sTopKExactSeqMatch']) for r in records)}/{n_q}",
            "sEffAnchor": seff_a,
            "orderRefAnchor": oref_a,
        },
        "fullCorpusCeiling": full_c,
        "poolCeiling": pool_c,
        "outOfPoolSlots": int(sum(r["fullCorpusHits"] - r["poolCeilingHits"] for r in records)),
        "R_slot": slot_curve,
        "R_box": box_curve,
        "provablyUnreachableInPool": unreach_curve,
    }


def _summarize_mip_results(records: list[dict], mip_rows: list[dict], space_name: str) -> dict:
    """Summarize MIP realized recall, dual upper bound, optimality rate, gaps, and failures."""
    tot_g = max(1, sum(r["nGold"] for r in records))
    n_q = len(records)
    by_c_idx: dict[str, list[int]] = defaultdict(list)
    for i, r in enumerate(records):
        by_c_idx[r["corpus"]].append(i)

    by_alpha: dict[str, list[dict]] = defaultdict(list)
    for m in mip_rows:
        if m["space"] == space_name:
            by_alpha[m["alphaKey"]].append(m)

    out = {}
    for ak, rows in by_alpha.items():
        rows_by_q = {r["qIdx"]: r for r in rows}
        ordered = [rows_by_q[i] for i in range(n_q)]
        infeasible_cnt = sum(1 for m in ordered if m["infeasible"])
        optimal_cnt = sum(1 for m in ordered if m["optimal"])
        w_bound_cnt = sum(1 for m in ordered if m["wAtBound"])
        realized_hits = [int(m["coverage"]) if not m["infeasible"] else 0 for m in ordered]
        dual_hits = [int(m["dualUpperBound"]) for m in ordered]
        feasible_only_hits = [int(m["coverage"]) for m in ordered if not m["infeasible"]]
        feasible_only_gold = sum(records[m["qIdx"]]["nGold"] for m in ordered if not m["infeasible"])
        gaps = [m["mipGap"] for m in ordered if m["mipGap"] is not None]

        micro_real = float(sum(realized_hits) / tot_g)
        micro_dual = float(sum(dual_hits) / tot_g)
        macro_real = float(
            np.mean([sum(realized_hits[i] for i in idxs) / max(1, sum(records[i]["nGold"] for i in idxs)) for idxs in by_c_idx.values()])
        )
        out[ak] = {
            "microR@20": micro_real,
            "dualUpperMicroR@20": micro_dual,
            "macroR@20": macro_real,
            "Any@20": float(sum(int(h >= 1) for h in realized_hits) / max(1, n_q)),
            "feasibleOnlyMicroR@20": float(sum(feasible_only_hits) / max(1, feasible_only_gold)),
            "infeasibleCount": int(infeasible_cnt),
            "optimalCount": int(optimal_cnt),
            "optimalityRate": float(optimal_cnt / max(1, n_q)),
            "wAtBoundCount": int(w_bound_cnt),
            "meanMipGap": float(np.mean(gaps)) if gaps else 0.0,
            "maxMipGap": float(np.max(gaps)) if gaps else 0.0,
            "meanTimeSec": float(np.mean([m["elapsedSec"] for m in ordered])),
        }
    return out


def _best_deployable_test_selected(layers_curves: dict, l3_ops: tuple[str, ...] = L3_OPERATORS) -> dict:
    """Compute optimistic test-selected max across CV/label-free arms per alpha (diagnostic only)."""
    out = {}
    candidates = ["L1_global_cv", "L2_category_cv", "L3_best_cv"] + [f"L3/{op}" for op in l3_ops]
    for ak, arm_dict in layers_curves.items():
        avail = [(name, arm_dict[name]) for name in candidates if name in arm_dict]
        best_name, best_metrics = max(avail, key=lambda kv: kv[1]["microR@20"])
        out[ak] = {"arm": best_name, "protocolTag": "OPTIMISTIC_TEST_SELECTED_DIAGNOSTIC", **best_metrics}
    return out


def _compute_three_gaps(
    bounds: dict,
    mip_full: dict,
    best_dep_test_selected: dict,
    nested_selected: dict | None = None,
    nested_by_alpha: dict[str, dict] | None = None,
) -> dict:
    """Compute unified-pool three-gap decomposition across every alpha.

    Primary ``navigationGapNested`` compares ``R_MIP67(alpha)`` against same-amplitude
    deployable ``nested_cv_by_alpha[alpha]`` (restricted to ``alpha' <= alpha``).
    Also preserves overall ``nestedDeployableOverall`` (`alpha' <= inf`) as reference.
    """
    r_pool = bounds["poolCeiling"]["microR@20"]
    nested_overall = None if nested_selected is None else float(nested_selected["microR@20"])
    gaps = {}
    for ak in ALPHA_KEYS:
        r_box = bounds["R_box"][ak]["microR@20"]
        r_mip = mip_full[ak]["microR@20"] if ak in mip_full else None
        r_mip_dual = mip_full[ak]["dualUpperMicroR@20"] if ak in mip_full else None
        r_dep_opt = best_dep_test_selected[ak]["microR@20"]
        r_nested_ak = (
            float(nested_by_alpha[ak]["microR@20"])
            if (nested_by_alpha is not None and ak in nested_by_alpha)
            else nested_overall
        )
        row = {
            "R_pool": r_pool,
            "R_slot": bounds["R_slot"][ak]["microR@20"],
            "R_box": r_box,
            "R_mip67_realized": r_mip,
            "R_mip67_dualUpper": r_mip_dual,
            "R_nestedDeployable": r_nested_ak,
            "R_nestedDeployableOverall": nested_overall,
            "R_bestDeployableTestSelected": r_dep_opt,
            "bestDeployableTestSelectedArm": best_dep_test_selected[ak]["arm"],
            "amplitudeCapacityGap": float(r_pool - r_box),
        }
        if r_mip is not None:
            row["spaceWeightGap"] = float(r_box - r_mip)
            if r_nested_ak is not None:
                row["navigationGapNested"] = float(r_mip - r_nested_ak)
            row["navigationGapTestSelected"] = float(r_mip - r_dep_opt)
        gaps[ak] = row
    if "0" in gaps and "navigationGapNested" in gaps["0"]:
        assert abs(gaps["0"]["navigationGapNested"]) <= 1e-12, (
            f"Same-amplitude navigationGapNested at alpha=0 must be 0.0, got {gaps['0']['navigationGapNested']}"
        )
    return gaps


def _log_slot_failures(
    records: list[dict],
    layers_res: dict,
    jsonl_path: Path,
    mip_rows: list[dict] | None = None,
) -> dict:
    """Write per-query per-slot failure taxonomy JSONL to scratch and return aggregate counts."""
    jsonl_path.parent.mkdir(parents=True, exist_ok=True)
    mip_slot_cov: dict[tuple[int, str], list[bool] | None] = {}
    if mip_rows:
        for m in mip_rows:
            if m["space"] == "Q_full67":
                mip_slot_cov[(m["qIdx"], m["alphaKey"])] = m["slotCovered"]

    p_hits = layers_res["perQueryHits"]
    p_slot_hits = layers_res["perQuerySlotHits"]
    counts = {
        "totalGoldSlots": 0,
        "hitAtAnchor": 0,
        "missedAtAnchor": 0,
        "missedOutOfPool": 0,
        "missedInPool": 0,
        "missedInPool_needsGt025": 0,
        "missedInPool_needsGt100": 0,
        "missedInPool_reachableAt025": 0,
        "missedInPool_reachableAt100": 0,
    }
    n1_missed_tax = {
        "alpha025": {"missedAtAnchor": 0, "outOfPool": 0, "needsLargeAmplitude": 0, "spaceInseparable": 0, "spaceSeparableNavFailed": 0},
        "alphaInf": {"missedAtAnchor": 0, "outOfPool": 0, "spaceInseparable": 0, "spaceSeparableNavFailed": 0},
    }

    with jsonl_path.open("w", encoding="utf-8") as fout:
        for qi, rec in enumerate(records):
            s_eff_top20_slots = rec["goldPool"][: min(K_TOP, rec["nPool"])].any(axis=0) if rec["nPool"] else np.zeros(rec["nGold"], dtype=bool)
            for sinfo in rec["slotInfo"]:
                g = sinfo["slotIdx"]
                hit_anchor = bool(s_eff_top20_slots[g])
                in_pool = bool(sinfo["inPool"])
                ma = sinfo["minAlphaSlot"]
                counts["totalGoldSlots"] += 1
                if hit_anchor:
                    counts["hitAtAnchor"] += 1
                else:
                    counts["missedAtAnchor"] += 1
                    if not in_pool:
                        counts["missedOutOfPool"] += 1
                    else:
                        counts["missedInPool"] += 1
                        assert ma is not None
                        if ma > 0.25 + 1e-12:
                            counts["missedInPool_needsGt025"] += 1
                        else:
                            counts["missedInPool_reachableAt025"] += 1
                        if ma > 1.0 + 1e-12:
                            counts["missedInPool_needsGt100"] += 1
                        else:
                            counts["missedInPool_reachableAt100"] += 1

                mip025_hit = None
                mipinf_hit = None
                if mip_rows is not None and not hit_anchor:
                    cov025 = mip_slot_cov.get((qi, "0.25"))
                    covinf = mip_slot_cov.get((qi, "inf"))
                    mip025_hit = bool(cov025[g]) if cov025 is not None else None
                    mipinf_hit = bool(covinf[g]) if covinf is not None else None
                    deployable_025_hit = any(
                        bool(p_slot_hits[arm]["0.25"][qi][g])
                        for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
                    )
                    deployable_inf_hit = any(
                        bool(p_slot_hits[arm]["inf"][qi][g])
                        for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
                    )
                    n1_missed_tax["alpha025"]["missedAtAnchor"] += 1
                    if not in_pool:
                        n1_missed_tax["alpha025"]["outOfPool"] += 1
                    elif ma is not None and ma > 0.25 + 1e-12:
                        n1_missed_tax["alpha025"]["needsLargeAmplitude"] += 1
                    elif not mip025_hit:
                        n1_missed_tax["alpha025"]["spaceInseparable"] += 1
                    elif not deployable_025_hit:
                        n1_missed_tax["alpha025"]["spaceSeparableNavFailed"] += 1
                    n1_missed_tax["alphaInf"]["missedAtAnchor"] += 1
                    if not in_pool:
                        n1_missed_tax["alphaInf"]["outOfPool"] += 1
                    elif not mipinf_hit:
                        n1_missed_tax["alphaInf"]["spaceInseparable"] += 1
                    elif not deployable_inf_hit:
                        n1_missed_tax["alphaInf"]["spaceSeparableNavFailed"] += 1

                row_out = {
                    "corpus": rec["corpus"],
                    "userId": rec["userId"],
                    "queryId": rec["queryId"],
                    "category": rec["categoryKey"],
                    "slotIdx": g,
                    "hitAnchorTop20": hit_anchor,
                    "inFullCorpus": sinfo["inFullCorpus"],
                    "inPool250": in_pool,
                    "bestOrderRefRank": sinfo["bestOrderRefRank"],
                    "bestSEffRank": sinfo["bestSEffRank"],
                    "minAlphaSlot": ma,
                    "mip67HitAt025": mip025_hit,
                    "mip67HitAtInf": mipinf_hit,
                    "queryHitsL1_025": int(p_hits["L1_global_cv"]["0.25"][qi]),
                    "queryHitsL2_025": int(p_hits["L2_category_cv"]["0.25"][qi]),
                    "queryHitsL3Best_025": int(p_hits["L3_best_cv"]["0.25"][qi]),
                    "queryHitsNested": int(p_hits["nested_cv"][qi]),
                }
                fout.write(json.dumps(row_out) + "\n")

    out = {"slotCounts": counts, "jsonlPath": str(jsonl_path)}
    if mip_rows is not None:
        out["n1MissedSlotTaxonomy"] = n1_missed_tax
    return out


def _run_n1_gaps_postprocess() -> None:
    """Compute primary nested-CV & optimistic-test-selected three-gap decomposition on N1 from cached outputs."""
    n1_path = OUT_DIR / "suite_n1.json"
    fail_path = OUT_DIR / "failures_n1_en100.jsonl"
    oof_path = OUT_DIR / "en_oof_map.json"
    assert n1_path.exists() and fail_path.exists() and oof_path.exists(), "Missing N1/N2 outputs for n1gaps"

    n1_data = json.loads(n1_path.read_text(encoding="utf-8"))
    oof_map = json.loads(oof_path.read_text(encoding="utf-8"))

    # Recover N1's 100 queries, corpora, and slot counts from failures_n1_en100.jsonl (1 line per gold slot)
    q_order: list[str] = []
    q_meta: dict[str, dict] = {}
    with fail_path.open(encoding="utf-8") as fin:
        for line in fin:
            rec = json.loads(line)
            key = f"{rec['corpus']}|{rec['userId']}|{rec['queryId']}"
            if key not in q_meta:
                q_order.append(key)
                q_meta[key] = {"corpus": rec["corpus"], "nGold": 0}
            q_meta[key]["nGold"] += 1

    assert len(q_order) == n1_data["bounds"]["queries"], f"Query count mismatch: {len(q_order)} vs {n1_data['bounds']['queries']}"
    tot_g = sum(q_meta[k]["nGold"] for k in q_order)
    assert tot_g == n1_data["bounds"]["goldSlots"], f"Slot count mismatch: {tot_g} vs {n1_data['bounds']['goldSlots']}"

    by_c: dict[str, list[str]] = defaultdict(list)
    for k in q_order:
        by_c[q_meta[k]["corpus"]].append(k)

    nested_hits = [int(oof_map[k]["nested_cv"]) for k in q_order]
    n1_nested = {
        "microR@20": float(sum(nested_hits) / tot_g),
        "macroR@20": float(
            np.mean(
                [
                    sum(int(oof_map[k]["nested_cv"]) for k in ks) / max(1, sum(q_meta[k]["nGold"] for k in ks))
                    for ks in by_c.values()
                ]
            )
        ),
        "Any@20": float(sum(int(h >= 1) for h in nested_hits) / len(nested_hits)),
        "protocolTag": "NESTED_OUTER_CV_TRAIN_SELECTED_ON_N2_OOF",
    }

    n1_nested_by_alpha = {}
    for ak in ALPHA_KEYS:
        nh_ak = [int(oof_map[k]["nested_cv_by_alpha"][ak]) for k in q_order]
        n1_nested_by_alpha[ak] = {
            "microR@20": float(sum(nh_ak) / tot_g),
            "macroR@20": float(
                np.mean(
                    [
                        sum(int(oof_map[k]["nested_cv_by_alpha"][ak]) for k in ks) / max(1, sum(q_meta[k]["nGold"] for k in ks))
                        for ks in by_c.values()
                    ]
                )
            ),
            "Any@20": float(sum(int(h >= 1) for h in nh_ak) / len(nh_ak)),
            "alphaCap": ak,
            "protocolTag": "NESTED_OUTER_CV_SAME_AMPLITUDE_ON_N2_OOF",
        }

    # Recompute N2-OOF curves + test-selected optimistic diagnostic on N1 queries
    n2_oof_curves = {}
    best_dep_opt = {}
    local_curves = n1_data["directionLayersN1LocalCV"]
    for ak in ALPHA_KEYS:
        n2_oof_curves[ak] = {}
        for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv"):
            hs = [int(oof_map[k][arm][ak]) for k in q_order]
            n2_oof_curves[ak][arm] = {
                "microR@20": float(sum(hs) / tot_g),
                "macroR@20": float(
                    np.mean(
                        [
                            sum(int(oof_map[k][arm][ak]) for k in ks) / max(1, sum(q_meta[k]["nGold"] for k in ks))
                            for ks in by_c.values()
                        ]
                    )
                ),
                "Any@20": float(sum(int(h >= 1) for h in hs) / len(hs)),
            }
        for k_op, v_op in local_curves[ak].items():
            if k_op.startswith("L3/"):
                n2_oof_curves[ak][k_op] = v_op
    best_dep_opt = _best_deployable_test_selected(n2_oof_curves)
    three_gaps = _compute_three_gaps(
        n1_data["bounds"],
        n1_data["mipQFull67"],
        best_dep_opt,
        nested_selected=n1_nested,
        nested_by_alpha=n1_nested_by_alpha,
    )

    gaps_out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "queries": len(q_order),
        "goldSlots": tot_g,
        "nestedDeployableN1FromN2OOF": n1_nested,
        "nestedDeployableByAlphaN1FromN2OOF": n1_nested_by_alpha,
        "bestDeployableTestSelected": best_dep_opt,
        "directionLayersFromN2OOF": n2_oof_curves,
        "threeGaps": three_gaps,
    }
    (OUT_DIR / "suite_n1_gaps.json").write_bytes((json.dumps(gaps_out, indent=2) + "\n").encode("utf-8"))
    print(f"[n1gaps] N1 nested_cv microR@20={n1_nested['microR@20']:.4f} (macro={n1_nested['macroR@20']:.4f}, Any={n1_nested['Any@20']:.4f})")
    for ak in ("0", "0.25", "1", "inf"):
        g = three_gaps[ak]
        print(
            f"  alpha={ak:>4}: box={g['R_box']:.4f} mip67={g['R_mip67_realized']:.4f} "
            f"nested={g['R_nestedDeployable']:.4f} navGapNested={g['navigationGapNested']:.4f} "
            f"navGapTestSel={g['navigationGapTestSelected']:.4f}"
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("n1", "n2", "n3", "n1gaps", "all"), required=True)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--mip-timeout", type=float, default=20.0)
    args = parser.parse_args()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    if args.suite == "n1gaps":
        _run_n1_gaps_postprocess()
        return

    # N1 runs 100 EN sample with MIP; N2 runs full 2,639 EN & provides EN->ZH transfer + N1 OOF L1/L2
    if args.suite in ("n2", "all"):
        t0 = perf_counter()
        print("[N2] Extracting full EN (2,639 queries)...")
        en_records = _extract_records("en", sample_ids=None, workers=args.workers, keep_q_bases=False)
        print(f"[N2] Extracted {len(en_records)} EN queries in {perf_counter() - t0:.1f}s. Running Group 5-Fold CV...")
        n2_bounds = _aggregate_bound_curves(en_records)
        n2_layers = evaluate_direction_layers_cv(en_records, ALPHAS, n_folds=5, k=K_TOP)
        n2_best_dep = _best_deployable_test_selected(n2_layers["curves"])
        n2_fail = _log_slot_failures(en_records, n2_layers, OUT_DIR / "failures_n2_en.jsonl")
        n2_summary = {
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "suite": "N2_full_english_2639",
            "protocolTag": "FULL_ENGLISH_EVALUATION_UNIFIED_POOL_250",
            "elapsedSec": float(perf_counter() - t0),
            "bounds": n2_bounds,
            "directionLayers": {
                "nQueries": n2_layers["nQueries"],
                "nFolds": n2_layers["nFolds"],
                "l1FoldLambdas": n2_layers["l1FoldLambdas"],
                "l2FallbackCount": n2_layers["l2FallbackCount"],
                "curves": n2_layers["curves"],
                "nestedSelected": n2_layers["nestedSelected"],
                "nestedSelectedByAlpha": n2_layers["nestedSelectedByAlpha"],
                "bestDeployableTestSelected": n2_best_dep,
            },
            "failureCounts": n2_fail,
        }
        (OUT_DIR / "suite_n2.json").write_bytes((json.dumps(n2_summary, indent=2) + "\n").encode("utf-8"))
        # Cache compact pool records in scratch for Stage B rapid experiments
        cache_keys = (
            "corpus", "userId", "queryId", "rawCategory", "categoryKey", "nCand", "nPool", "nGold",
            "fullCorpusHits", "poolCeilingHits", "sEffAnchorHits", "orderRefHits",
            "baseC", "goldPool", "tieOrder", "ZPool", "l3DeltasPool", "hasTemporalQuery", "nQueryTerms",
        )
        with (OUT_DIR / "cache_n2_en.pkl").open("wb") as fout:
            pickle.dump([{k: r[k] for k in cache_keys} for r in en_records], fout, protocol=pickle.HIGHEST_PROTOCOL)
        # Cache EN full L1 model & OOF perQueryHits map for N1/N3
        en_w_global = n2_layers["fullModels"]["wGlobal"]
        np.save(OUT_DIR / "en_l1_w_global.npy", en_w_global)
        oof_map = {
            (r["corpus"], r["userId"], r["queryId"]): {
                **{
                    arm: {ak: int(n2_layers["perQueryHits"][arm][ak][qi]) for ak in ALPHA_KEYS}
                    for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
                },
                "nested_cv": int(n2_layers["perQueryHits"]["nested_cv"][qi]),
                "nested_cv_by_alpha": {
                    ak: int(n2_layers["perQueryHits"]["nested_cv_by_alpha"][ak][qi]) for ak in ALPHA_KEYS
                },
            }
            for qi, r in enumerate(en_records)
        }
        (OUT_DIR / "en_oof_map.json").write_bytes(
            (json.dumps({f"{k[0]}|{k[1]}|{k[2]}": v for k, v in oof_map.items()}) + "\n").encode("utf-8")
        )
        print(f"[N2] Done in {perf_counter() - t0:.1f}s | nested_cv microR@20={n2_layers['nestedSelected']['microR@20']:.4f}")

    if args.suite in ("n1", "all"):
        t0 = perf_counter()
        s_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
        print(f"[N1] Extracting {len(s_ids)} stratified EN queries with 67D/20PC bases...")
        n1_records = _extract_records("en", sample_ids=s_ids, workers=min(args.workers, 6), keep_q_bases=True)
        n1_bounds = _aggregate_bound_curves(n1_records)
        print(
            f"[N1] Anchor top-20 mean set agreement: {n1_bounds['anchorParity']['meanTop20SetAgreement']:.4f} "
            f"(min {n1_bounds['anchorParity']['minTop20SetAgreement']:.4f}), mean rank67={np.mean([r['numRank67'] for r in n1_records]):.1f}"
        )

        # Evaluate L1/L2/L3 on N1 (also attach full-EN N2 OOF L1/L2 when available)
        n1_layers_local = evaluate_direction_layers_cv(n1_records, ALPHAS, n_folds=5, k=K_TOP)
        n1_oof_from_n2 = None
        n1_nested_from_n2 = None
        n1_nested_by_alpha_from_n2 = None
        oof_path = OUT_DIR / "en_oof_map.json"
        if oof_path.exists():
            raw_oof = json.loads(oof_path.read_text(encoding="utf-8"))
            tot_g_n1 = max(1, sum(r["nGold"] for r in n1_records))
            by_c = defaultdict(list)
            for i, r in enumerate(n1_records):
                by_c[r["corpus"]].append(i)
            n1_oof_from_n2 = {}
            for ak in ALPHA_KEYS:
                n1_oof_from_n2[ak] = {}
                for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv"):
                    hs = [raw_oof[f"{r['corpus']}|{r['userId']}|{r['queryId']}"][arm][ak] for r in n1_records]
                    n1_oof_from_n2[ak][arm] = {
                        "microR@20": float(sum(hs) / tot_g_n1),
                        "macroR@20": float(
                            np.mean([sum(hs[i] for i in idxs) / max(1, sum(n1_records[i]["nGold"] for i in idxs)) for idxs in by_c.values()])
                        ),
                        "Any@20": float(sum(int(h >= 1) for h in hs) / len(hs)),
                    }
            # Merge L3 individual fixed arms from n1_layers_local so bestDeployableTestSelected checks all arms
            for ak in ALPHA_KEYS:
                for k_op, v_op in n1_layers_local["curves"][ak].items():
                    if k_op.startswith("L3/"):
                        n1_oof_from_n2[ak][k_op] = v_op
            n1_best_dep = _best_deployable_test_selected(n1_oof_from_n2)
            if all("nested_cv" in raw_oof[f"{r['corpus']}|{r['userId']}|{r['queryId']}"] for r in n1_records):
                nh = [int(raw_oof[f"{r['corpus']}|{r['userId']}|{r['queryId']}"]["nested_cv"]) for r in n1_records]
                n1_nested_from_n2 = {
                    "microR@20": float(sum(nh) / tot_g_n1),
                    "macroR@20": float(
                        np.mean([sum(nh[i] for i in idxs) / max(1, sum(n1_records[i]["nGold"] for i in idxs)) for idxs in by_c.values()])
                    ),
                    "Any@20": float(sum(int(h >= 1) for h in nh) / len(nh)),
                    "protocolTag": "NESTED_OUTER_CV_TRAIN_SELECTED_ON_N2_OOF",
                }
                n1_nested_by_alpha_from_n2 = {}
                for ak in ALPHA_KEYS:
                    nh_ak = [int(raw_oof[f"{r['corpus']}|{r['userId']}|{r['queryId']}"]["nested_cv_by_alpha"][ak]) for r in n1_records]
                    n1_nested_by_alpha_from_n2[ak] = {
                        "microR@20": float(sum(nh_ak) / tot_g_n1),
                        "macroR@20": float(
                            np.mean([sum(nh_ak[i] for i in idxs) / max(1, sum(n1_records[i]["nGold"] for i in idxs)) for idxs in by_c.values()])
                        ),
                        "Any@20": float(sum(int(h >= 1) for h in nh_ak) / len(nh_ak)),
                        "alphaCap": ak,
                        "protocolTag": "NESTED_OUTER_CV_SAME_AMPLITUDE_ON_N2_OOF",
                    }
        else:
            n1_best_dep = _best_deployable_test_selected(n1_layers_local["curves"])
            n1_nested_from_n2 = n1_layers_local["nestedSelected"]
            n1_nested_by_alpha_from_n2 = n1_layers_local["nestedSelectedByAlpha"]

        # Build MIP task list for both Q_full67 and Q_pc20 across alphas (skipping alpha=0 via solve_space_mip instant return)
        mip_tasks = []
        for qi, rec in enumerate(n1_records):
            for a, ak in zip(ALPHAS, ALPHA_KEYS):
                mip_tasks.append((qi, rec["queryId"], "Q_full67", ak, rec["baseC"], rec["qFull"], rec["goldPool"], rec["tieOrder"], a, rec["boxHits"][ak], args.mip_timeout))
                mip_tasks.append((qi, rec["queryId"], "Q_pc20", ak, rec["baseC"], rec["qPc20"], rec["goldPool"], rec["tieOrder"], a, rec["boxHits"][ak], args.mip_timeout))

        print(f"[N1] Running {len(mip_tasks)} MIP solves across {args.workers} workers (time_limit={args.mip_timeout}s)...")
        mip_rows: list[dict] = []
        t_mip = perf_counter()
        with ProcessPoolExecutor(max_workers=args.workers) as pool:
            futs = [pool.submit(_mip_worker, t) for t in mip_tasks]
            for idx_done, fut in enumerate(as_completed(futs), 1):
                mip_rows.append(fut.result())
                if idx_done % 300 == 0 or idx_done == len(mip_tasks):
                    print(f"[N1 MIP] {idx_done}/{len(mip_tasks)} done in {perf_counter() - t_mip:.1f}s")

        mip_full = _summarize_mip_results(n1_records, mip_rows, "Q_full67")
        mip_pc20 = _summarize_mip_results(n1_records, mip_rows, "Q_pc20")
        gaps_full = _compute_three_gaps(
            n1_bounds,
            mip_full,
            n1_best_dep,
            nested_selected=n1_nested_from_n2,
            nested_by_alpha=n1_nested_by_alpha_from_n2,
        )
        n1_fail = _log_slot_failures(n1_records, n1_layers_local, OUT_DIR / "failures_n1_en100.jsonl", mip_rows=mip_rows)

        # Strip heavy arrays before saving JSON
        n1_summary = {
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "suite": "N1_stratified_english_100",
            "protocolTag": "UNIFIED_POOL_250_ANALYTIC_BOUNDS_AND_SPACE_MIP",
            "elapsedSec": float(perf_counter() - t0),
            "meanNumRank67": float(np.mean([r["numRank67"] for r in n1_records])),
            "bounds": n1_bounds,
            "mipQFull67": mip_full,
            "mipQPc20": mip_pc20,
            "threeGaps": gaps_full,
            "directionLayersFromN2OOF": n1_oof_from_n2,
            "nestedDeployableN1FromN2OOF": n1_nested_from_n2,
            "directionLayersN1LocalCV": n1_layers_local["curves"],
            "bestDeployableTestSelected": n1_best_dep,
            "failureCounts": n1_fail,
        }
        (OUT_DIR / "suite_n1.json").write_bytes((json.dumps(n1_summary, indent=2) + "\n").encode("utf-8"))
        print(f"[N1] Done in {perf_counter() - t0:.1f}s")

    if args.suite in ("n3", "all"):
        t0 = perf_counter()
        print("[N3] Extracting ZH (628 queries)...")
        zh_records = _extract_records("zh", sample_ids=None, workers=min(args.workers, 6), keep_q_bases=False)
        n3_bounds = _aggregate_bound_curves(zh_records)
        n3_layers = evaluate_direction_layers_cv(zh_records, ALPHAS, n_folds=5, k=K_TOP)
        n3_best_dep = _best_deployable_test_selected(n3_layers["curves"])
        w_en_path = OUT_DIR / "en_l1_w_global.npy"
        en_transfer = None
        if w_en_path.exists():
            en_transfer = evaluate_fixed_weight_transfer(zh_records, np.load(w_en_path), ALPHAS, k=K_TOP)
        n3_fail = _log_slot_failures(zh_records, n3_layers, OUT_DIR / "failures_n3_zh.jsonl")

        n3_summary = {
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "suite": "N3_zh_628_repeated_check",
            "protocolTag": "REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
            "elapsedSec": float(perf_counter() - t0),
            "bounds": n3_bounds,
            "directionLayers": {
                "nQueries": n3_layers["nQueries"],
                "nFolds": n3_layers["nFolds"],
                "l1FoldLambdas": n3_layers["l1FoldLambdas"],
                "l2FallbackCount": n3_layers["l2FallbackCount"],
                "curves": n3_layers["curves"],
                "nestedSelected": n3_layers["nestedSelected"],
                "nestedSelectedByAlpha": n3_layers["nestedSelectedByAlpha"],
                "bestDeployableTestSelected": n3_best_dep,
                "enL1Transfer": en_transfer,
            },
            "failureCounts": n3_fail,
        }
        (OUT_DIR / "suite_n3.json").write_bytes((json.dumps(n3_summary, indent=2) + "\n").encode("utf-8"))
        cache_keys = (
            "corpus", "userId", "queryId", "rawCategory", "categoryKey", "nCand", "nPool", "nGold",
            "fullCorpusHits", "poolCeilingHits", "sEffAnchorHits", "orderRefHits",
            "baseC", "goldPool", "tieOrder", "ZPool", "l3DeltasPool", "hasTemporalQuery", "nQueryTerms",
        )
        with (OUT_DIR / "cache_n3_zh.pkl").open("wb") as fout:
            pickle.dump([{k: r[k] for k in cache_keys} for r in zh_records], fout, protocol=pickle.HIGHEST_PROTOCOL)
        print(f"[N3] Done in {perf_counter() - t0:.1f}s | nested_cv microR@20={n3_layers['nestedSelected']['microR@20']:.4f}")


if __name__ == "__main__":
    main()
