"""Experiments for PR #222 Round 2: Shared Q/M Property Space, Relations, Pooling, and MIP Regions."""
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
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import (
    CHAR_BUDGETS,
    EN_FROZEN,
    EN_TRACE,
    KS,
    MetricAccumulator,
    evaluate_order,
    iter_english_stores,
    rank_descending,
    stage1_ceiling,
    stratified_sample_ids,
)
from joint_reachability import solve_coverage_mip
from pooling_and_tidf import active_unit_columns, binary_term_matrix
from residual_budget_selection import (
    budgeted_residual_selection,
    build_query_coverage,
    eval_subset,
    summarize_budget_acc,
)
from shared_property_space import (
    ADDR_POOL_NAMES,
    COORD_NAMES,
    R_CROSS_NAMES,
    R_LEX_NAMES,
    R_MAT_NAMES,
    R_TEMP_NAMES,
    build_nested_spaces,
    compute_addressing_pool_channels,
    compute_relation_and_interactions,
    extract_store_shared_properties,
    score_nested_ablation,
)
from weight_regions import lp_chebyshev_margin, normalize_matrix_tail

SCRATCH_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\shared_space_study"
)


def _svd_metrics(mat: np.ndarray) -> dict:
    """Compute centered standardized SVD rank, participation ratio, condition number, and spectrum."""
    if len(mat) < 3 or mat.shape[1] == 0:
        return {"rank90": 0, "rank95": 0, "rank99": 0, "participationRatio": 0.0, "cond": 0.0, "activeCols": 0}
    c = mat - mat.mean(axis=0, keepdims=True)
    sd = c.std(axis=0)
    act = sd > 1e-12
    if not np.any(act):
        return {"rank90": 0, "rank95": 0, "rank99": 0, "participationRatio": 0.0, "cond": 0.0, "activeCols": 0}
    z = c[:, act] / sd[act]
    _, s, _ = np.linalg.svd(z, full_matrices=False)
    e = s ** 2
    tot = float(e.sum())
    if tot <= 1e-15:
        return {"rank90": 0, "rank95": 0, "rank99": 0, "participationRatio": 0.0, "cond": 0.0, "activeCols": int(act.sum())}
    cum = np.cumsum(e) / tot
    pos = s > s[0] * 1e-10
    pr = float((tot ** 2) / max(1e-15, float(np.sum(e ** 2))))
    cond = float(s[0] / max(1e-12, float(s[pos][-1]))) if np.any(pos) else 0.0
    return {
        "activeCols": int(act.sum()),
        "rank90": int(np.searchsorted(cum, 0.90) + 1),
        "rank95": int(np.searchsorted(cum, 0.95) + 1),
        "rank99": int(np.searchsorted(cum, 0.99) + 1),
        "participationRatio": pr,
        "cond": cond,
        "topSingularShares": [float(v) for v in (e[:8] / tot)],
    }


def _orth_novelty(base: np.ndarray, extra: np.ndarray) -> float:
    """Fraction of Frobenius norm in centered active `extra` orthogonal to centered active `base`."""
    c_b = base - base.mean(axis=0, keepdims=True)
    c_e = extra - extra.mean(axis=0, keepdims=True)
    b_act = c_b[:, c_b.std(axis=0) > 1e-12]
    e_act = c_e[:, c_e.std(axis=0) > 1e-12]
    if e_act.shape[1] == 0:
        return 0.0
    e_norm = float(np.linalg.norm(e_act))
    if e_norm <= 1e-12:
        return 0.0
    if b_act.shape[1] == 0:
        return 1.0
    coef, _, _, _ = np.linalg.lstsq(b_act, e_act, rcond=None)
    resid = float(np.linalg.norm(e_act - b_act @ coef))
    return min(1.0, max(0.0, resid / e_norm))


def _cosine_rows(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    na = np.linalg.norm(a, axis=1)
    nb = np.linalg.norm(b, axis=1)
    den = np.maximum(1e-12, na * nb)
    return np.sum(a * b, axis=1) / den


def run_suite1_structure() -> dict:
    """Suite 1: Spectral structure, rank, novelty, and 5 relational-direction hypotheses."""
    t0 = perf_counter()
    q_list: list[np.ndarray] = []
    q_valid_list: list[np.ndarray] = []
    d_core_list: list[np.ndarray] = []
    d_lextemp_list: list[np.ndarray] = []
    d_cross_list: list[np.ndarray] = []
    d_a1_list: list[np.ndarray] = []
    m_global_sample: list[np.ndarray] = []
    m_store_svds: list[dict] = []

    space_svds: dict[str, list[dict]] = {k: [] for k in ("R_core", "R_cross", "A1_67", "A4_plus_R", "A5_plus_cross", "A7_full_combo")}
    novelties: dict[str, list[float]] = {"R_core_vs_A1": [], "R_cross_vs_A1": [], "R_cross_vs_R_core": [], "Addr_vs_A1_R": []}

    # Q4 per-channel separation (mean gold z - neg z)
    r_core_names = (*R_LEX_NAMES, *R_TEMP_NAMES, *R_MAT_NAMES)
    core_sep_acc: list[np.ndarray] = []
    cross_sep_acc: list[np.ndarray] = []

    # Q5 multi-gold statistics
    multi_within_cos: list[float] = []
    multi_to_centroid_cos: list[float] = []
    multi_to_neg_cos: list[float] = []
    multi_2means_var_red: list[float] = []

    for store_idx, store in enumerate(iter_english_stores(include_qkv=True)):
        sp = extract_store_shared_properties(store["snapshot"], store["content"], store["items"][0]["row"])
        m16_masked = (sp.m_std_4x4 * sp.m_mask).reshape(-1, 16)
        m_store_svds.append(_svd_metrics(m16_masked))
        if store_idx % 2 == 0:
            m_global_sample.append(m16_masked)

        for q_idx, item in enumerate(store["items"]):
            row = item["row"]
            gold_any = item["gold"].any(axis=1)
            rel = compute_relation_and_interactions(row, store["content"], item["inv"], sp)
            addr, _, _ = compute_addressing_pool_channels(store["content"], item["inv"], rel, sp)

            q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
            q_list.append(q16)

            # Standardize R_core, R_cross, A1_67 per query for comparable directional geometry
            def _z_cols(mat: np.ndarray) -> np.ndarray:
                c = mat - mat.mean(axis=0, keepdims=True)
                sd = c.std(axis=0)
                return np.divide(c, np.maximum(1e-6, sd), out=np.zeros_like(c), where=sd > 1e-12)

            z_rc = _z_cols(rel["r_core"])
            z_rx = _z_cols(rel["r_cross"])
            z_a1 = _z_cols(item["values"])

            if np.any(gold_any) and np.any(~gold_any):
                dc = z_rc[gold_any].mean(axis=0) - z_rc[~gold_any].mean(axis=0)
                dx = z_rx[gold_any].mean(axis=0) - z_rx[~gold_any].mean(axis=0)
                da = z_a1[gold_any].mean(axis=0) - z_a1[~gold_any].mean(axis=0)
                q_valid_list.append(q16)
                d_core_list.append(dc)
                d_lextemp_list.append(dc[:15])
                d_cross_list.append(dx)
                d_a1_list.append(da)
                core_sep_acc.append(dc)
                cross_sep_acc.append(dx)

                # Q5 Multi-gold check on R_core directions
                g_vecs = z_rc[gold_any]
                if len(g_vecs) >= 2:
                    nrm = np.linalg.norm(g_vecs, axis=1, keepdims=True)
                    g_unit = g_vecs / np.maximum(1e-9, nrm)
                    cmat = g_unit @ g_unit.T
                    tri = np.triu_indices(len(g_vecs), k=1)
                    multi_within_cos.append(float(np.mean(cmat[tri])))
                    cent = g_vecs.mean(axis=0, keepdims=True)
                    multi_to_centroid_cos.append(float(np.mean(_cosine_rows(g_vecs, np.repeat(cent, len(g_vecs), axis=0)))))
                    neg_cent = z_rc[~gold_any].mean(axis=0, keepdims=True)
                    multi_to_neg_cos.append(float(np.mean(_cosine_rows(g_vecs, np.repeat(neg_cent, len(g_vecs), axis=0)))))
                    if len(g_vecs) >= 3:
                        sse1 = float(np.sum((g_vecs - cent) ** 2))
                        if sse1 > 1e-9:
                            # Exact 2-means via farthest pair initialization + 5 Lloyd steps
                            pdist = np.sum((g_vecs[:, None, :] - g_vecs[None, :, :]) ** 2, axis=2)
                            i0, j0 = np.unravel_index(int(np.argmax(pdist)), pdist.shape)
                            c1, c2 = g_vecs[i0].copy(), g_vecs[j0].copy()
                            for _ in range(5):
                                d1 = np.sum((g_vecs - c1) ** 2, axis=1)
                                d2 = np.sum((g_vecs - c2) ** 2, axis=1)
                                assign = d1 <= d2
                                if np.any(assign):
                                    c1 = g_vecs[assign].mean(axis=0)
                                if np.any(~assign):
                                    c2 = g_vecs[~assign].mean(axis=0)
                            sse2 = float(np.sum(np.minimum(np.sum((g_vecs - c1) ** 2, axis=1), np.sum((g_vecs - c2) ** 2, axis=1))))
                            multi_2means_var_red.append(max(0.0, 1.0 - sse2 / sse1))

            # Sample SVDs and novelties every 8th query across all 5 corpora
            if q_idx % 4 == 0:
                spaces = build_nested_spaces(item["values"], rel, addr)
                space_svds["R_core"].append(_svd_metrics(rel["r_core"]))
                space_svds["R_cross"].append(_svd_metrics(rel["r_cross"]))
                for sk in ("A1_67", "A4_plus_R", "A5_plus_cross", "A7_full_combo"):
                    space_svds[sk].append(_svd_metrics(spaces[sk]))
                novelties["R_core_vs_A1"].append(_orth_novelty(item["values"], rel["r_core"]))
                novelties["R_cross_vs_A1"].append(_orth_novelty(item["values"], rel["r_cross"]))
                novelties["R_cross_vs_R_core"].append(_orth_novelty(rel["r_core"], rel["r_cross"]))
                novelties["Addr_vs_A1_R"].append(_orth_novelty(spaces["A4_plus_R"], addr))

    q_mat = np.vstack(q_list)
    q_valid = np.vstack(q_valid_list)
    m_pool = np.vstack(m_global_sample)
    d_core = np.vstack(d_core_list)
    d_lt = np.vstack(d_lextemp_list)
    d_cross = np.vstack(d_cross_list)
    d_a1 = np.vstack(d_a1_list)

    def _agg_svds(rows: list[dict]) -> dict:
        return {
            key: float(np.mean([r[key] for r in rows]))
            for key in ("activeCols", "rank90", "rank95", "rank99", "participationRatio", "cond")
        }

    # Q1: Gold direction consistency
    def _dir_stability(d_mat: np.ndarray) -> dict:
        mean_d = d_mat.mean(axis=0)
        mean_norm = float(np.linalg.norm(mean_d))
        spread = float(np.mean(np.linalg.norm(d_mat - mean_d[None, :], axis=1)))
        cos_to_mean = _cosine_rows(d_mat, np.repeat(mean_d[None, :], len(d_mat), axis=0))
        return {
            "queries": len(d_mat),
            "meanDirNorm": mean_norm,
            "meanSpread": spread,
            "snr": mean_norm / max(1e-9, spread),
            "meanCosToGlobalMean": float(np.mean(cos_to_mean)),
            "medianCosToGlobalMean": float(np.median(cos_to_mean)),
            "positiveAlignmentShare": float(np.mean(cos_to_mean > 0.0)),
        }

    # Q2: Query Q similarity vs Gold direction d_core similarity (10,000 random pairs + kNN alignment)
    rng = np.random.default_rng(222)
    n_q = len(q_valid)
    idx_a = rng.integers(0, n_q, size=10000)
    idx_b = rng.integers(0, n_q, size=10000)
    diff_pair = idx_a != idx_b
    idx_a, idx_b = idx_a[diff_pair], idx_b[diff_pair]
    q_pair_cos = _cosine_rows(q_valid[idx_a], q_valid[idx_b])
    d_pair_cos = _cosine_rows(d_core[idx_a], d_core[idx_b])
    sp_res = spearmanr(q_pair_cos, d_pair_cos)

    q_unit = q_valid / np.maximum(1e-9, np.linalg.norm(q_valid, axis=1, keepdims=True))
    d_unit = d_core / np.maximum(1e-9, np.linalg.norm(d_core, axis=1, keepdims=True))
    q_sim = q_unit @ q_unit.T
    np.fill_diagonal(q_sim, -np.inf)
    knn_cos = []
    for i in range(n_q):
        nbrs = np.argpartition(-q_sim[i], 10)[:10]
        nbr_mean = d_unit[nbrs].mean(axis=0)
        nbr_norm = np.linalg.norm(nbr_mean)
        if nbr_norm > 1e-9:
            knn_cos.append(float(np.dot(d_unit[i], nbr_mean / nbr_norm)))
    global_unit_mean = d_unit.mean(axis=0)
    global_unit_mean /= max(1e-9, float(np.linalg.norm(global_unit_mean)))
    baseline_cos = float(np.mean(d_unit @ global_unit_mean))

    # Q4 Top individual cross channels vs diagonal channels
    core_mean_sep = np.mean(np.vstack(core_sep_acc), axis=0)
    cross_mean_sep = np.mean(np.vstack(cross_sep_acc), axis=0)
    cross_top = sorted(
        [(R_CROSS_NAMES[i], float(cross_mean_sep[i]), float(abs(cross_mean_sep[i]))) for i in range(len(R_CROSS_NAMES))],
        key=lambda x: -x[2],
    )[:10]
    core_top = sorted(
        [(r_core_names[i], float(core_mean_sep[i]), float(abs(core_mean_sep[i]))) for i in range(len(r_core_names))],
        key=lambda x: -x[2],
    )[:10]

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "spectralStructure": {
            "Q_global": _svd_metrics(q_mat),
            "M_global_pooled": _svd_metrics(m_pool),
            "M_per_store_mean": _agg_svds(m_store_svds),
            "perQueryMean": {k: _agg_svds(v) for k, v in space_svds.items()},
            "orthogonalNovelty": {k: float(np.mean(v)) for k, v in novelties.items()},
        },
        "q1GoldDirectionStability": {
            "R_core": _dir_stability(d_core),
            "R_lex_temp": _dir_stability(d_lt),
            "R_cross": _dir_stability(d_cross),
            "A1_67": _dir_stability(d_a1),
        },
        "q2QueryToDirectionCorrespondence": {
            "pairsEvaluated": int(len(idx_a)),
            "spearman_cosQ_vs_cosD": float(sp_res.statistic),
            "spearman_pvalue": float(sp_res.pvalue),
            "pearson_cosQ_vs_cosD": float(np.corrcoef(q_pair_cos, d_pair_cos)[0, 1]),
            "knn10Q_dirCos": float(np.mean(knn_cos)),
            "globalMeanDirCos": baseline_cos,
            "knnLiftOverGlobal": float(np.mean(knn_cos) - baseline_cos),
        },
        "q3GoldDifferenceMatrixRank": {
            "D_core_svd": _svd_metrics(d_core),
            "D_cross_svd": _svd_metrics(d_cross),
            "D_a1_svd": _svd_metrics(d_a1),
        },
        "q4CrossPropertyInteraction": {
            "topCoreChannelsBySepZ": [{"name": n, "meanGoldNegZ": s} for n, s, _ in core_top],
            "topCrossChannelsBySepZ": [{"name": n, "meanGoldNegZ": s} for n, s, _ in cross_top],
            "crossOrthogonalToRCore": float(np.mean(novelties["R_cross_vs_R_core"])),
            "crossOrthogonalToA1": float(np.mean(novelties["R_cross_vs_A1"])),
        },
        "q5MultiGoldDistribution": {
            "multiGoldQueries": len(multi_within_cos),
            "meanPairwiseWithinGoldCos": float(np.mean(multi_within_cos)),
            "meanGoldToCentroidCos": float(np.mean(multi_to_centroid_cos)),
            "meanGoldToNegCentroidCos": float(np.mean(multi_to_neg_cos)),
            "ge3GoldQueries": len(multi_2means_var_red),
            "mean2MeansVarReduction": float(np.mean(multi_2means_var_red)),
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_s1_structure.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def run_suite2_ablation_full() -> dict:
    """Suite 2: Full-corpus 2,639-query nested ablation, Route A/B pooling, ceilings, latency, and rubber band."""
    t0 = perf_counter()
    accs: dict[str, MetricAccumulator] = {}
    ceilings: list[dict[str, float]] = []
    stage_timings: dict[str, list[float]] = {
        k: []
        for k in (
            "extract_M_ms",
            "extract_Q_ms",
            "relation_R_ms",
            "cross_ms",
            "pooling_TIDF_ms",
            "scoring_ms",
            "sorting_ms",
            "routeA_ms",
            "routeB_ms",
        )
    }
    mem_bytes_m: list[int] = []
    mem_bytes_r: list[int] = []
    a2_max_score_diffs: list[float] = []

    rb_arms = ("A1_67__p90", "A7_family_balanced")
    rb_accs: dict[tuple[int, str], dict[str, list[dict[str, float]]]] = {
        (b, f"{arm}__{mode}"): {}
        for b in CHAR_BUDGETS
        for arm in rb_arms
        for mode in ("greedy_pack", "rubber_band_quad_l05")
    }

    for store in iter_english_stores(include_qkv=True):
        sp = extract_store_shared_properties(store["snapshot"], store["content"], store["items"][0]["row"])
        stage_timings["extract_M_ms"].append(sp.extract_ms / max(1, len(store["items"])))
        mem_bytes_m.append(sp.bytes_used)

        for item in store["items"]:
            row = item["row"]
            corpus = store["corpus"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values67 = item["values"]
            curves = item["curves"]
            bin_terms = binary_term_matrix(store["content"], item["inv"])

            rel = compute_relation_and_interactions(row, store["content"], item["inv"], sp)
            addr, rscores, atim = compute_addressing_pool_channels(store["content"], item["inv"], rel, sp)
            scores_map, stim = score_nested_ablation(values67, curves, rel, addr, rscores)

            # Record invariant: A2_plus_Q matches A1_67 identically under active-column normalization
            a2_max_score_diffs.append(float(np.max(np.abs(scores_map["A2_plus_Q__p90"] - scores_map["A1_67__p90"]))))

            prod_order = np.asarray(row["order"], dtype=np.int64)
            ceilings.append(stage1_ceiling(gold, prod_order, pool_limit=100))

            for k, v in rel["timings_ms"].items():
                stage_timings[k].append(v)
            for k, v in atim.items():
                stage_timings[k].append(v)
            stage_timings["scoring_ms"].append(stim["scoring_ms"])
            mem_bytes_r.append(rel["bytes_used"] + addr.nbytes)

            # Evaluate production order + all unsupervised arms
            t_sort0 = perf_counter()
            eval_order_prod = evaluate_order(prod_order, gold, sizes, bin_terms)
            accs.setdefault("prod_order", MetricAccumulator()).add(corpus, eval_order_prod)

            sort_elapsed = []
            for arm_name, sc in scores_map.items():
                ts = perf_counter()
                ord_i = rank_descending(sc)
                sort_elapsed.append((perf_counter() - ts) * 1000.0)
                accs.setdefault(arm_name, MetricAccumulator()).add(corpus, evaluate_order(ord_i, gold, sizes, bin_terms))
            stage_timings["sorting_ms"].append(float(np.mean(sort_elapsed)))
            _ = t_sort0

            # Separate independent rubber-band module check (kept strictly apart from ranking arms)
            cov, q_w = build_query_coverage(bin_terms, row["id"], store["content"], sp.term_idf)
            lengths = np.asarray(bin_terms.sum(axis=1), dtype=np.float64).ravel()
            inter = (bin_terms @ bin_terms.T).toarray()
            jac_mat = inter / np.maximum(1.0, lengths[:, None] + lengths[None, :] - inter)
            np.fill_diagonal(jac_mat, 0.0)

            for arm in rb_arms:
                sc = scores_map[arm]
                ord_arm = rank_descending(sc)
                for b in CHAR_BUDGETS:
                    from qkv_factor_replay import character_selection
                    sel_g = character_selection(ord_arm, sizes, b)
                    rb_accs[b, f"{arm}__greedy_pack"].setdefault(corpus, []).append(eval_subset(sel_g, gold, sizes, bin_terms))
                    sel_rb = budgeted_residual_selection(
                        sc, cov, q_w, sizes, jac_mat, b, potential_kind="quadratic", lam=0.5
                    )
                    rb_accs[b, f"{arm}__rubber_band_quad_l05"].setdefault(corpus, []).append(
                        eval_subset(sel_rb, gold, sizes, bin_terms)
                    )

    arm_summaries = {name: acc.summarize() for name, acc in accs.items()}
    total_gold = max(1.0, sum(c["goldCount"] for c in ceilings))
    ceiling_summary = {
        "queries": len(ceilings),
        "goldTurns": int(total_gold),
        "fullCorpusRecallCeiling": float(sum(c["fullCeilingHits"] for c in ceilings) / total_gold),
        "stage1Pool100RecallCeiling": float(sum(c["poolCeilingHits"] for c in ceilings) / total_gold),
        "stage1Pool100AnyCeiling": float(np.mean([c["poolCeilingAny"] for c in ceilings])),
        "stage1Pool100AllCeiling": float(np.mean([c["poolCeilingAll"] for c in ceilings])),
        "stage1MissRate": float(1.0 - sum(c["poolCeilingHits"] for c in ceilings) / total_gold),
    }

    rb_summary = {
        f"B{b}_{arm}": summarize_budget_acc(by_c)
        for (b, arm), by_c in rb_accs.items()
    }

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "ceilings": ceiling_summary,
        "a2QueryConstantMaxScoreDiff": float(np.max(a2_max_score_diffs)),
        "arms": arm_summaries,
        "independentRubberBandModule": rb_summary,
        "timingsMsMean": {k: float(np.mean(v)) for k, v in stage_timings.items()},
        "timingsMsP95": {k: float(np.percentile(v, 95)) for k, v in stage_timings.items()},
        "memoryBytesMean": {
            "storeSharedMBytes": float(np.mean(mem_bytes_m)),
            "queryRelationPlusAddrBytes": float(np.mean(mem_bytes_r)),
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_s2_ablation_full.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def _eval_weight_batch(x_act: np.ndarray, gold: np.ndarray, w_mat: np.ndarray, n_gold: int, k: int = 20) -> np.ndarray:
    """Return recall values for each column weight vector in `w_mat` (d x B)."""
    if w_mat.shape[1] == 0 or x_act.shape[1] == 0 or n_gold == 0:
        return np.zeros(w_mat.shape[1], dtype=np.float64)
    scores = x_act @ w_mat
    # Argpartition top-k along axis 0
    k_eff = min(k, len(scores))
    idx = np.argpartition(-scores, k_eff - 1, axis=0)[:k_eff]
    recalls = np.empty(scores.shape[1], dtype=np.float64)
    for b in range(scores.shape[1]):
        recalls[b] = float(gold[idx[:, b]].any(axis=0).sum()) / n_gold
    return recalls


def run_suite3_mip_regions() -> dict:
    """Suite 3: MIP reachability, polytope mass, fixed-draw vs fixed-time search, Q->region alignment."""
    t0 = perf_counter()
    sample_ids = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=20)
    space_names = (
        "RouteB_R_core",
        "RouteB_R_Addr",
        "A1_58",
        "A1_58_scaled_ctrl",
        "A1_67",
        "A3_plus_M",
        "A4_plus_R",
        "A5_plus_cross",
        "A6_plus_pool_tidf",
        "A7_full_combo",
    )

    records: dict[str, list[dict]] = {s: [] for s in space_names}
    q_vecs_sample: list[np.ndarray] = []
    lp_centers_a4: list[np.ndarray] = []

    sigmas = (0.01, 0.05, 0.1, 0.2, 0.5)
    rng = np.random.default_rng(222)
    scale_vec_58 = np.power(10.0, np.linspace(-2.0, 2.0, 58))

    for store in iter_english_stores(include_qkv=True):
        sp = extract_store_shared_properties(store["snapshot"], store["content"], store["items"][0]["row"])
        for item in store["items"]:
            row = item["row"]
            key = (store["corpus"], row["userId"], row["id"])
            if key not in sample_ids:
                continue

            gold = item["gold"]
            n_gold = gold.shape[1]
            values67 = item["values"]
            rel = compute_relation_and_interactions(row, store["content"], item["inv"], sp)
            addr, rscores, _ = compute_addressing_pool_channels(store["content"], item["inv"], rel, sp)
            scores_map, _ = score_nested_ablation(values67, item["curves"], rel, addr, rscores)

            nested = build_nested_spaces(values67, rel, addr)
            raw_spaces = {
                "RouteB_R_core": rel["r_core"],
                "RouteB_R_Addr": np.column_stack((rel["r_core"], addr)),
                "A1_58": nested["A1_58"],
                "A1_58_scaled_ctrl": nested["A1_58"] * scale_vec_58[None, :],
                "A1_67": nested["A1_67"],
                "A3_plus_M": nested["A3_plus_M"],
                "A4_plus_R": nested["A4_plus_R"],
                "A5_plus_cross": nested["A5_plus_cross"],
                "A6_plus_pool_tidf": nested["A6_plus_pool_tidf"],
                "A7_full_combo": nested["A7_full_combo"],
            }

            nat_map = {
                "RouteB_R_core": "RouteB_R_tidf",
                "RouteB_R_Addr": "RouteB_R_Addr_tidf",
                "A1_58": "A1_58__tidf_cont",
                "A1_58_scaled_ctrl": "A1_58__tidf_cont",
                "A1_67": "A1_67__tidf_cont",
                "A3_plus_M": "A3_plus_M__tidf_cont",
                "A4_plus_R": "A4_plus_R__tidf_cont",
                "A5_plus_cross": "A5_plus_cross__tidf_cont",
                "A6_plus_pool_tidf": "A6_plus_pool_tidf__tidf_cont",
                "A7_full_combo": "A7_family_balanced",
            }

            for sname in space_names:
                raw_mat = raw_spaces[sname]
                if sname == "A1_58_scaled_ctrl":
                    c = raw_mat - raw_mat.mean(axis=0, keepdims=True)
                    scales = np.max(np.abs(c), axis=0)
                    act_cols = scales > 1e-12
                    x_act = c[:, act_cols] / max(1e-12, float(np.median(scales[act_cols]))) if np.any(act_cols) else np.zeros((len(raw_mat), 0))
                else:
                    x_act, act_cols, _ = normalize_matrix_tail(raw_mat)

                d = x_act.shape[1]
                if d == 0 or n_gold == 0:
                    continue

                mip_cone = solve_coverage_mip(x_act, gold, 20, 0.0, 0.25, 1e-3)
                mip_real = solve_coverage_mip(x_act, gold, 20, -1.0, 0.25, 1e-3)
                rec_cone = float(mip_cone["coverage_incumbent"]) / n_gold
                rec_real = float(mip_real["coverage_incumbent"]) / n_gold

                # Natural unsupervised score recall in this space
                sc_nat = scores_map[nat_map[sname]]
                ord_nat = rank_descending(sc_nat)
                rec_nat = float(gold[ord_nat[:20]].any(axis=0).sum()) / n_gold

                # Fixed draw budget (256 draws) across cone, signed, sparse-k
                w_cone = np.abs(rng.normal(size=(d, 256)))
                w_real = rng.normal(size=(d, 256))
                w_sparse = np.zeros((d, 256), dtype=np.float64)
                supports = (1, 4, 8, 16)
                for b in range(256):
                    sup = min(d, supports[b % len(supports)])
                    cols = rng.choice(d, size=sup, replace=False)
                    w_sparse[cols, b] = rng.exponential(size=sup)

                r_cone = _eval_weight_batch(x_act, gold, w_cone, n_gold, 20)
                r_real = _eval_weight_batch(x_act, gold, w_real, n_gold, 20)
                r_sparse = _eval_weight_batch(x_act, gold, w_sparse, n_gold, 20)

                # Fixed wall-clock budget (5 ms & 20 ms) single-core batch search
                tb0 = perf_counter()
                chunk_draws = 32
                r_5ms: list[float] = []
                r_20ms: list[float] = []
                while True:
                    w_b = np.abs(rng.normal(size=(d, chunk_draws)))
                    rb = _eval_weight_batch(x_act, gold, w_b, n_gold, 20)
                    el_ms = (perf_counter() - tb0) * 1000.0
                    r_20ms.extend(rb.tolist())
                    if el_ms <= 5.0 or not r_5ms:
                        r_5ms.extend(rb.tolist())
                    if el_ms >= 20.0:
                        break

                # LP Chebyshev margin and center around best Top-20 partition found
                best_idx_top20 = ord_nat[:20]
                if len(r_cone) and float(np.max(r_cone)) > rec_nat:
                    b_best = int(np.argmax(r_cone))
                    best_idx_top20 = rank_descending(x_act @ w_cone[:, b_best])[:20]
                margin_cone, w_lp = lp_chebyshev_margin(x_act, best_idx_top20, np.setdiff1d(np.arange(len(x_act)), best_idx_top20)[:60], lower=0.0)

                # Perturbation stability around best cone direction
                stab = {}
                if w_lp is not None and np.linalg.norm(w_lp) > 1e-12:
                    w_ref = w_lp / np.linalg.norm(w_lp)
                    base_r = float(_eval_weight_batch(x_act, gold, w_ref[:, None], n_gold, 20)[0])
                    for sig in sigmas:
                        noise = rng.normal(scale=sig, size=(d, 32))
                        w_pert = np.maximum(0.0, w_ref[:, None] + noise)
                        pr = _eval_weight_batch(x_act, gold, w_pert, n_gold, 20)
                        stab[str(sig)] = float(np.mean(pr) / max(1e-9, base_r)) if base_r > 0 else 1.0
                else:
                    w_ref = np.zeros(d, dtype=np.float64)
                    for sig in sigmas:
                        stab[str(sig)] = 0.0

                # Project natural direction via regression onto x_act to measure cosine to LP center
                if np.std(sc_nat) > 1e-12 and np.linalg.norm(w_ref) > 1e-12:
                    sc_z = (sc_nat - sc_nat.mean()) / max(1e-9, sc_nat.std())
                    w_nat_proj, _, _, _ = np.linalg.lstsq(x_act, sc_z, rcond=None)
                    cos_nat_lp = float(np.dot(w_nat_proj, w_ref) / max(1e-12, np.linalg.norm(w_nat_proj) * np.linalg.norm(w_ref)))
                else:
                    cos_nat_lp = 0.0

                # Distinct optimal sets among random draws
                opt_sets = set()
                max_draw_rec = max(float(np.max(r_cone)), float(np.max(r_sparse)))
                for b in np.flatnonzero(r_cone >= max_draw_rec - 1e-9)[:16]:
                    top = tuple(int(v) for v in sorted(rank_descending(x_act @ w_cone[:, b])[:20].tolist()))
                    opt_sets.add(top)

                ref_oracle = max(1e-9, rec_real)
                rec_entry = {
                    "dim": d,
                    "mipConeR20": rec_cone,
                    "mipRealR20": rec_real,
                    "natUnsupR20": rec_nat,
                    "gapNatToCone": rec_cone - rec_nat,
                    "gapNatToReal": rec_real - rec_nat,
                    "natGe90Real": float(rec_nat >= 0.90 * ref_oracle),
                    "natGe95Real": float(rec_nat >= 0.95 * ref_oracle),
                    "draw64ConeMax": float(np.max(r_cone[:64])),
                    "draw256ConeMax": float(np.max(r_cone)),
                    "draw256RealMax": float(np.max(r_real)),
                    "draw256SparseMax": float(np.max(r_sparse)),
                    "massConeGe90": float(np.mean(r_cone >= 0.90 * ref_oracle)),
                    "massRealGe90": float(np.mean(r_real >= 0.90 * ref_oracle)),
                    "massSparseGe90": float(np.mean(r_sparse >= 0.90 * ref_oracle)),
                    "time5msMax": float(np.max(r_5ms)),
                    "time5msDraws": len(r_5ms),
                    "time20msMax": float(np.max(r_20ms)),
                    "time20msDraws": len(r_20ms),
                    "lpMarginCone": margin_cone,
                    "cosNatToLP": cos_nat_lp,
                    "distinctBestTop20Sets": len(opt_sets),
                    "stabilityRatio": stab,
                }
                records[sname].append(rec_entry)

                if sname == "A4_plus_R":
                    w_full = np.zeros(raw_mat.shape[1], dtype=np.float64)
                    if len(w_ref) > 0:
                        w_full[act_cols] = w_ref
                    lp_centers_a4.append(w_full)
                    q_vecs_sample.append((rel["q_std_4x4"] * rel["q_mask"]).reshape(16))

    summary = {}
    for sname, recs in records.items():
        if not recs:
            continue
        agg = {
            k: float(np.mean([r[k] for r in recs]))
            for k in (
                "dim",
                "mipConeR20",
                "mipRealR20",
                "natUnsupR20",
                "gapNatToCone",
                "gapNatToReal",
                "natGe90Real",
                "natGe95Real",
                "draw64ConeMax",
                "draw256ConeMax",
                "draw256RealMax",
                "draw256SparseMax",
                "massConeGe90",
                "massRealGe90",
                "massSparseGe90",
                "time5msMax",
                "time5msDraws",
                "time20msMax",
                "time20msDraws",
                "lpMarginCone",
                "cosNatToLP",
                "distinctBestTop20Sets",
            )
        }
        agg["queries"] = len(recs)
        agg["stabilityMean"] = {str(s): float(np.mean([r["stabilityRatio"][str(s)] for r in recs])) for s in sigmas}
        summary[sname] = agg

    # Q-to-effective-weight-region correspondence (on A4_plus_R shared-space queries)
    q_arr = np.vstack(q_vecs_sample)
    max_len = max(len(c) for c in lp_centers_a4)
    c_arr = np.vstack([np.pad(c, (0, max_len - len(c))) for c in lp_centers_a4])
    idx_a = rng.integers(0, len(q_arr), size=min(4000, len(q_arr) * len(q_arr)))
    idx_b = rng.integers(0, len(q_arr), size=len(idx_a))
    mask_ab = idx_a != idx_b
    q_cos_s = _cosine_rows(q_arr[idx_a[mask_ab]], q_arr[idx_b[mask_ab]])
    w_cos_s = _cosine_rows(c_arr[idx_a[mask_ab]], c_arr[idx_b[mask_ab]])
    sp_qw = spearmanr(q_cos_s, w_cos_s)

    # Leave-one-out kNN weight-center transfer check inside shared-R space (first 23 cols are R_core, matched by A1+R dim=90)
    # Better: check cosine alignment between query's LP center and its Q-kNN mean LP center in Q-normalized A4 dims
    q_unit = q_arr / np.maximum(1e-9, np.linalg.norm(q_arr, axis=1, keepdims=True))
    c_unit = c_arr / np.maximum(1e-9, np.linalg.norm(c_arr, axis=1, keepdims=True))
    q_sim = q_unit @ q_unit.T
    np.fill_diagonal(q_sim, -np.inf)
    knn_w_cos = []
    rand_w_cos = []
    for i in range(len(q_arr)):
        nbrs = np.argpartition(-q_sim[i], 10)[:10]
        mc = c_unit[nbrs].mean(axis=0)
        mc_n = np.linalg.norm(mc)
        if mc_n > 1e-9:
            knn_w_cos.append(float(np.dot(c_unit[i], mc / mc_n)))
        rc = c_unit[rng.choice(len(q_arr), size=10, replace=False)].mean(axis=0)
        rc_n = np.linalg.norm(rc)
        if rc_n > 1e-9:
            rand_w_cos.append(float(np.dot(c_unit[i], rc / rc_n)))

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sampleQueries": len(q_arr),
        "spaces": summary,
        "qToWeightRegionCorrespondence": {
            "spearman_cosQ_vs_cosLP": float(sp_qw.statistic),
            "spearman_pvalue": float(sp_qw.pvalue),
            "knn10Q_weightCenterCos": float(np.mean(knn_w_cos)),
            "random10_weightCenterCos": float(np.mean(rand_w_cos)),
            "liftOverRandom": float(np.mean(knn_w_cos) - np.mean(rand_w_cos)),
        },
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    (SCRATCH_DIR / "exp_s3_mip_regions.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "3", "all"), default="all")
    args = parser.parse_args()
    if args.suite in ("1", "all"):
        s1 = run_suite1_structure()
        print("Suite 1 done in", round(s1["elapsedSec"], 1), "s")
    if args.suite in ("2", "all"):
        s2 = run_suite2_ablation_full()
        print("Suite 2 done in", round(s2["elapsedSec"], 1), "s")
    if args.suite in ("3", "all"):
        s3 = run_suite3_mip_regions()
        print("Suite 3 done in", round(s3["elapsedSec"], 1), "s")


if __name__ == "__main__":
    main()
