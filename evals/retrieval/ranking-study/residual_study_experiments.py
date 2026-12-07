"""Experiments for PR #222 Round 3: Common + Residual Decomposition, MIP, Multi-Dir, and RB Ablation."""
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
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import (
    CHAR_BUDGETS,
    EN_FROZEN,
    EN_TRACE,
    MetricAccumulator,
    evaluate_order,
    iter_english_stores,
    iter_zh_stores,
    rank_descending,
    stage1_ceiling,
    stratified_sample_ids,
)
from joint_reachability import solve_coverage_mip
from pooling_and_tidf import active_unit_columns, binary_term_matrix
from residual_budget_selection import build_query_coverage, eval_subset, summarize_budget_acc
from residual_directions import (
    DIM_81,
    RESIDUAL_NAMES,
    ablate_rubber_band,
    aggregate_multi_direction_scores,
    build_label_free_common_directions,
    build_unified_81,
    generate_pooled_directions,
    score_multi_directions,
    select_multi_direction_dynamic,
)
from shared_property_space import (
    compute_relation_and_interactions,
    extract_store_shared_properties,
)
from weight_regions import lp_chebyshev_margin

SCRATCH_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\residual_study"
)


def _safe_unit(v: np.ndarray) -> np.ndarray:
    nrm = float(np.linalg.norm(v))
    return v / nrm if nrm > 1e-12 else np.zeros_like(v)


def _cos_vec(a: np.ndarray, b: np.ndarray) -> float:
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    return float(np.dot(a, b) / (na * nb)) if (na > 1e-12 and nb > 1e-12) else 0.0


def _svd_stats(mat: np.ndarray) -> tuple[dict, np.ndarray, np.ndarray]:
    if len(mat) < 3 or mat.shape[1] == 0:
        return {"rank80": 0, "rank90": 0, "rank95": 0, "participationRatio": 0.0, "cond": 0.0}, np.zeros((0, 0)), np.zeros(0)
    c = mat - mat.mean(axis=0, keepdims=True)
    _, s, vt = np.linalg.svd(c, full_matrices=False)
    e = s ** 2
    tot = float(e.sum())
    if tot <= 1e-15:
        return {"rank80": 0, "rank90": 0, "rank95": 0, "participationRatio": 0.0, "cond": 0.0}, vt, np.zeros(len(e))
    cum = np.cumsum(e) / tot
    pos = s > s[0] * 1e-10
    pr = float((tot ** 2) / max(1e-15, float(np.sum(e ** 2))))
    cond = float(s[0] / max(1e-12, float(s[pos][-1]))) if np.any(pos) else 0.0
    out = {
        "rank80": int(np.searchsorted(cum, 0.80) + 1),
        "rank90": int(np.searchsorted(cum, 0.90) + 1),
        "rank95": int(np.searchsorted(cum, 0.95) + 1),
        "participationRatio": pr,
        "cond": cond,
        "topSingularShares": [float(v) for v in (e[:10] / tot)],
    }
    return out, vt, e / tot


def _two_means_var_red(vecs: np.ndarray) -> float:
    if len(vecs) < 3:
        return 0.0
    cent = vecs.mean(axis=0, keepdims=True)
    sse1 = float(np.sum((vecs - cent) ** 2))
    if sse1 <= 1e-12:
        return 0.0
    pdist = np.sum((vecs[:, None, :] - vecs[None, :, :]) ** 2, axis=2)
    i0, j0 = np.unravel_index(int(np.argmax(pdist)), pdist.shape)
    c1, c2 = vecs[i0].copy(), vecs[j0].copy()
    for _ in range(5):
        d1 = np.sum((vecs - c1) ** 2, axis=1)
        d2 = np.sum((vecs - c2) ** 2, axis=1)
        assign = d1 <= d2
        if np.any(assign):
            c1 = vecs[assign].mean(axis=0)
        if np.any(~assign):
            c2 = vecs[~assign].mean(axis=0)
    sse2 = float(np.sum(np.minimum(np.sum((vecs - c1) ** 2, axis=1), np.sum((vecs - c2) ** 2, axis=1))))
    return max(0.0, 1.0 - sse2 / sse1)


def run_suite_r1_decomp() -> dict:
    """Suite R1: Query vs evidence directions, 6 common A definitions, residual B SVD, and null multimodality."""
    t0 = perf_counter()
    c_query_list: list[np.ndarray] = []
    c_ev_list: list[np.ndarray] = []
    q_corpora: list[str] = []
    a_tidf_list: list[np.ndarray] = []
    a_p90_list: list[np.ndarray] = []
    a_stat_list: list[np.ndarray] = []
    b_pooled_list: list[np.ndarray] = []

    multi_ev_raw: list[np.ndarray] = []
    null_top20_samples: list[np.ndarray] = []
    rng = np.random.default_rng(222)

    for store in iter_english_stores(include_qkv=False):
        sp = extract_store_shared_properties(store["snapshot"], store["content"], store["items"][0]["row"])
        for item in store["items"]:
            row = item["row"]
            gold_any = item["gold"].any(axis=1)
            rel = compute_relation_and_interactions(row, store["content"], item["inv"], sp)
            us = build_unified_81(item["values"][:, :58], rel)
            commons = build_label_free_common_directions(us, item["curves"])
            pooled = generate_pooled_directions(us, store["content"].relations["turn"][np.ix_(item["inv"], item["inv"])], commons["A_tidf"])

            if np.any(gold_any) and np.any(~gold_any):
                neg_mean = us.z81[~gold_any].mean(axis=0)
                c_q = us.z81[gold_any].mean(axis=0) - neg_mean
                c_query_list.append(c_q)
                q_corpora.append(store["corpus"])
                a_tidf_list.append(commons["A_tidf"])
                a_p90_list.append(commons["A_p90_grad"])
                a_stat_list.append(commons["A_static_proj"])
                b_pooled_list.append(pooled["b_second_pass"])

                ev_vecs = us.z81[gold_any] - neg_mean[None, :]
                c_ev_list.extend(list(ev_vecs))
                if len(ev_vecs) >= 3:
                    multi_ev_raw.append(ev_vecs)
                    ord_s0 = np.argsort(-pooled["s0"], kind="stable")[: min(20, len(us.z81))]
                    pick_null = rng.choice(ord_s0, size=min(len(ev_vecs), len(ord_s0)), replace=False)
                    null_top20_samples.append(us.z81[pick_null] - neg_mean[None, :])

    cq = np.vstack(c_query_list)
    ce = np.vstack(c_ev_list)
    a_tidf_m = _safe_unit(np.mean(a_tidf_list, axis=0))
    a_p90_m = _safe_unit(np.mean(a_p90_list, axis=0))
    a_stat_m = _safe_unit(np.mean(a_stat_list, axis=0))

    # Offline reference common directions A
    a_ora_mean = _safe_unit(cq.mean(axis=0))
    a_ora_rob = _safe_unit(np.median(cq, axis=0))
    _, _, vt_cq = np.linalg.svd(cq, full_matrices=False)
    a_ora_pc1 = vt_cq[0] if np.dot(vt_cq[0], a_ora_mean) >= 0 else -vt_cq[0]

    common_defs = {
        "A_oracle_mean": a_ora_mean,
        "A_oracle_robust": a_ora_rob,
        "A_oracle_pc1": a_ora_pc1,
        "A_tidf": a_tidf_m,
        "A_p90_grad": a_p90_m,
        "A_static_proj": a_stat_m,
    }
    common_cos = {
        k1: {k2: _cos_vec(v1, v2) for k2, v2 in common_defs.items()}
        for k1, v1 in common_defs.items()
    }

    # Subtract A_oracle_mean & A_tidf to examine unconstrained B = C - A vs orthogonal B_perp = C - <C,A>A
    def _residual_report(c_mat: np.ndarray, a_vec: np.ndarray, scale_proj: bool = True) -> dict:
        if scale_proj:
            # Project C onto A amplitude cleanly or directly subtract unit A with query projection scale
            alpha = (c_mat @ a_vec)[:, None]
            b_perp = c_mat - alpha * a_vec[None, :]
            mean_alpha = float(np.mean(alpha))
            b_sub = c_mat - mean_alpha * a_vec[None, :]
        else:
            b_sub = c_mat - a_vec[None, :]
            b_perp = b_sub - (b_sub @ a_vec)[:, None] * a_vec[None, :]
        svd_b, vt_b, shares = _svd_stats(b_perp)
        c_norms = np.linalg.norm(c_mat, axis=1)
        b_norms = np.linalg.norm(b_perp, axis=1)
        ratio = b_norms / np.maximum(1e-9, c_norms)

        # Cross-query variance captured by top r residual singular vectors
        tot_var = float(np.sum((b_perp - b_perp.mean(axis=0, keepdims=True)) ** 2))
        cap = {}
        for r in (1, 2, 4, 8, 16):
            cap[f"r{r}"] = float(sum(shares[:r]))
        return {
            "count": len(c_mat),
            "meanCNorm": float(np.mean(c_norms)),
            "meanBNorm": float(np.mean(b_norms)),
            "meanBOverCRatio": float(np.mean(ratio)),
            "fracPositiveAlignToA": float(np.mean((c_mat @ a_vec) > 0)),
            "bSubMeanCosToA": float(np.mean([_cos_vec(row, a_vec) for row in b_sub])),
            "svdPerp": svd_b,
            "basisEnergyCapture": cap,
            "totVar": tot_var,
        }

    # Alignment of label-free pooled residuals B1..B5 with offline residuals B_q = C_q - <C_q, A_tidf> A_tidf
    max_cos_pooled = []
    max_abs_cos_pooled = []
    subspace_capture_pooled = []
    for idx in range(len(cq)):
        a_q = a_tidf_list[idx]
        bq = cq[idx] - float(np.dot(cq[idx], a_q)) * a_q
        bp = b_pooled_list[idx]  # (5, 81)
        coses = [_cos_vec(bp[j], bq) for j in range(len(bp))]
        max_cos_pooled.append(max(coses))
        max_abs_cos_pooled.append(max(abs(x) for x in coses))
        # Orthonormalize bp rows via thin QR for exact 5-D subspace capture
        q_mat_bp, _ = np.linalg.qr(bp.T)
        proj = q_mat_bp @ (q_mat_bp.T @ bq)
        subspace_capture_pooled.append(float(np.linalg.norm(proj) / max(1e-9, np.linalg.norm(bq))))

    # Multimodality check against Null 1 (Unimodal matched-variance Gaussian) and Null 2 (Top-20 random draws)
    obs_var_red_raw = []
    obs_var_red_res = []
    null_gauss_var_red = []
    null_top20_var_red = []
    within_gold_res_cos = []
    for idx_m, ev_vecs in enumerate(multi_ev_raw):
        ev_res = ev_vecs - (ev_vecs @ a_ora_mean)[:, None] * a_ora_mean[None, :]
        obs_var_red_raw.append(_two_means_var_red(ev_vecs))
        obs_var_red_res.append(_two_means_var_red(ev_res))

        # Matched unimodal isotropic Gaussian null around cluster center with matched trace covariance
        sd_iso = float(np.sqrt(np.mean(np.sum((ev_res - ev_res.mean(axis=0, keepdims=True)) ** 2, axis=1)) / DIM_81))
        g_draw = ev_res.mean(axis=0, keepdims=True) + rng.normal(scale=max(1e-6, sd_iso), size=ev_res.shape)
        null_gauss_var_red.append(_two_means_var_red(g_draw))

        nv = null_top20_samples[idx_m]
        nv_res = nv - (nv @ a_ora_mean)[:, None] * a_ora_mean[None, :]
        null_top20_var_red.append(_two_means_var_red(nv_res))

        nrm = np.linalg.norm(ev_res, axis=1, keepdims=True)
        u_ev = ev_res / np.maximum(1e-9, nrm)
        tri = np.triu_indices(len(u_ev), k=1)
        within_gold_res_cos.append(float(np.mean((u_ev @ u_ev.T)[tri])))

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "queryDirections": len(cq),
        "evidenceDirections": len(ce),
        "commonDirectionPairwiseCosine": common_cos,
        "residualsQueryLevel_vs_OracleMean": _residual_report(cq, a_ora_mean),
        "residualsQueryLevel_vs_LabelFreeTidf": _residual_report(cq, a_tidf_m),
        "residualsEvidenceLevel_vs_OracleMean": _residual_report(ce, a_ora_mean),
        "residualsEvidenceLevel_vs_LabelFreeTidf": _residual_report(ce, a_tidf_m),
        "pooledResidualAlignmentToOfflineBq": {
            "meanBestSignedCos": float(np.mean(max_cos_pooled)),
            "meanBestAbsCos": float(np.mean(max_abs_cos_pooled)),
            "meanSubspaceNormCapture5D": float(np.mean(subspace_capture_pooled)),
        },
        "multimodalityNullTest": {
            "ge3GoldQueries": len(multi_ev_raw),
            "obs2MeansVarRed_rawZ81": float(np.mean(obs_var_red_raw)),
            "obs2MeansVarRed_residualB": float(np.mean(obs_var_red_res)),
            "nullMatchedGaussian2MeansVarRed": float(np.mean(null_gauss_var_red)),
            "nullTop20Sample2MeansVarRed": float(np.mean(null_top20_var_red)),
            "excessOverGaussianNull": float(np.mean(obs_var_red_res) - np.mean(null_gauss_var_red)),
            "excessOverTop20Null": float(np.mean(obs_var_red_res) - np.mean(null_top20_var_red)),
            "withinQueryGoldPairwiseCosAfterSubtractA": float(np.mean(within_gold_res_cos)),
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_r1_decomp_structure.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def _eval_batch_topk(x_proj: np.ndarray, gold: np.ndarray, w_mat: np.ndarray, n_gold: int, k: int = 20) -> np.ndarray:
    scores = x_proj @ w_mat
    k_eff = min(k, len(scores))
    idx = np.argpartition(-scores, k_eff - 1, axis=0)[:k_eff]
    out = np.empty(scores.shape[1], dtype=np.float64)
    for b in range(scores.shape[1]):
        out[b] = float(gold[idx[:, b]].any(axis=0).sum()) / n_gold
    return out


def _residual_direction_union(u, a_vec, pooled, gold, n_gold, s_a, s_b_all):
    # Multi-direction k-way union reachability comparison (budgeted to total <= 20 slots!)
    s_multi, _ = score_multi_directions(u, a_vec, pooled["b_second_pass"], gamma=0.5)  # (N, 6)
    ord_dirs = [rank_descending(s_multi[:, j]) for j in range(6)]
    r_single_a = float(gold[ord_dirs[0][:20]].any(axis=0).sum()) / n_gold
    r_single_best_b = max(float(gold[ord_dirs[j][:20]].any(axis=0).sum()) / n_gold for j in range(6))

    # Deduplicated 20-slot multi-direction round-robin union across k = 2, 3, 6 directions
    def _union_k(k_used: int) -> float:
        chosen: list[int] = []
        seen: set[int] = set()
        pos = [0] * k_used
        while len(chosen) < min(20, len(u)):
            progressed = False
            for j in range(k_used):
                while pos[j] < len(ord_dirs[j]) and int(ord_dirs[j][pos[j]]) in seen:
                    pos[j] += 1
                if pos[j] < len(ord_dirs[j]):
                    c_idx = int(ord_dirs[j][pos[j]])
                    pos[j] += 1
                    seen.add(c_idx)
                    chosen.append(c_idx)
                    progressed = True
                    if len(chosen) >= min(20, len(u)):
                        break
            if not progressed:
                break
        return float(gold[np.array(chosen, dtype=np.int64)].any(axis=0).sum()) / n_gold

    # Also check unconstrained top-10 each across 2 best LOCO basis splits (+0.5 b0, -0.5 b0)
    ord_pos = rank_descending(s_a + 0.5 * s_b_all[:, 0])
    ord_neg = rank_descending(s_a - 0.5 * s_b_all[:, 0])
    pair_set = list(dict.fromkeys([*ord_pos[:12].tolist(), *ord_neg[:12].tolist()]))[:20]
    return {
            "singleA_R20": r_single_a,
            "bestSinglePooledDir_R20": r_single_best_b,
            "union2_AB1_slot20": _union_k(2),
            "union3_AB12_slot20": _union_k(3),
            "union6_allPooled_slot20": _union_k(6),
            "splitB1_pos_neg_slot20": float(gold[np.array(pair_set, dtype=np.int64)].any(axis=0).sum()) / n_gold,
    }


def _nested_lower_bound_envelope(recs):
    # Enforce mathematical monotonic lower-bound envelope across nested spaces cleanly while keeping raw bounds explicit
    mono_chain = ("A_only", "A_plus_r1_signed", "A_plus_r2_signed", "A_plus_r4_signed", "A_plus_r8_signed", "A_plus_r16_signed", "Full_81D_signed")
    n_q = len(recs["A_only"])
    for idx_q in range(n_q):
        best_lb = recs["A_only"][idx_q]["rawLower"]
        for name in mono_chain:
            if name in recs and idx_q < len(recs[name]):
                best_lb = max(best_lb, recs[name][idx_q]["rawLower"])
                recs[name][idx_q]["monotoneLowerBound"] = best_lb
        for name in recs:
            if "monotoneLowerBound" not in recs[name][idx_q]:
                recs[name][idx_q]["monotoneLowerBound"] = max(recs[name][idx_q]["rawLower"], recs["A_only"][idx_q]["rawLower"])


def _residual_weight_search(x_act, gold, n_gold, lo_w, hi_w, rng):
    d = x_act.shape[1]
    # Equal-draw (64, 256) and equal-wall-clock (5ms, 20ms) search in this coordinate basis
    w_d = rng.uniform(lo_w, hi_w, size=(d, 256)) if lo_w < 0 else np.abs(rng.normal(size=(d, 256)))
    r_256 = _eval_batch_topk(x_act, gold, w_d, n_gold, 20)
    tb0 = perf_counter()
    r_5ms: list[float] = []
    r_20ms: list[float] = []
    while True:
        wb = rng.uniform(lo_w, hi_w, size=(d, 32)) if lo_w < 0 else np.abs(rng.normal(size=(d, 32)))
        rb = _eval_batch_topk(x_act, gold, wb, n_gold, 20)
        el = (perf_counter() - tb0) * 1000.0
        r_20ms.extend(rb.tolist())
        if el <= 5.0 or not r_5ms:
            r_5ms.extend(rb.tolist())
        if el >= 20.0:
            break
    return r_256, r_5ms, r_20ms


def _collect_residual_samples(sample_ids):
    # First collect per-corpus evidence residuals so every target corpus uses leave-one-corpus-out basis b_1..b_16
    ev_by_corpus: dict[str, list[np.ndarray]] = defaultdict(list)
    sample_items = []
    for store in iter_english_stores(include_qkv=False):
        sp = extract_store_shared_properties(store["snapshot"], store["content"], store["items"][0]["row"])
        for item in store["items"]:
            row = item["row"]
            gold_any = item["gold"].any(axis=1)
            rel = compute_relation_and_interactions(row, store["content"], item["inv"], sp)
            us = build_unified_81(item["values"][:, :58], rel)
            commons = build_label_free_common_directions(us, item["curves"])
            turn_row = store["content"].relations["turn"][np.ix_(item["inv"], item["inv"])]
            pooled = generate_pooled_directions(us, turn_row, commons["A_tidf"])

            if np.any(gold_any) and np.any(~gold_any):
                neg_m = us.z81[~gold_any].mean(axis=0)
                evs = us.z81[gold_any] - neg_m[None, :]
                a0 = commons["A_tidf"]
                ev_res = evs - (evs @ a0)[:, None] * a0[None, :]
                ev_by_corpus[store["corpus"]].extend(list(ev_res))

            if (store["corpus"], row["userId"], row["id"]) in sample_ids:
                sample_items.append((store["corpus"], item["gold"], us, commons, pooled))

    loco_bases: dict[str, np.ndarray] = {}
    for target_c in ev_by_corpus:
        other = np.vstack([v for c, rows in ev_by_corpus.items() if c != target_c for v in rows])
        other_c = other - other.mean(axis=0, keepdims=True)
        _, _, vt = np.linalg.svd(other_c, full_matrices=False)
        loco_bases[target_c] = vt[:16]  # (16, 81)
    return sample_items, loco_bases


def run_suite_r2_mip_residual() -> dict:
    """Suite R2: Low-D residual basis MILP reachability, bounds, multi-dir union, and time-matched search."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    rng = np.random.default_rng(222)

    sample_items, loco_bases = _collect_residual_samples(sample_ids)

    configs = (
        ("A_only", "A", 0.0, 1.0),
        ("B_only_r8", "B", -1.0, 1.0),
        ("A_plus_r1_signed", "AR", -1.0, 1.0),
        ("A_plus_r2_signed", "AR", -1.0, 1.0),
        ("A_plus_r4_signed", "AR", -1.0, 1.0),
        ("A_plus_r8_signed", "AR", -1.0, 1.0),
        ("A_plus_r8_nonneg", "AR", 0.0, 1.0),
        ("A_plus_r8_amp05", "AR", -0.5, 0.5),
        ("A_plus_r16_signed", "AR", -1.0, 1.0),
        ("A_plus_pooled5_signed", "P5", -1.0, 1.0),
        ("Full_81D_signed", "FULL", -1.0, 1.0),
    )
    recs: dict[str, list[dict]] = {c[0]: [] for c in configs}
    multi_union_recs: list[dict] = []

    for corpus, gold, us, commons, pooled in sample_items:
        n_gold = gold.shape[1]
        if n_gold == 0:
            continue
        u = us.u81
        a_vec = commons["A_tidf"]
        basis16 = loco_bases[corpus]

        s_a = u @ a_vec
        s_b_all = u @ basis16.T  # (N, 16)
        s_p5 = u @ pooled["b_second_pass"].T  # (N, 5)

        def _norm_cols(m: np.ndarray) -> np.ndarray:
            c = m - m.mean(axis=0, keepdims=True)
            sc = np.max(np.abs(c), axis=0)
            act = sc > 1e-12
            return np.ascontiguousarray(c[:, act] / sc[act], dtype=np.float64) if np.any(act) else np.zeros((len(m), 0))

        space_mats = {
            "A_only": _norm_cols(s_a[:, None]),
            "B_only_r8": _norm_cols(s_b_all[:, :8]),
            "A_plus_r1_signed": _norm_cols(np.column_stack((s_a, s_b_all[:, :1]))),
            "A_plus_r2_signed": _norm_cols(np.column_stack((s_a, s_b_all[:, :2]))),
            "A_plus_r4_signed": _norm_cols(np.column_stack((s_a, s_b_all[:, :4]))),
            "A_plus_r8_signed": _norm_cols(np.column_stack((s_a, s_b_all[:, :8]))),
            "A_plus_r8_nonneg": _norm_cols(np.column_stack((s_a, s_b_all[:, :8]))),
            "A_plus_r8_amp05": _norm_cols(np.column_stack((s_a, s_b_all[:, :8]))),
            "A_plus_r16_signed": _norm_cols(np.column_stack((s_a, s_b_all[:, :16]))),
            "A_plus_pooled5_signed": _norm_cols(np.column_stack((s_a, s_p5))),
            "Full_81D_signed": _norm_cols(u),
        }

        for cname, kind, lo_w, hi_w in configs:
            x_act = space_mats[cname]
            d = x_act.shape[1]
            if d == 0:
                continue

            if cname == "A_only":
                ord0 = rank_descending(s_a)
                inc = int(gold[ord0[:20]].any(axis=0).sum())
                ub = inc
                opt = True
                w_ref = np.ones(1, dtype=np.float64)
                margin = 0.0
            else:
                mip = solve_coverage_mip(x_act, gold, 20, lo_w, 0.25, 1e-3)
                inc = int(mip["coverage_incumbent"])
                ub = int(mip["upper_bound_int"])
                opt = bool(mip["optimal"])
                w_mip = mip["w_active"]
                if w_mip is not None:
                    top_k = rank_descending(x_act @ w_mip)[:20]
                else:
                    top_k = rank_descending(s_a)[:20]
                neg_k = np.setdiff1d(np.arange(len(x_act)), top_k)[:60]
                margin, w_lp = lp_chebyshev_margin(x_act, top_k, neg_k, lower=lo_w, upper=hi_w)
                w_ref = w_lp if (w_lp is not None and np.linalg.norm(w_lp) > 1e-12) else np.ones(d) / np.sqrt(d)

            r_256, r_5ms, r_20ms = _residual_weight_search(x_act, gold, n_gold, lo_w, hi_w, rng)

            # Perturbation stability at sigma = 0.1
            w_ref_u = _safe_unit(w_ref)
            base_r = float(_eval_batch_topk(x_act, gold, w_ref_u[:, None], n_gold, 20)[0])
            w_p = w_ref_u[:, None] + rng.normal(scale=0.1, size=(d, 32))
            if lo_w >= 0:
                w_p = np.maximum(0.0, w_p)
            stab_01 = float(np.mean(_eval_batch_topk(x_act, gold, w_p, n_gold, 20)) / max(1e-9, base_r)) if base_r > 0 else 1.0

            recs[cname].append(
                {
                    "dim": d,
                    "rawLower": inc / n_gold,
                    "upperBound": ub / n_gold,
                    "gapBound": (ub - inc) / n_gold,
                    "optimal": float(opt),
                    "draw64Max": float(np.max(r_256[:64])),
                    "draw256Max": float(np.max(r_256)),
                    "time5msMax": float(np.max(r_5ms)),
                    "time5msDraws": len(r_5ms),
                    "time20msMax": float(np.max(r_20ms)),
                    "time20msDraws": len(r_20ms),
                    "lpMargin": margin,
                    "stab01": stab_01,
                }
            )

        multi_union_recs.append(_residual_direction_union(u, a_vec, pooled, gold, n_gold, s_a, s_b_all))

    _nested_lower_bound_envelope(recs)

    summary = {}
    for cname, rows in recs.items():
        summary[cname] = {
            k: float(np.mean([r[k] for r in rows]))
            for k in (
                "dim",
                "rawLower",
                "monotoneLowerBound",
                "upperBound",
                "gapBound",
                "optimal",
                "draw64Max",
                "draw256Max",
                "time5msMax",
                "time5msDraws",
                "time20msMax",
                "time20msDraws",
                "lpMargin",
                "stab01",
            )
        }
        summary[cname]["queries"] = len(rows)

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sampleQueries": len(recs["A_only"]),
        "spaces": summary,
        "multiDirectionUnionSlot20": {
            k: float(np.mean([r[k] for r in multi_union_recs]))
            for k in multi_union_recs[0]
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_r2_mip_residual.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def _run_10_way_eval(store_iter, is_zh: bool) -> dict:
    """Shared 10-way control & 6-step rubber-band ablation runner for EN (Suite R3) and ZH (Suite R4)."""
    t0 = perf_counter()
    accs: dict[str, MetricAccumulator] = {}
    ceilings: list[dict[str, float]] = []
    timings: dict[str, list[float]] = defaultdict(list)
    mem_bytes: list[int] = []

    rb_keys = (
        "rb1_base_greedy",
        "rb2_len_linear",
        "rb3_convex_quad",
        "rb4_plus_res_cov",
        "rb5_plus_redundancy",
        "rb6_plus_elastic_stop",
    )
    rb_accs: dict[tuple[int, str], dict[str, list[dict[str, float]]]] = {
        (b, rk): {} for b in CHAR_BUDGETS for rk in rb_keys
    }
    union_stats: list[dict[str, float]] = []

    for store in store_iter:
        if not is_zh:
            sp_store = extract_store_shared_properties(store["snapshot"], store["content"], store["items"][0]["row"])
            timings["extract_M_ms"].append(sp_store.extract_ms / max(1, len(store["items"])))
        for item in store["items"]:
            row = item["row"]
            corpus = store["corpus"]
            content = item["content"] if is_zh else store["content"]
            snap = item["snapshot"] if is_zh else store["snapshot"]
            inv = item["inv"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values58 = item["values"][:, :58]
            curves = item["curves"]
            bin_terms = binary_term_matrix(content, inv)

            if is_zh:
                sp = extract_store_shared_properties(snap, content, row)
                timings["extract_M_ms"].append(sp.extract_ms)
            else:
                sp = sp_store

            rel = compute_relation_and_interactions(row, content, inv, sp)
            us = build_unified_81(values58, rel)
            commons = build_label_free_common_directions(us, curves)
            turn_row = content.relations["turn"][np.ix_(inv, inv)]
            pooled = generate_pooled_directions(us, turn_row, commons["A_tidf"])

            a_vec = commons["A_tidf"]
            s_a = us.u81 @ a_vec
            s_first, _ = score_multi_directions(us.u81, a_vec, pooled["b_first_pass"], gamma=0.5)
            s_sec, score_ms = score_multi_directions(us.u81, a_vec, pooled["b_second_pass"], gamma=0.5)
            s_b_only, _ = score_multi_directions(us.u81, np.zeros_like(a_vec), pooled["b_second_pass"], gamma=1.0)
            s_b_only = s_b_only[:, 1:]  # 5 residual-only scores without A

            # Compute A1_58__p90 exact baseline cleanly
            u58, _, _ = active_unit_columns(values58)
            if u58.shape[1]:
                p90_58 = np.percentile(u58, 90, axis=0)
                s_a1_p90 = np.maximum(0.0, u58 - p90_58[None, :]).mean(axis=1)
            else:
                s_a1_p90 = np.zeros(len(values58))

            agg_sec = aggregate_multi_direction_scores(s_sec)
            agg_first = aggregate_multi_direction_scores(s_first)
            agg_b_only = aggregate_multi_direction_scores(s_b_only)

            # Query coverage & Jaccard for Arm 10 (dynamic multi-direction) & independent 6-step RB ablation
            cov, q_w = build_query_coverage(bin_terms, row["id"], content, sp.term_idf)
            lengths = np.asarray(bin_terms.sum(axis=1), dtype=np.float64).ravel()
            inter = (bin_terms @ bin_terms.T).toarray()
            jac_mat = inter / np.maximum(1.0, lengths[:, None] + lengths[None, :] - inter)
            np.fill_diagonal(jac_mat, 0.0)

            ord_dyn_multi = select_multi_direction_dynamic(s_sec, cov, q_w, jac_mat, limit=100)

            prod_order = np.asarray(row["order"], dtype=np.int64)
            ceilings.append(stage1_ceiling(gold, prod_order, pool_limit=100))
            accs.setdefault("1_prod_order", MetricAccumulator()).add(corpus, evaluate_order(prod_order, gold, sizes, bin_terms))

            arm_scores = {
                "2_best_unsup_A1_58_p90": s_a1_p90,
                "3_A_only_tidf": s_a,
                "3b_A_only_p90grad": us.u81 @ commons["A_p90_grad"],
                "3c_A_only_staticProj": us.u81 @ commons["A_static_proj"],
                "4_B_only_max": agg_b_only["multi_max"],
                "4b_B_only_mean": agg_b_only["multi_mean"],
                "5a_A_plus_B1_resp": s_sec[:, 1],
                "5b_A_plus_B2_rare": s_sec[:, 2],
                "5c_A_plus_B3_prop": s_sec[:, 3],
                "5d_A_plus_B4_addr": s_sec[:, 4],
                "5e_A_plus_B5_spec": s_sec[:, 5],
                "6a_A_plus_multiB_max": agg_sec["multi_max"],
                "6b_A_plus_multiB_mean": agg_sec["multi_mean"],
                "6c_A_plus_multiB_rrf": agg_sec["multi_union_rrf"],
                "6d_A_plus_multiB_roundRobin": agg_sec["multi_round_robin"],
                "7_direct_pool_full": us.u81 @ pooled["w_direct_full"],
                "8_first_pass_B_consensus": agg_first["multi_consensus_p90"],
                "9_second_pass_PA_consensus": agg_sec["multi_consensus_p90"],
            }

            for name, sc in arm_scores.items():
                ord_i = rank_descending(sc)
                accs.setdefault(name, MetricAccumulator()).add(corpus, evaluate_order(ord_i, gold, sizes, bin_terms))
            accs.setdefault("10_multiB_dyn_residual_order", MetricAccumulator()).add(
                corpus, evaluate_order(ord_dyn_multi, gold, sizes, bin_terms)
            )

            sel_4k = select_multi_direction_dynamic(s_sec, cov, q_w, jac_mat, sizes=sizes, budget=4096)
            sel_16k = select_multi_direction_dynamic(s_sec, cov, q_w, jac_mat, sizes=sizes, budget=16000)
            n_g = gold.shape[1]
            # Per-direction independent contribution vs joint 6-direction union (Top-20 / slot-4 per dir)
            dir_ords = [rank_descending(s_sec[:, j]) for j in range(6)]
            union_top4 = np.array(list(dict.fromkeys([int(o[t]) for t in range(min(4, len(s_sec))) for o in dir_ords]))[:20], dtype=np.int64)
            union_stats.append(
                {
                    "goldCount": float(n_g),
                    "hits_A_only_20": float(gold[dir_ords[0][:20]].any(axis=0).sum()),
                    "hits_best_single_20": float(max(gold[o[:20]].any(axis=0).sum() for o in dir_ords)),
                    "hits_joint_union20": float(gold[union_top4].any(axis=0).sum()),
                    "hits_arm10_rb4k": float(gold[sel_4k].any(axis=0).sum()),
                    "hits_arm10_rb16k": float(gold[sel_16k].any(axis=0).sum()),
                }
            )

            # 6-step independent rubber-band budget ablation anchored cleanly on A_only_tidf
            for b in CHAR_BUDGETS:
                rb_map = ablate_rubber_band(s_a, cov, q_w, sizes, jac_mat, budget=b, lam=0.45)
                for rk, chosen in rb_map.items():
                    rb_accs[b, rk].setdefault(corpus, []).append(eval_subset(chosen, gold, sizes, bin_terms))

            timings["first_pass_pool_ms"].append(pooled["timings_ms"]["first_pass_pool_ms"])
            timings["second_pass_PA_pool_ms"].append(pooled["timings_ms"]["second_pass_PA_pool_ms"])
            timings["multi_dir_contract_ms"].append(score_ms)
            timings["relation_R_ms"].append(rel["timings_ms"]["relation_R_ms"])
            mem_bytes.append(pooled["bytes_used"] + rel["bytes_used"])

    tot_g = max(1.0, sum(c["goldCount"] for c in ceilings))
    u_g = max(1.0, sum(u["goldCount"] for u in union_stats))
    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "ceilings": {
            "queries": len(ceilings),
            "goldTurns": int(tot_g),
            "fullCorpusRecallCeiling": float(sum(c["fullCeilingHits"] for c in ceilings) / tot_g),
            "stage1Pool100RecallCeiling": float(sum(c["poolCeilingHits"] for c in ceilings) / tot_g),
            "stage1MissRate": float(1.0 - sum(c["poolCeilingHits"] for c in ceilings) / tot_g),
        },
        "arms": {k: v.summarize() for k, v in accs.items()},
        "multiDirectionContributionSummary": {
            "A_only_R20": float(sum(u["hits_A_only_20"] for u in union_stats) / u_g),
            "bestSingleDir_R20": float(sum(u["hits_best_single_20"] for u in union_stats) / u_g),
            "jointUnion6Dirs_slot20": float(sum(u["hits_joint_union20"] for u in union_stats) / u_g),
            "arm10_multiB_dyn_rb_char4096": float(sum(u["hits_arm10_rb4k"] for u in union_stats) / u_g),
            "arm10_multiB_dyn_rb_char16000": float(sum(u["hits_arm10_rb16k"] for u in union_stats) / u_g),
        },
        "independentRubberBand6StepAblation": {
            f"B{b}_{rk}": summarize_budget_acc(by_c) for (b, rk), by_c in rb_accs.items()
        },
        "timingsMsMean": {k: float(np.mean(v)) for k, v in timings.items()},
        "memoryBytesMean": float(np.mean(mem_bytes)),
        "elapsedSec": perf_counter() - t0,
    }


def run_suite_r3_en_full() -> dict:
    res = _run_10_way_eval(iter_english_stores(include_qkv=False), is_zh=False)
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_r3_full_ablation.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def run_suite_r4_zh_check() -> dict:
    res = _run_10_way_eval(iter_zh_stores(include_qkv=False), is_zh=True)
    res["protocolCaveat"] = "repeated_cross_lingual_check_NOT_unseen_holdout"
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_r4_zh_check.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "3", "4", "all"), default="all")
    args = parser.parse_args()
    if args.suite in ("1", "all"):
        out = run_suite_r1_decomp()
        print("Suite R1 done in", round(out["elapsedSec"], 1), "s")
    if args.suite in ("2", "all"):
        out = run_suite_r2_mip_residual()
        print("Suite R2 done in", round(out["elapsedSec"], 1), "s")
    if args.suite in ("3", "all"):
        out = run_suite_r3_en_full()
        print("Suite R3 done in", round(out["elapsedSec"], 1), "s")
    if args.suite in ("4", "all"):
        out = run_suite_r4_zh_check()
        print("Suite R4 done in", round(out["elapsedSec"], 1), "s")


if __name__ == "__main__":
    main()
