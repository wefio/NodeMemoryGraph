"""PR #226 experiments: spherical optimization, training-inference alignment, & adaptive alpha/direction."""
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
from adaptive_alpha_direction import (
    GATE_OPS,
    adaptive_alpha_value,
    calibrate_adaptive_alpha_gate,
    evaluate_adaptive_alpha_curve,
    evaluate_qadapt_gate,
    fit_qadapt_gate,
    query_anchor_geometry,
)
from common import rank_descending
from direction_layers import (
    L3_OPERATORS,
    _prepare_pairwise_records,
    assign_store_folds,
    score_order_hits,
    select_lambda_and_fit,
    summarize_hits,
)
from spherical_optimizer import (
    PRIOR_GAMMA_GRID,
    TAU_GRID,
    fit_spherical_aligned,
    normalize_unit_sphere,
    order_with_mode,
    select_and_fit_spherical,
    transform_response,
)

CACHE_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375\scratch\direction_nav"
)
OUT_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375\scratch\spherical_nav"
)

ALPHAS_B: tuple[float, ...] = (0.0, 0.25, 0.5, 1.0, 2.0, 4.0)
ALPHA_KEYS_B: tuple[str, ...] = tuple(f"{a:g}" for a in ALPHAS_B)
K_TOP = 20

# Worker globals for ProcessPoolExecutor
_G_RECS: list[dict] = []
_G_FOLDS: np.ndarray | None = None


def _init_worker(records: list[dict], folds: np.ndarray) -> None:
    global _G_RECS, _G_FOLDS
    _G_RECS = records
    _G_FOLDS = folds


def _eval_w_list(records: list[dict], ws: list[np.ndarray], alpha: float, mode: str, taus: list[float] | float, measure_ms: bool = False) -> tuple[list[int], list[float], list[np.ndarray]]:
    hits: list[int] = []
    times_ms: list[float] = []
    raw_deltas: list[np.ndarray] = []
    for idx, (rec, w) in enumerate(zip(records, ws)):
        tau_i = taus[idx] if isinstance(taus, list) else float(taus)
        t0 = perf_counter()
        raw_u = np.asarray(rec["ZPool"], dtype=np.float64) @ np.asarray(w, dtype=np.float64)
        delta = transform_response(rec["ZPool"], w, alpha, mode=mode, tau=tau_i)
        ord_q = rank_descending(rec["baseC"] + delta, rec["tieOrder"])
        if measure_ms:
            times_ms.append((perf_counter() - t0) * 1000.0)
        h, _ = score_order_hits(ord_q, rec["goldPool"], k=K_TOP)
        hits.append(h)
        raw_deltas.append(raw_u)
    return hits, times_ms, raw_deltas


def _paired_micro_recall_bootstrap_ci(
    hit_diffs: np.ndarray, gold_counts: np.ndarray, n_boot: int = 1000, seed: int = 223001
) -> dict[str, float]:
    """Paired bootstrap CI for micro recall: resample hit and gold counts together."""
    diffs = np.asarray(hit_diffs, dtype=np.float64)
    golds = np.asarray(gold_counts, dtype=np.float64)
    if diffs.shape != golds.shape:
        raise ValueError("hit_diffs and gold_counts must have the same shape")
    if diffs.size == 0:
        return {"mean": 0.0, "ciLow": 0.0, "ciHigh": 0.0}
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(diffs), size=(n_boot, len(diffs)))
    ratios = np.sum(diffs[idx], axis=1) / np.maximum(1.0, np.sum(golds[idx], axis=1))
    return {
        "mean": float(np.sum(diffs) / max(1.0, np.sum(golds))),
        "ciLow": float(np.percentile(ratios, 2.5)),
        "ciHigh": float(np.percentile(ratios, 97.5)),
    }


def _solve_fold_alpha_job(task: tuple[int, float]) -> dict:
    """Fit all L1, L2, adaptive-alpha, & QAdapt models for one (outer_fold, alpha)."""
    f_idx, alpha = task
    ak = f"{alpha:g}"
    recs = _G_RECS
    folds = _G_FOLDS
    tr_idx = np.flatnonzero(folds != f_idx)
    va_idx = np.flatnonzero(folds == f_idx)
    tr_recs = [recs[int(i)] for i in tr_idx]
    va_recs = [recs[int(i)] for i in va_idx]

    if alpha <= 0.0:
        anchor_tr = [score_order_hits(rank_descending(r["baseC"], r["tieOrder"]), r["goldPool"], k=K_TOP)[0] for r in tr_recs]
        anchor_va = [score_order_hits(rank_descending(r["baseC"], r["tieOrder"]), r["goldPool"], k=K_TOP)[0] for r in va_recs]
        arm_names = (
            "L1_convex_unnorm_sup", "L1_spherical_sup", "L1_spherical_tanh", "L1_spherical_clip",
            "L2_convex_unnorm_sup", "L2_spherical_sup", "L2_spherical_tanh", "L2_spherical_clip",
            "L1_sph_sup_adaptAlpha", "L1_sph_tanh_adaptAlpha", "L2_sph_sup_adaptAlpha", "L2_sph_tanh_adaptAlpha",
            "L3_offset_adaptAlpha", "L3_bidir_adaptAlpha", "QAdapt_gate_tanh", "QAdapt_gate_sup",
        )
        return {
            "fold": int(f_idx),
            "alphaKey": ak,
            "trIdx": tr_idx.tolist(),
            "vaIdx": va_idx.tolist(),
            "trHits": {arm: anchor_tr for arm in arm_names},
            "vaHits": {arm: anchor_va for arm in arm_names},
            "ms": {},
            "meta": {},
        }

    # --- 1. L1 models (global direction without categories) ---
    w1_conv, lam1 = select_lambda_and_fit(tr_recs, k=K_TOP)
    w1_conv_unit = normalize_unit_sphere(w1_conv)

    fit1_sup = select_and_fit_spherical(tr_recs, alpha, "sup", w_init_override=w1_conv_unit, k=K_TOP, max_iter=25)
    fit1_tanh = select_and_fit_spherical(tr_recs, alpha, "tanh", w_init_override=w1_conv_unit, k=K_TOP, max_iter=25)
    fit1_clip = select_and_fit_spherical(tr_recs, alpha, "clip", w_init_override=w1_conv_unit, k=K_TOP, max_iter=25)

    w1_sup, w1_tanh, w1_clip = fit1_sup["w"], fit1_tanh["w"], fit1_clip["w"]
    tau1_tanh, tau1_clip = fit1_tanh["tau"], fit1_clip["tau"]

    # --- 2. L2 models (dataset-native corpus:category) ---
    by_cat_tr: dict[str, list[dict]] = defaultdict(list)
    for r in tr_recs:
        by_cat_tr[r["categoryKey"]].append(r)

    l2_conv_map: dict[str, np.ndarray] = {}
    l2_sup_map: dict[str, np.ndarray] = {}
    l2_tanh_map: dict[str, tuple[np.ndarray, float]] = {}
    l2_clip_map: dict[str, tuple[np.ndarray, float]] = {}

    for cat, cat_recs in by_cat_tr.items():
        if len(_prepare_pairwise_records(cat_recs)) < 3:
            continue
        wc, _ = select_lambda_and_fit(cat_recs, k=K_TOP)
        wc_unit = normalize_unit_sphere(wc)
        l2_conv_map[cat] = wc_unit
        # Reuse L1 inner-validated tau for L2 categories and search spherical prior gamma in {0, 0.02}
        f_sup = select_and_fit_spherical(
            cat_recs, alpha, "sup", w_prior=w1_sup, use_prior_grid=True, w_init_override=wc_unit, k=K_TOP, max_iter=22
        )
        l2_sup_map[cat] = f_sup["w"]
        f_tanh = select_and_fit_spherical(
            cat_recs, alpha, "tanh", w_prior=w1_tanh, use_prior_grid=True, tau_override=tau1_tanh, w_init_override=wc_unit, k=K_TOP, max_iter=22
        )
        l2_tanh_map[cat] = (f_tanh["w"], f_tanh["tau"])
        f_clip = select_and_fit_spherical(
            cat_recs, alpha, "clip", w_prior=w1_clip, use_prior_grid=True, tau_override=tau1_clip, w_init_override=wc_unit, k=K_TOP, max_iter=22
        )
        l2_clip_map[cat] = (f_clip["w"], f_clip["tau"])

    def _get_l2_ws(recs_sub: list[dict], kind: str) -> tuple[list[np.ndarray], list[float]]:
        ws_out, ts_out = [], []
        for r in recs_sub:
            c = r["categoryKey"]
            if kind == "conv":
                ws_out.append(l2_conv_map.get(c, w1_conv_unit))
                ts_out.append(1.0)
            elif kind == "sup":
                ws_out.append(l2_sup_map.get(c, w1_sup))
                ts_out.append(1.0)
            elif kind == "tanh":
                w_c, t_c = l2_tanh_map.get(c, (w1_tanh, tau1_tanh))
                ws_out.append(w_c)
                ts_out.append(t_c)
            else:
                w_c, t_c = l2_clip_map.get(c, (w1_clip, tau1_clip))
                ws_out.append(w_c)
                ts_out.append(t_c)
        return ws_out, ts_out

    tr_hits: dict[str, list[int]] = {}
    va_hits: dict[str, list[int]] = {}
    ms_out: dict[str, list[float]] = {}

    # Evaluate L1 & L2 models on train and validation folds
    configs_l1 = [
        ("L1_convex_unnorm_sup", w1_conv_unit, "sup", 1.0),
        ("L1_spherical_sup", w1_sup, "sup", 1.0),
        ("L1_spherical_tanh", w1_tanh, "tanh", tau1_tanh),
        ("L1_spherical_clip", w1_clip, "clip", tau1_clip),
    ]
    raw_tr_cache: dict[str, list[np.ndarray]] = {}
    raw_va_cache: dict[str, list[np.ndarray]] = {}

    for name, wv, md, tv in configs_l1:
        ht, _, rt = _eval_w_list(tr_recs, [wv] * len(tr_recs), alpha, md, tv, measure_ms=False)
        hv, mt, rv = _eval_w_list(va_recs, [wv] * len(va_recs), alpha, md, tv, measure_ms=True)
        tr_hits[name], va_hits[name], ms_out[name] = ht, hv, mt
        raw_tr_cache[name], raw_va_cache[name] = rt, rv

    for name, kind, md in [
        ("L2_convex_unnorm_sup", "conv", "sup"),
        ("L2_spherical_sup", "sup", "sup"),
        ("L2_spherical_tanh", "tanh", "tanh"),
        ("L2_spherical_clip", "clip", "clip"),
    ]:
        wtr, ttr = _get_l2_ws(tr_recs, kind)
        wva, tva = _get_l2_ws(va_recs, kind)
        ht, _, rt = _eval_w_list(tr_recs, wtr, alpha, md, ttr, measure_ms=False)
        hv, mt, rv = _eval_w_list(va_recs, wva, alpha, md, tva, measure_ms=True)
        tr_hits[name], va_hits[name], ms_out[name] = ht, hv, mt
        raw_tr_cache[name], raw_va_cache[name] = rt, rv

    # --- 3. Query-adaptive amplitude alpha(q) in [0, alpha] ---
    adapt_specs = [
        ("L1_sph_sup_adaptAlpha", raw_tr_cache["L1_spherical_sup"], raw_va_cache["L1_spherical_sup"], "sup", 1.0),
        ("L1_sph_tanh_adaptAlpha", raw_tr_cache["L1_spherical_tanh"], raw_va_cache["L1_spherical_tanh"], "tanh", tau1_tanh),
        ("L2_sph_sup_adaptAlpha", raw_tr_cache["L2_spherical_sup"], raw_va_cache["L2_spherical_sup"], "sup", 1.0),
        ("L3_offset_adaptAlpha", [r["l3DeltasPool"]["offset_resp"] for r in tr_recs], [r["l3DeltasPool"]["offset_resp"] for r in va_recs], "sup", 1.0),
        ("L3_bidir_adaptAlpha", [r["l3DeltasPool"]["bidir_B"] for r in tr_recs], [r["l3DeltasPool"]["bidir_B"] for r in va_recs], "sup", 1.0),
    ]
    for aname, rtr, rva, md, tv in adapt_specs:
        b0, b1, _ = calibrate_adaptive_alpha_gate(tr_recs, rtr, alpha_max=alpha, mode=md, tau=tv, k=K_TOP)
        tr_hits[aname] = evaluate_adaptive_alpha_curve(tr_recs, rtr, alpha, b0, b1, mode=md, tau=tv, k=K_TOP)
        t_a0 = perf_counter()
        va_hits[aname] = evaluate_adaptive_alpha_curve(va_recs, rva, alpha, b0, b1, mode=md, tau=tv, k=K_TOP)
        if aname == "L1_sph_sup_adaptAlpha":
            ms_out[aname] = [((perf_counter() - t_a0) * 1000.0) / max(1, len(va_recs))]

    # L2_sph_tanh_adaptAlpha handles per-category tau gracefully via flat raw scaling check
    # Calibrate on L2_spherical_tanh using global tau1_tanh fallback scaling or per-record normalized response
    _, tva_l2t = _get_l2_ws(va_recs, "tanh")
    _, ttr_l2t = _get_l2_ws(tr_recs, "tanh")
    rtr_l2t_scaled = [
        np.tanh((rd - float(np.mean(rd))) / max(1e-6, t_v)) for rd, t_v in zip(raw_tr_cache["L2_spherical_tanh"], ttr_l2t)
    ]
    rva_l2t_scaled = [
        np.tanh((rd - float(np.mean(rd))) / max(1e-6, t_v)) for rd, t_v in zip(raw_va_cache["L2_spherical_tanh"], tva_l2t)
    ]
    # These are already tanh-transformed responses in [-1, 1]; adaptive alpha scales them directly.
    b0_2t, b1_2t, _ = calibrate_adaptive_alpha_gate(
        tr_recs, rtr_l2t_scaled, alpha_max=alpha, mode="clip", tau=1.0, k=K_TOP, response_is_transformed=True
    )
    tr_hits["L2_sph_tanh_adaptAlpha"] = evaluate_adaptive_alpha_curve(
        tr_recs, rtr_l2t_scaled, alpha, b0_2t, b1_2t, mode="clip", tau=1.0, k=K_TOP, response_is_transformed=True
    )
    va_hits["L2_sph_tanh_adaptAlpha"] = evaluate_adaptive_alpha_curve(
        va_recs, rva_l2t_scaled, alpha, b0_2t, b1_2t, mode="clip", tau=1.0, k=K_TOP, response_is_transformed=True
    )

    # --- 4. Query-adaptive direction QAdapt_gate (strictly label-free; no category!) ---
    gate_tanh = fit_qadapt_gate(tr_recs, w1_tanh, alpha=alpha, mode="tanh", tau=tau1_tanh, k=K_TOP, max_iter=35)
    tr_hits["QAdapt_gate_tanh"] = evaluate_qadapt_gate(tr_recs, gate_tanh, w1_tanh, alpha=alpha, mode="tanh", tau=tau1_tanh, k=K_TOP)
    t_g0 = perf_counter()
    va_hits["QAdapt_gate_tanh"] = evaluate_qadapt_gate(va_recs, gate_tanh, w1_tanh, alpha=alpha, mode="tanh", tau=tau1_tanh, k=K_TOP)
    ms_out["QAdapt_gate_tanh"] = [((perf_counter() - t_g0) * 1000.0) / max(1, len(va_recs))]

    gate_sup = fit_qadapt_gate(tr_recs, w1_sup, alpha=alpha, mode="sup", tau=1.0, k=K_TOP, max_iter=30)
    tr_hits["QAdapt_gate_sup"] = evaluate_qadapt_gate(tr_recs, gate_sup, w1_sup, alpha=alpha, mode="sup", tau=1.0, k=K_TOP)
    va_hits["QAdapt_gate_sup"] = evaluate_qadapt_gate(va_recs, gate_sup, w1_sup, alpha=alpha, mode="sup", tau=1.0, k=K_TOP)

    return {
        "fold": int(f_idx),
        "alphaKey": ak,
        "trIdx": tr_idx.tolist(),
        "vaIdx": va_idx.tolist(),
        "trHits": tr_hits,
        "vaHits": va_hits,
        "ms": ms_out,
        "meta": {
            "tau1_tanh": float(tau1_tanh),
            "tau1_clip": float(tau1_clip),
            "lam1_conv": float(lam1),
            "l2TrainedCats": int(len(l2_sup_map)),
        },
    }


def _evaluate_suite(
    records: list[dict],
    suite_name: str,
    protocol_tag: str,
    workers: int = 10,
    max_folds: int | None = None,
) -> dict:
    t0 = perf_counter()
    folds = assign_store_folds(records, n_folds=5)
    n_q = len(records)
    golds = [int(r["nGold"]) for r in records]
    corpora = [r["corpus"] for r in records]
    fold_list = list(range(5 if max_folds is None else max_folds))

    tasks = [(f_idx, alpha) for f_idx in fold_list for alpha in ALPHAS_B if alpha > 0.0]
    fold_results: list[dict] = []
    _init_worker(records, folds)
    if max_folds is not None or workers <= 1:
        for t in tasks:
            fold_results.append(_solve_fold_alpha_job(t))
    else:
        with ProcessPoolExecutor(max_workers=workers, initializer=_init_worker, initargs=(records, folds)) as pool:
            futs = [pool.submit(_solve_fold_alpha_job, t) for t in tasks]
            for fut in as_completed(futs):
                fold_results.append(fut.result())
    # Fill alpha=0 baseline deterministically (main process already initialized above)
    for f_idx in fold_list:
        fold_results.append(_solve_fold_alpha_job((f_idx, 0.0)))

    if max_folds is not None:
        return {"benchElapsedSec": perf_counter() - t0, "folds": len(fold_list), "tasksDone": len(tasks)}

    # Assemble OOF curves, L3 fixed curves, paired CIs, and same-amplitude nested CV (with & without category)
    by_ak_fold: dict[str, dict[int, dict]] = defaultdict(dict)
    for res in fold_results:
        by_ak_fold[res["alphaKey"]][res["fold"]] = res

    arm_names = list(fold_results[0]["vaHits"].keys())
    curves: dict[str, dict[str, dict]] = {}
    per_query_va_hits: dict[str, dict[str, list[int]]] = defaultdict(dict)
    tr_micro_by_fold_arm: dict[tuple[int, str, str], float] = {}
    va_hits_by_fold_arm: dict[tuple[int, str, str], dict[int, int]] = {}
    latencies_ms: dict[str, list[float]] = defaultdict(list)

    anchor_hits = [score_order_hits(rank_descending(r["baseC"], r["tieOrder"]), r["goldPool"], k=K_TOP)[0] for r in records]
    anchor_any = [int(h >= 1) for h in anchor_hits]
    anchor_sum = summarize_hits(anchor_hits, golds, anchor_any, corpora)

    for a, ak in zip(ALPHAS_B, ALPHA_KEYS_B):
        c_ak: dict[str, dict] = {}
        for arm in arm_names:
            oof_h = [0] * n_q
            tr_h_all, tr_g_all, tr_a_all, tr_c_all = [], [], [], []
            for f_idx in range(5):
                fr = by_ak_fold[ak][f_idx]
                tr_i, va_i = fr["trIdx"], fr["vaIdx"]
                fh_tr = fr["trHits"][arm]
                fh_va = fr["vaHits"][arm]
                val_map = {}
                for pos_i, qi in enumerate(va_i):
                    oof_h[qi] = fh_va[pos_i]
                    val_map[qi] = fh_va[pos_i]
                tr_g_f = max(1, sum(golds[qi] for qi in tr_i))
                tr_micro_by_fold_arm[(f_idx, arm, ak)] = float(sum(fh_tr) / tr_g_f)
                va_hits_by_fold_arm[(f_idx, arm, ak)] = val_map
                for pos_i, qi in enumerate(tr_i):
                    tr_h_all.append(fh_tr[pos_i])
                    tr_g_all.append(golds[qi])
                    tr_a_all.append(int(fh_tr[pos_i] >= 1))
                    tr_c_all.append(corpora[qi])
                if arm in fr["ms"]:
                    latencies_ms[arm].extend(fr["ms"][arm])

            oof_any = [int(h >= 1) for h in oof_h]
            cv_sum = summarize_hits(oof_h, golds, oof_any, corpora)
            cv_sum["trainMicroR@20"] = float(sum(tr_h_all) / max(1, sum(tr_g_all)))
            cv_sum["ciVsAnchorMicro"] = _paired_micro_recall_bootstrap_ci(
                np.asarray(oof_h, dtype=np.float64) - np.asarray(anchor_hits, dtype=np.float64),
                np.asarray(golds, dtype=np.float64),
                seed=22601,
            )
            c_ak[arm] = cv_sum
            per_query_va_hits[ak][arm] = oof_h

        # Also evaluate L3 fixed operators for direct comparison
        for op in ("offset_resp", "bidir_B", "rank_norm"):
            h_op = [
                score_order_hits(
                    order_with_mode(
                        r["baseC"],
                        np.asarray(r["l3DeltasPool"][op], dtype=np.float64)[:, None],
                        np.ones(1),
                        a,
                        "sup",
                        tie_order=r["tieOrder"],
                    ),
                    r["goldPool"],
                    k=K_TOP,
                )[0]
                for r in records
            ]
            c_ak[f"L3/{op}"] = summarize_hits(h_op, golds, [int(x >= 1) for x in h_op], corpora)
            per_query_va_hits[ak][f"L3/{op}"] = h_op
            for f_idx in range(5):
                fr = by_ak_fold[ak][f_idx]
                tr_i, va_i = fr["trIdx"], fr["vaIdx"]
                tr_micro_by_fold_arm[(f_idx, f"L3/{op}", ak)] = float(sum(h_op[qi] for qi in tr_i) / max(1, sum(golds[qi] for qi in tr_i)))
                va_hits_by_fold_arm[(f_idx, f"L3/{op}", ak)] = {qi: h_op[qi] for qi in va_i}

        # Paired CIs comparing spherical aligned variants directly vs PR #225 convex_unnorm_sup baseline
        for fam, conv_name, targets in [
            ("L1", "L1_convex_unnorm_sup", ("L1_spherical_sup", "L1_spherical_tanh", "L1_spherical_clip", "L1_sph_tanh_adaptAlpha", "QAdapt_gate_tanh", "QAdapt_gate_sup")),
            ("L2", "L2_convex_unnorm_sup", ("L2_spherical_sup", "L2_spherical_tanh", "L2_spherical_clip", "L2_sph_tanh_adaptAlpha")),
        ]:
            conv_h = per_query_va_hits[ak][conv_name]
            for tgt in targets:
                tgt_h = per_query_va_hits[ak][tgt]
                c_ak[tgt][f"ciVs_{conv_name}"] = _paired_micro_recall_bootstrap_ci(
                    np.asarray(tgt_h, dtype=np.float64) - np.asarray(conv_h, dtype=np.float64),
                    np.asarray(golds, dtype=np.float64),
                    seed=22602,
                )

        curves[ak] = c_ak

    # Same-amplitude nested CV for both: (A) All deployable arms including L2 category; (B) Strictly category-free arms
    cat_free_arms = (
        "L1_convex_unnorm_sup", "L1_spherical_sup", "L1_spherical_tanh", "L1_spherical_clip",
        "L1_sph_sup_adaptAlpha", "L1_sph_tanh_adaptAlpha",
        "L3/offset_resp", "L3/bidir_B", "L3/rank_norm",
        "L3_offset_adaptAlpha", "L3_bidir_adaptAlpha",
        "QAdapt_gate_tanh", "QAdapt_gate_sup",
    )
    all_arms = cat_free_arms + (
        "L2_convex_unnorm_sup", "L2_spherical_sup", "L2_spherical_tanh", "L2_spherical_clip",
        "L2_sph_sup_adaptAlpha", "L2_sph_tanh_adaptAlpha",
    )

    def _compute_nested_curve(candidate_arms: tuple[str, ...]) -> dict[str, dict]:
        out_n: dict[str, dict] = {}
        for cap_idx, ak_cap in enumerate(ALPHA_KEYS_B):
            allowed_ak = ALPHA_KEYS_B[: cap_idx + 1]
            nh = [0] * n_q
            f_sels = []
            for f_idx in range(5):
                best_sc, best_arm, best_a = -1.0, candidate_arms[0], allowed_ak[0]
                for ak_try in allowed_ak:
                    for arm_try in candidate_arms:
                        sc = tr_micro_by_fold_arm[(f_idx, arm_try, ak_try)]
                        if sc > best_sc + 1e-12:
                            best_sc, best_arm, best_a = sc, arm_try, ak_try
                vmap = va_hits_by_fold_arm[(f_idx, best_arm, best_a)]
                for qi, hv in vmap.items():
                    nh[qi] = hv
                f_sels.append({"fold": f_idx, "arm": best_arm, "alpha": best_a, "trainMicroR@20": best_sc})
            nsum = summarize_hits(nh, golds, [int(x >= 1) for x in nh], corpora)
            nsum["alphaCap"] = ak_cap
            nsum["foldSelections"] = f_sels
            nsum["ciVsAnchorMicro"] = _paired_micro_recall_bootstrap_ci(
                np.asarray(nh, dtype=np.float64) - np.asarray(anchor_hits, dtype=np.float64),
                np.asarray(golds, dtype=np.float64),
                seed=22603,
            )
            out_n[ak_cap] = nsum
        return out_n

    nested_with_cat = _compute_nested_curve(all_arms)
    nested_cat_free = _compute_nested_curve(cat_free_arms)

    latency_summary = {}
    for arm, ms_list in latencies_ms.items():
        if ms_list:
            arr = np.asarray(ms_list, dtype=np.float64)
            latency_summary[arm] = {"p50Ms": float(np.percentile(arr, 50)), "p95Ms": float(np.percentile(arr, 95))}

    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": n_q,
        "goldSlots": int(sum(golds)),
        "elapsedSec": float(perf_counter() - t0),
        "anchor": anchor_sum,
        "curves": curves,
        "nestedSameBudgetAll": nested_with_cat,
        "nestedSameBudgetCategoryFree": nested_cat_free,
        "inferenceLatencyMs": latency_summary,
    }


def _evaluate_en_to_zh_transfer(en_recs: list[dict], zh_recs: list[dict]) -> dict:
    """Fit full-EN global L1/QAdapt/adaptAlpha models and apply directly to frozen ZH without tuning."""
    zh_golds = [int(r["nGold"]) for r in zh_recs]
    zh_corpora = [r["corpus"] for r in zh_recs]
    zh_anchor = [score_order_hits(rank_descending(r["baseC"], r["tieOrder"]), r["goldPool"], k=K_TOP)[0] for r in zh_recs]

    out = {}
    for a, ak in zip(ALPHAS_B, ALPHA_KEYS_B):
        if a <= 0.0:
            anc_s = summarize_hits(zh_anchor, zh_golds, [int(x >= 1) for x in zh_anchor], zh_corpora)
            out[ak] = {k_m: anc_s for k_m in ("L1_convex_unnorm_sup", "L1_spherical_sup", "L1_spherical_tanh", "L1_sph_tanh_adaptAlpha", "QAdapt_gate_tanh")}
            continue

        w_conv, _ = select_lambda_and_fit(en_recs, k=K_TOP)
        w_conv = normalize_unit_sphere(w_conv)
        f_sup = select_and_fit_spherical(en_recs, a, "sup", k=K_TOP, max_iter=35)
        f_tanh = select_and_fit_spherical(en_recs, a, "tanh", k=K_TOP, max_iter=35)
        gate_t = fit_qadapt_gate(en_recs, f_tanh["w"], alpha=a, mode="tanh", tau=f_tanh["tau"], k=K_TOP, max_iter=35)

        res_ak = {}
        for mname, wv, md, tv in [
            ("L1_convex_unnorm_sup", w_conv, "sup", 1.0),
            ("L1_spherical_sup", f_sup["w"], "sup", 1.0),
            ("L1_spherical_tanh", f_tanh["w"], "tanh", f_tanh["tau"]),
        ]:
            hz, _, _ = _eval_w_list(zh_recs, [wv] * len(zh_recs), a, md, tv)
            res_ak[mname] = summarize_hits(hz, zh_golds, [int(x >= 1) for x in hz], zh_corpora)
            if mname == "L1_spherical_tanh":
                en_raw_t = [np.asarray(r["ZPool"], dtype=np.float64) @ wv for r in en_recs]
                zh_raw_t = [np.asarray(r["ZPool"], dtype=np.float64) @ wv for r in zh_recs]
                b0, b1, _ = calibrate_adaptive_alpha_gate(en_recs, en_raw_t, alpha_max=a, mode="tanh", tau=tv, k=K_TOP)
                hz_ad = evaluate_adaptive_alpha_curve(zh_recs, zh_raw_t, a, b0, b1, mode="tanh", tau=tv, k=K_TOP)
                res_ak["L1_sph_tanh_adaptAlpha"] = summarize_hits(hz_ad, zh_golds, [int(x >= 1) for x in hz_ad], zh_corpora)

        hz_g = evaluate_qadapt_gate(zh_recs, gate_t, f_tanh["w"], alpha=a, mode="tanh", tau=f_tanh["tau"], k=K_TOP)
        res_ak["QAdapt_gate_tanh"] = summarize_hits(hz_g, zh_golds, [int(x >= 1) for x in hz_g], zh_corpora)
        out[ak] = res_ak
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("bench-fold", "run"), required=True)
    parser.add_argument("--workers", type=int, default=10)
    args = parser.parse_args()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    with (CACHE_DIR / "cache_n2_en.pkl").open("rb") as fin:
        en_recs = pickle.load(fin)
    with (CACHE_DIR / "cache_n3_zh.pkl").open("rb") as fin:
        zh_recs = pickle.load(fin)

    if args.mode == "bench-fold":
        res = _evaluate_suite(en_recs, "bench_fold0", "BENCH", workers=1, max_folds=1)
        print("Fold 0 timing benchmark (1 worker sequential):", res)
        return

    print(f"[Stage B] Loaded caches: EN={len(en_recs)}, ZH={len(zh_recs)}. Running EN 5-fold parallel ({args.workers} workers)...")
    en_res = _evaluate_suite(en_recs, "S1_full_english_2639", "FULL_ENGLISH_EVALUATION_UNIFIED_POOL_250", workers=args.workers)
    print(f"[Stage B EN] Done in {en_res['elapsedSec']:.1f}s | nested(all@4)={en_res['nestedSameBudgetAll']['4']['microR@20']:.4f} | nested(catFree@4)={en_res['nestedSameBudgetCategoryFree']['4']['microR@20']:.4f}")

    print("[Stage B ZH] Running ZH repeated check CV + EN->ZH transfer...")
    zh_res = _evaluate_suite(
        zh_recs,
        "S2_zh_628_repeated_check",
        "REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST",
        workers=min(args.workers, 10),
    )
    en_to_zh = _evaluate_en_to_zh_transfer(en_recs, zh_recs)
    print(f"[Stage B ZH] Done in {zh_res['elapsedSec']:.1f}s")

    out = {
        "study": "PR #226: Spherical Optimization, Objective Alignment, & Query-Adaptive Navigation",
        "date": "2026-12-09",
        "baseBranch": "exp/direction-navigation",
        "enFull2639": en_res,
        "zhRepeated628": zh_res,
        "enToZhTransfer": en_to_zh,
    }
    (OUT_DIR / "spherical_results.json").write_bytes((json.dumps(out, indent=2) + "\n").encode("utf-8"))
    print("Saved scratch results to", OUT_DIR / "spherical_results.json")


if __name__ == "__main__":
    main()
