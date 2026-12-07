"""Experiments 3 & 4: Effective weight polytopes, stability, Q-region correspondence, and coordinate geometry."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
from scipy.optimize import linprog

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import EN_FOLDS, EN_FROZEN, EN_TRACE, iter_english_stores, rank_descending, stratified_sample_ids
from algebraic_basis import STATIC_CURVE_GROUP
from geometry import read_json
from joint_reachability import solve_coverage_mip
from pooling_and_tidf import active_unit_columns, cov_dedup_weights
from property_factorization import extract_query_vector
from qkv_factor import CHANNELS, Plan, generate
from qkv_factor_replay import STATIC_NAMES
from qkv_offset_retrieval import BASE, offsets_at
from scorecards import evidence_matrix

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\ranking_study\exp3_4_regions_geometry.json"
)
REF_203_PATH = (
    STUDY_DIR.parent.parent.parent
    / "docs/experiments/retrieval/scorecard-qkv-factorization-results-2026-12-06.json"
)
SIGMAS = (0.01, 0.05, 0.1, 0.2, 0.5)


def lp_chebyshev_margin(
    x_act: np.ndarray,
    pos_idx: np.ndarray,
    neg_idx: np.ndarray,
    lower: float,
    upper: float = 1.0,
) -> tuple[float, np.ndarray | None]:
    """Solve LP max_{w in [lower, upper]^d, m} m  s.t.  w^T (x_i - x_j) >= m for i in pos, j in neg."""
    if len(pos_idx) == 0 or len(neg_idx) == 0 or x_act.shape[1] == 0:
        return 0.0, None
    # Build compressed boundary pairs: compare all pos vs top-60 hardest neg or subsample deterministically to keep LP <= 300 rows
    d = x_act.shape[1]
    neg_cap = neg_idx[:60] if len(neg_idx) > 60 else neg_idx
    diffs = (x_act[pos_idx][:, None, :] - x_act[neg_cap][None, :, :]).reshape(-1, d)
    if len(diffs) > 400:
        step = max(1, len(diffs) // 400)
        diffs = diffs[::step][:400]
    n_row = len(diffs)
    a_ub = np.hstack((-diffs, np.ones((n_row, 1), dtype=np.float64)))
    b_ub = np.zeros(n_row, dtype=np.float64)
    c = np.zeros(d + 1, dtype=np.float64)
    c[-1] = -1.0
    bounds = [(lower, upper)] * d + [(-2.0, 2.0)]
    res = linprog(c, A_ub=a_ub, b_ub=b_ub, bounds=bounds, method="highs")
    if not res.success or res.x is None:
        return 0.0, None
    margin = float(res.x[-1])
    w = res.x[:-1]
    return margin, w


def normalize_matrix_tail(raw_cols: np.ndarray, curves_row: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Center and L_inf-scale active columns cleanly."""
    scaled = raw_cols if curves_row is None else raw_cols * curves_row[None, :]
    centered = scaled - scaled.mean(axis=0, keepdims=True)
    scales = np.max(np.abs(centered), axis=0)
    active = scales > 1e-12
    if not np.any(active):
        return np.zeros((len(raw_cols), 0), dtype=np.float64), active, np.zeros(0, dtype=np.float64)
    x_act = np.ascontiguousarray(centered[:, active] / scales[active], dtype=np.float64)
    return x_act, active, scales[active]


def region_geometry_and_mass(
    x_act: np.ndarray,
    gold: np.ndarray,
    ids: np.ndarray,
    seed: int,
    n_draws: int = 500,
) -> dict:
    """Inspect feasible optimal polytope, multi-regions, mass under cone/real & sparse/isotropic, and stability."""
    n_gold = gold.shape[1]
    if x_act.shape[1] == 0 or n_gold == 0:
        return {"skipped": True}
    rng = np.random.default_rng(seed)

    # Solve exact MIP bounds in cone [0, 1] and real [-1, 1]
    mip_cone = solve_coverage_mip(x_act, gold, 20, 0.0, 0.25, 1e-3)
    mip_real = solve_coverage_mip(x_act, gold, 20, -1.0, 0.25, 1e-3)

    # Local SVD basis of x_act
    u, s, vt = np.linalg.svd(x_act, full_matrices=False)
    rank = int(np.sum(s > s[0] * 1e-10)) if len(s) and s[0] > 0 else 0
    cond = float(s[0] / max(1e-12, s[rank - 1])) if rank > 0 else 0.0

    # Isotropic draws in R^rank mapped to unconstrained R^d + half-normal cone + sparse-k
    draws_real = (vt[:rank].T @ (rng.normal(size=(rank, n_draws)) / s[:rank, None])) if rank > 0 else np.zeros((x_act.shape[1], n_draws))
    draws_cone = np.abs(rng.normal(size=(x_act.shape[1], n_draws)))
    scores_real = x_act @ draws_real
    scores_cone = x_act @ draws_cone

    # Sparse-k draws matching qkv_offset_retrieval protocol (64 draws, supports 1,4,8,16)
    sparse_w = np.zeros((x_act.shape[1], 64), dtype=np.float64)
    d = x_act.shape[1]
    supports = (1, 4, 8, 16)
    for idx in range(64):
        sup = min(d, supports[idx % len(supports)])
        cols = rng.choice(d, size=sup, replace=False)
        sparse_w[cols, idx] = rng.exponential(size=sup)
        sparse_w[:, idx] /= max(1e-12, float(np.max(np.abs(sparse_w[:, idx]))))
    scores_sparse = x_act @ sparse_w

    def eval_draws(score_mat: np.ndarray, weights_mat: np.ndarray, lower_bound: float) -> dict:
        if score_mat.shape[1] == 0:
            return {"best": 0, "mass100": 0.0, "mass90": 0.0, "distinctOptSets": 0, "chebyshevMargin": 0.0}
        orders = np.lexsort((np.broadcast_to(ids[:, None], score_mat.shape), -score_mat), axis=0)
        top20 = orders[:20]  # shape (20, draws)
        covs = np.array([int(gold[top20[:, j]].any(axis=0).sum()) for j in range(score_mat.shape[1])])
        best = int(covs.max())
        if best == 0:
            return {
                "best": 0,
                "mass100": 1.0,
                "mass90": 1.0,
                "distinctOptSets": 1,
                "chebyshevMargin": 0.0,
                "weightsMat": weights_mat,
                "covs": covs,
                "top20": top20,
            }
        opt_idx = np.flatnonzero(covs == best)
        near_idx = np.flatnonzero(covs >= np.ceil(0.9 * best - 1e-9))
        opt_sigs = {frozenset(np.flatnonzero(gold[top20[:, j]].any(axis=0)).tolist()) for j in opt_idx}
        # Chebyshev center around best sampled order (or MIP replay if higher)
        rep = int(opt_idx[0])
        s20 = top20[:, rep]
        pos_hit = s20[gold[s20].any(axis=1)]
        neg_out = np.setdiff1d(np.arange(len(gold)), s20, assume_unique=True)
        # Hardest negatives sorted descending by best draw score
        neg_sorted = neg_out[np.argsort(-score_mat[neg_out, rep])]
        margin_rec, w_center = lp_chebyshev_margin(x_act, pos_hit, neg_sorted, lower_bound)
        return {
            "best": best,
            "mass100": float(len(opt_idx) / score_mat.shape[1]),
            "mass90": float(len(near_idx) / score_mat.shape[1]),
            "distinctOptSets": len(opt_sigs),
            "chebyshevMargin": margin_rec,
            "centerWeight": w_center,
            "bestSampleWeight": weights_mat[:, rep],
            "bestTop20Sig": opt_sigs,
            "covs": covs,
            "nearWeights": weights_mat[:, near_idx[:5]],
        }

    st_cone = eval_draws(scores_cone, draws_cone, 0.0)
    st_real = eval_draws(scores_real, draws_real, -1.0)
    st_sparse = eval_draws(scores_sparse, sparse_w, 0.0)

    # Stability under Gaussian perturbation around Chebyshev center (real domain)
    stability = {}
    w0 = st_real.get("centerWeight")
    if w0 is not None and np.linalg.norm(w0) > 1e-12 and st_real["best"] > 0:
        w_unit = w0 / np.linalg.norm(w0)
        base_ord = rank_descending(x_act @ w_unit, ids)[:20]
        base_cov = max(1, int(gold[base_ord].any(axis=0).sum()))
        for sig in SIGMAS:
            pert = w_unit[:, None] + rng.normal(scale=sig / max(1.0, np.sqrt(d)), size=(d, 20))
            p_sc = x_act @ pert
            p_cov = []
            for j in range(20):
                p_ord = rank_descending(p_sc[:, j], ids)[:20]
                p_cov.append(int(gold[p_ord].any(axis=0).sum()) / base_cov)
            stability[str(sig)] = float(np.mean(p_cov))

    return {
        "nGold": n_gold,
        "activeCols": int(d),
        "rank": rank,
        "cond": cond,
        "mipConeLower": int(mip_cone["coverage_incumbent"]),
        "mipConeUpper": int(mip_cone["upper_bound_int"]),
        "mipRealLower": int(mip_real["coverage_incumbent"]),
        "mipRealUpper": int(mip_real["upper_bound_int"]),
        "coneMass100": st_cone["mass100"],
        "coneMass90": st_cone["mass90"],
        "coneDistinctRegions": st_cone["distinctOptSets"],
        "coneChebyshevMargin": st_cone["chebyshevMargin"],
        "realMass100": st_real["mass100"],
        "realMass90": st_real["mass90"],
        "realDistinctRegions": st_real["distinctOptSets"],
        "realChebyshevMargin": st_real["chebyshevMargin"],
        "sparse64Best": st_sparse["best"],
        "sparse64Mass90": st_sparse["mass90"],
        "stability": stability,
        "_realCenter": st_real.get("centerWeight"),
        "_realNearWeights": st_real.get("nearWeights"),
        "_realBest": st_real["best"],
    }


def _summarize_coordinate_regions(coord_records):
    # Summarize coordinate systems
    coord_summary = {}
    for arm_name, recs in coord_records.items():
        valid = [r for r in recs if not r.get("skipped")]
        coord_summary[arm_name] = {
            "queries": len(valid),
            "activeColsMedian": float(np.median([r["activeCols"] for r in valid])),
            "rankMedian": float(np.median([r["rank"] for r in valid])),
            "condMedian": float(np.median([r["cond"] for r in valid])),
            "mipConeBestMeanRatio": float(np.mean([r["mipConeLower"] / max(1, r["nGold"]) for r in valid])),
            "mipRealBestMeanRatio": float(np.mean([r["mipRealLower"] / max(1, r["nGold"]) for r in valid])),
            "coneMass100Mean": float(np.mean([r["coneMass100"] for r in valid])),
            "coneMass90Mean": float(np.mean([r["coneMass90"] for r in valid])),
            "coneDistinctRegionsMean": float(np.mean([r["coneDistinctRegions"] for r in valid])),
            "coneDistinctRegionsMax": int(max(r["coneDistinctRegions"] for r in valid)),
            "coneChebyshevMarginMean": float(np.mean([r["coneChebyshevMargin"] for r in valid])),
            "realMass100Mean": float(np.mean([r["realMass100"] for r in valid])),
            "realMass90Mean": float(np.mean([r["realMass90"] for r in valid])),
            "realDistinctRegionsMean": float(np.mean([r["realDistinctRegions"] for r in valid])),
            "realChebyshevMarginMean": float(np.mean([r["realChebyshevMargin"] for r in valid])),
            "sparse64RecallMean": float(np.sum([r["sparse64Best"] for r in valid]) / max(1, sum(r["nGold"] for r in valid))),
            "sparse64Mass90Mean": float(np.mean([r["sparse64Mass90"] for r in valid])),
            "stabilityCurve": {
                str(sig): float(np.mean([r["stability"][str(sig)] for r in valid if str(sig) in r["stability"]]))
                for sig in SIGMAS
            },
            "evalMsMedian": float(np.median([r["elapsedMs"] for r in valid])),
        }
    return coord_summary


def _query_region_correspondence(query_items):
    # Experiment 4: Q-similarity vs Effective-Region Correspondence (within-corpus paired test, zero manual categories)
    q_mat = np.vstack([it["qVec"] for it in query_items])
    q_std = (q_mat - q_mat.mean(axis=0)) / np.maximum(1e-6, q_mat.std(axis=0))
    nn_transfer = []
    rand_transfer = []
    rng = np.random.default_rng(222)
    by_c: dict[str, list[int]] = {}
    for idx, it in enumerate(query_items):
        by_c.setdefault(it["corpus"], []).append(idx)
    for corpus, idxs in by_c.items():
        if len(idxs) < 6:
            continue
        sub_q = q_std[idxs]
        dists = np.linalg.norm(sub_q[:, None, :] - sub_q[None, :, :], axis=2)
        np.fill_diagonal(dists, np.inf)
        for pos, i_src in enumerate(idxs):
            nn_pos = np.argsort(dists[pos])[:3]
            other_pos = [p for p in range(len(idxs)) if p != pos and p not in nn_pos]
            if not other_pos:
                continue
            r_pos = rng.choice(other_pos, size=min(3, len(other_pos)), replace=False)
            for group_out, cand_list in ((nn_transfer, nn_pos), (rand_transfer, r_pos)):
                for tgt_p in cand_list:
                    j_tgt = idxs[int(tgt_p)]
                    it1, it2 = query_items[i_src], query_items[j_tgt]
                    # Map it1's Chebyshev center vector to 58-D and test on it2
                    w58 = np.zeros(58, dtype=np.float64)
                    w58[it1["fullMask"]] = it1["center"]
                    w2_sub = w58[it2["fullMask"]]
                    if np.linalg.norm(w2_sub) < 1e-12 or it2["best"] == 0:
                        continue
                    ord_cross = rank_descending(it2["x58"] @ w2_sub, it2["ids"])
                    cov_cross = int(it2["gold"][ord_cross[:20]].any(axis=0).sum())
                    ratio = cov_cross / it2["best"]
                    # Cosine in 58-D
                    w2_58 = np.zeros(58, dtype=np.float64)
                    w2_58[it2["fullMask"]] = it2["center"]
                    cos = float(np.dot(w58, w2_58) / (np.linalg.norm(w58) * np.linalg.norm(w2_58)))
                    group_out.append((ratio, float(cov_cross >= np.ceil(0.9 * it2["best"] - 1e-9)), cos))

    nn_arr = np.asarray(nn_transfer)
    rand_arr = np.asarray(rand_transfer)
    diff_obs = float(nn_arr[:, 0].mean() - rand_arr[:, 0].mean())
    combined = np.concatenate((nn_arr[:, 0], rand_arr[:, 0]))
    n_nn = len(nn_arr)
    perm_ge = 0
    for _ in range(1000):
        shuf = rng.permutation(combined)
        if float(shuf[:n_nn].mean() - shuf[n_nn:].mean()) >= diff_obs:
            perm_ge += 1
    p_val = float((perm_ge + 1) / 1001)
    return nn_arr, rand_arr, p_val


def run_experiment() -> dict:
    """Run Experiments 3 & 4 across the 150-query stratified English sample."""
    started = perf_counter()
    sample_keys = stratified_sample_ids(EN_TRACE, EN_FROZEN, per_corpus=30)
    ref203 = read_json(REF_203_PATH)
    generated_idx = np.asarray([i for i in ref203["ablationColumns"]["expanded"] if i >= BASE], dtype=int)
    graphs = tuple(dict.fromkeys(generate()))
    curves_idx_67 = np.r_[STATIC_CURVE_GROUP, np.zeros(67 - 58, dtype=int)]
    curves_idx_all = np.r_[STATIC_CURVE_GROUP, np.zeros(BASE + len(graphs) - 58, dtype=int)]
    lane = [STATIC_NAMES.index(n) for n in CHANNELS]

    coord_records: dict[str, list[dict]] = {k: [] for k in ("orig16", "old53", "prior62", "menu203", "offset_full")}
    query_items: list[dict] = []
    dyn_proj_records: list[dict] = []

    q_counter = 0
    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        match = store["match"]
        n_mem = len(snap["ordinal"])
        term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
        rare_thresh = float(np.median(term_idf[content.df > 0])) if np.any(content.df > 0) else 0.0
        plan = Plan(graphs, match)

        for item in store["items"]:
            row = item["row"]
            key = (corpus, row["userId"], row["id"])
            if key not in sample_keys:
                continue
            q_counter += 1
            ids = item["ids"]
            inv = item["inv"]
            gold = item["gold"]
            values67 = item["values"]
            curves = item["curves"]

            # Build 283-col matrix including generated menu203
            lookup = dict(zip(STATIC_NAMES, values67[ids].T, strict=True))
            gen_cand = plan.execute(lookup, content.relations)
            values283 = np.column_stack((values67, gen_cand[inv]))
            source_full = values283[np.ix_(ids, lane)]
            q_radius = int(match.offsets[-1]) if len(match.offsets) else 0
            taps_full, _ = offsets_at(match, source_full, ids, q_radius)

            x16, act16, _ = normalize_matrix_tail(values67[:, :16], curves[25, curves_idx_67[:16]])
            x58, act58, sc58 = normalize_matrix_tail(values67[:, :58], curves[25, STATIC_CURVE_GROUP])
            x67, act67, sc67 = normalize_matrix_tail(values67[:, :67], curves[25, curves_idx_67])
            m203_cols = np.r_[np.arange(BASE), generated_idx]
            x203, _, _ = normalize_matrix_tail(values283[:, m203_cols], curves[25, curves_idx_all[m203_cols]])
            xoff, _, _ = normalize_matrix_tail(np.column_stack((values67, taps_full * curves[25, 0])))

            for arm_name, x_mat in (
                ("orig16", x16),
                ("old53", x58),
                ("prior62", x67),
                ("menu203", x203),
                ("offset_full", xoff),
            ):
                n_draws = 500 if arm_name in ("old53", "prior62") else 200
                t_a = perf_counter()
                info = region_geometry_and_mass(x_mat, gold, ids, seed=3000 + q_counter, n_draws=n_draws)
                info["elapsedMs"] = (perf_counter() - t_a) * 1000.0
                if arm_name != "old53":
                    info.pop("_realCenter", None)
                    info.pop("_realNearWeights", None)
                coord_records[arm_name].append(info)

            # Query property & projection of unsupervised dynamic rankers into 58-D active weight space
            q_vec = extract_query_vector(row, content, term_idf, rare_thresh)
            old_info = coord_records["old53"][-1]
            if not old_info.get("skipped") and old_info.get("_realCenter") is not None:
                u58, z58, active_tidf = active_unit_columns(values67[:, :58])
                if np.all(act58 == active_tidf):
                    w_cont = np.log((len(u58) + 1.0) / (u58.sum(axis=0) + 1.0))
                    w_cont_sum = float(w_cont.sum()) or 1.0
                    w_dedup = cov_dedup_weights(z58, w_cont, ridge=0.25)
                    ptp_raw = np.maximum(1e-6, np.ptp(values67[:, :58][:, act58], axis=0))
                    sd_raw = np.maximum(1e-6, values67[:, :58][:, act58].std(axis=0))
                    curve_act = np.maximum(1e-12, curves[25, STATIC_CURVE_GROUP][act58])
                    w_proj_cont = ((w_cont / w_cont_sum) / ptp_raw) * sc58 / curve_act
                    w_proj_dedup = (w_dedup / sd_raw) * sc58 / curve_act
                    w_opt = old_info["_realCenter"]
                    w_opt_u = w_opt / max(1e-12, np.linalg.norm(w_opt))
                    best_cov = max(1, old_info["_realBest"])
                    rec_proj = {"corpus": corpus}
                    for p_tag, w_vec in (("cont", w_proj_cont), ("dedup", w_proj_dedup)):
                        w_u = w_vec / max(1e-12, np.linalg.norm(w_vec))
                        sc_dyn = x58 @ w_u
                        ord_dyn = rank_descending(sc_dyn, ids)
                        cov_dyn = int(gold[ord_dyn[:20]].any(axis=0).sum())
                        rec_proj[p_tag] = {
                            "cos": float(np.dot(w_u, w_opt_u)),
                            "absCos": float(abs(np.dot(w_u, w_opt_u))),
                            "hits90": float(cov_dyn >= np.ceil(0.9 * best_cov - 1e-9)),
                            "hits100": float(cov_dyn >= best_cov),
                            "covRatio": float(cov_dyn / best_cov),
                            "signedMargin": float(sc_dyn[ord_dyn[19]] - sc_dyn[ord_dyn[20]]) if len(ord_dyn) > 20 else 0.0,
                        }
                    dyn_proj_records.append(rec_proj)

                query_items.append(
                    {
                        "corpus": corpus,
                        "qVec": q_vec,
                        "x58": x58,
                        "gold": gold,
                        "ids": ids,
                        "center": old_info["_realCenter"],
                        "nearWeights": old_info["_realNearWeights"],
                        "best": old_info["_realBest"],
                        "fullMask": act58,
                    }
                )
            # Release heavy arrays in old_info after copying into query_items
            coord_records["old53"][-1].pop("_realCenter", None)
            coord_records["old53"][-1].pop("_realNearWeights", None)

    nn_arr, rand_arr, p_val = _query_region_correspondence(query_items)

    coord_summary = _summarize_coordinate_regions(coord_records)

    out = {
        "runAt": datetime.now(timezone.utc).isoformat(),
        "elapsedSeconds": perf_counter() - started,
        "sampleQueries": len(query_items),
        "coordinateGeometry": coord_summary,
        "queryRegionCorrespondence": {
            "nnPairs": len(nn_arr),
            "randPairs": len(rand_arr),
            "nnCrossTransferCovRatio": float(nn_arr[:, 0].mean()),
            "randCrossTransferCovRatio": float(rand_arr[:, 0].mean()),
            "nnHits90PctRate": float(nn_arr[:, 1].mean()),
            "randHits90PctRate": float(rand_arr[:, 1].mean()),
            "nnWeightCosine": float(nn_arr[:, 2].mean()),
            "randWeightCosine": float(rand_arr[:, 2].mean()),
            "permutationPValue1k": p_val,
        },
        "unsupervisedProjectionToRegions": {
            "count": len(dyn_proj_records),
            **{
                p_tag: {
                    "meanCosToChebyshev": float(np.mean([r[p_tag]["cos"] for r in dyn_proj_records])),
                    "meanAbsCosToChebyshev": float(np.mean([r[p_tag]["absCos"] for r in dyn_proj_records])),
                    "hits90PctOptRate": float(np.mean([r[p_tag]["hits90"] for r in dyn_proj_records])),
                    "hits100PctOptRate": float(np.mean([r[p_tag]["hits100"] for r in dyn_proj_records])),
                    "meanCovRatioToBest": float(np.mean([r[p_tag]["covRatio"] for r in dyn_proj_records])),
                    "meanSignedMargin": float(np.mean([r[p_tag]["signedMargin"] for r in dyn_proj_records])),
                }
                for p_tag in ("cont", "dedup")
            },
        },
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return out


if __name__ == "__main__":
    res = run_experiment()
    print(f"Exp3&4 done in {res['elapsedSeconds']:.1f}s (queries={res['sampleQueries']})")
    for arm, s in res["coordinateGeometry"].items():
        print(
            f"  {arm:12s} cols={s['activeColsMedian']:5.1f} rank={s['rankMedian']:4.1f} "
            f"cond={s['condMedian']:7.1f} coneM90={s['coneMass90Mean']:.3f} realM90={s['realMass90Mean']:.3f} "
            f"reg={s['coneDistinctRegionsMean']:.2f} sparse64={s['sparse64RecallMean']:.3f} ms={s['evalMsMedian']:.1f}"
        )
    print("Q<->Region:", res["queryRegionCorrespondence"])
    print("Unsup Proj:", res["unsupervisedProjectionToRegions"])
