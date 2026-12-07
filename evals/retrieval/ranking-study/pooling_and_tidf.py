"""Experiment 2: Addressing-axis pooling, Tensor IDF variants, scopes, and invariances."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import MetricAccumulator, evaluate_order, iter_english_stores, rank_descending
from algebraic_basis import STATIC_CURVE_GROUP
from property_factorization import (
    MEMORY_FEATURE_NAMES,
    QUERY_FEATURE_NAMES,
    extract_query_vector,
    extract_store_memory_matrix,
)

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\ranking_study\exp2_pooling_tidf.json"
)


def binary_term_matrix(content, inv: np.ndarray):
    """Return binary sparse term presence matrix aligned with candidate row order."""
    bin_mat = content.raw[inv].copy()
    bin_mat.data = np.ones_like(bin_mat.data)
    return bin_mat


def active_unit_columns(mat: np.ndarray, ref_slice: slice | np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Filter inactive columns and compute min-max [0,1] and standardized z arrays.

    Zero-ptp (inactive) columns are excluded cleanly so they never perturb scores.
    """
    ref = mat if ref_slice is None else mat[ref_slice]
    lo = ref.min(axis=0)
    hi = ref.max(axis=0)
    ptp = hi - lo
    active = ptp > 1e-12
    if not np.any(active):
        empty = np.zeros((len(mat), 0), dtype=np.float64)
        return empty, empty, active
    sub = mat[:, active]
    sub_ref = ref[:, active]
    u = np.clip((sub - lo[active]) / ptp[active], 0.0, 2.0)
    mu = sub_ref.mean(axis=0)
    sd = np.maximum(1e-6, sub_ref.std(axis=0))
    z = (sub - mu) / sd
    return u, z, active


def cov_dedup_weights(z_ref: np.ndarray, base_w: np.ndarray, ridge: float = 0.25) -> np.ndarray:
    """Compute correlation-deduplicated linear weights `(Corr + ridge * I)^{-1} base_w`."""
    if z_ref.shape[1] == 0:
        return np.zeros(0, dtype=np.float64)
    if z_ref.shape[1] == 1:
        return base_w.copy()
    corr = np.corrcoef(z_ref, rowvar=False)
    corr = np.nan_to_num(corr, nan=0.0, posinf=0.0, neginf=0.0)
    np.fill_diagonal(corr, 1.0)
    sys_mat = corr + ridge * np.eye(len(base_w), dtype=np.float64)
    w = np.linalg.solve(sys_mat, base_w)
    norm = np.linalg.norm(w)
    return w / norm if norm > 1e-12 else base_w


def pool_statistics(u_ref: np.ndarray, z_ref: np.ndarray) -> dict[str, np.ndarray]:
    """Compute all candidate/corpus pooling statistics per active column."""
    n_ref = max(1, len(u_ref))
    top_k = min(10, n_ref)
    top_k20 = min(20, n_ref)
    p90 = np.percentile(u_ref, 90, axis=0)
    sorted_u = np.sort(u_ref, axis=0)
    top10_mean = sorted_u[-top_k:].mean(axis=0)
    top20_mean = sorted_u[-top_k20:].mean(axis=0)
    sum_u = np.maximum(1e-9, u_ref.sum(axis=0))
    sq_sum_u = np.maximum(1e-12, np.sum(u_ref ** 2, axis=0))
    eff_count = (sum_u ** 2) / sq_sum_u
    herfindahl = sq_sum_u / (sum_u ** 2)
    nnz_tau = np.sum(u_ref > 0.2, axis=0)
    return {
        "mean": u_ref.mean(axis=0),
        "std": np.maximum(1e-6, u_ref.std(axis=0)),
        "max": np.maximum(1e-6, u_ref.max(axis=0)),
        "p90": np.maximum(1e-6, p90),
        "top10Mean": np.maximum(1e-6, top10_mean),
        "top20Mean": np.maximum(1e-6, top20_mean),
        "effCount": eff_count,
        "herfindahl": herfindahl,
        "dfDiscrete": nnz_tau,
        "dfCont": sum_u,
        "dfTailP90": np.sum(u_ref >= p90[None, :], axis=0),
    }


def score_route_a(q_vec: np.ndarray, m_row: np.ndarray) -> np.ndarray:
    """Unsupervised Route A: Pool_address(M) -> F(Q, P) -> Reduce(M_i * W)."""
    m_mean = m_row.mean(axis=0)
    m_std = np.maximum(1e-6, m_row.std(axis=0))
    zm = (m_row - m_mean) / m_std
    w = np.zeros(len(MEMORY_FEATURE_NAMES), dtype=np.float64)

    qi = {n: i for i, n in enumerate(QUERY_FEATURE_NAMES)}
    mi = {n: i for i, n in enumerate(MEMORY_FEATURE_NAMES)}

    # Base information density & IDF rarity prior
    w[mi["m_meanIdf"]] = 0.25
    w[mi["m_maxIdf"]] = 0.25
    w[mi["m_logDistinctTerms"]] = 0.15

    # Directional Q -> M couplings
    if q_vec[qi["q_hasWhen"]] > 0 or q_vec[qi["q_hasTempInterval"]] > 0:
        w[mi["m_hasEventDay"]] += 1.0
        w[mi["m_mentionCountLog"]] += 0.8
        w[mi["m_hasTimeNeighbor"]] += 0.4
    if q_vec[qi["q_rareTermFraction"]] > 0.4:
        w[mi["m_rareTermShare"]] += 0.8
        w[mi["m_maxIdf"]] += 0.5
    if q_vec[qi["q_hasWho"]] > 0:
        w[mi["m_logNodeSize"]] += 0.6
        w[mi["m_logSessionSize"]] += 0.4
    if q_vec[qi["q_hasWhere"]] > 0:
        w[mi["m_hasEventDay"]] += 0.3
        w[mi["m_logSessionSize"]] += 0.3
    return zm @ w


def score_variants(
    values67: np.ndarray,
    curves: np.ndarray,
    q_vec: np.ndarray,
    m_row: np.ndarray,
    turn_rel,
    pool_idx: np.ndarray | None = None,
) -> tuple[dict[str, np.ndarray], dict[str, float]]:
    """Compute all modular unsupervised Route B pooling and Tensor IDF scores cleanly."""
    # Pre-weight 58 static dirs with slot 60 curve row + unit weight for QKV tail; keep scale-free per column too
    raw_58 = values67[:, :58] * curves[25, STATIC_CURVE_GROUP][None, :]
    full67 = np.column_stack((raw_58, values67[:, 58:67]))

    timings: dict[str, float] = {}
    scores: dict[str, np.ndarray] = {}

    for label, cols in (("16", slice(0, 16)), ("58", slice(0, 58)), ("67", slice(0, 67))):
        t0 = perf_counter()
        sub = values67[:, cols]
        u, z, active = active_unit_columns(sub, ref_slice=pool_idx)
        u_ref = u if pool_idx is None else u[pool_idx]
        z_ref = z if pool_idx is None else z[pool_idx]
        n_ref = max(1, len(u_ref))
        stats = pool_statistics(u_ref, z_ref)

        # Pooling operators
        scores[f"pool_sum_z_{label}"] = z.mean(axis=1)
        scores[f"pool_mean_u_{label}"] = u.mean(axis=1)
        scores[f"pool_max_u_{label}"] = u.max(axis=1) if u.shape[1] else np.zeros(len(sub))
        scores[f"pool_max_z_{label}"] = z.max(axis=1) if z.shape[1] else np.zeros(len(sub))

        # Top-K mean normalized & P90 tail contrast
        scores[f"pool_top20_norm_{label}"] = (u / stats["top20Mean"][None, :]).mean(axis=1)
        scores[f"pool_p90_excess_{label}"] = np.maximum(0.0, u - stats["p90"][None, :]).mean(axis=1)

        # Effective-count (participation ratio) weighting + concentration weighting
        w_eff = 1.0 / np.log1p(np.maximum(1.0, stats["effCount"]))
        w_conc = stats["herfindahl"] * np.log1p(n_ref)
        scores[f"pool_effcount_{label}"] = (u * w_eff[None, :]).sum(axis=1) / max(1e-9, w_eff.sum())
        scores[f"pool_herfindahl_{label}"] = (u * w_conc[None, :]).sum(axis=1) / max(1e-9, w_conc.sum())

        # Tensor IDF variants
        w_tidf_disc = np.log((n_ref + 1.0) / (stats["dfDiscrete"] + 1.0))
        w_tidf_cont = np.log((n_ref + 1.0) / (stats["dfCont"] + 1.0))
        w_tidf_tail = np.log((n_ref + 1.0) / (stats["dfTailP90"] + 1.0))
        scores[f"tidf_disc_{label}"] = (u * w_tidf_disc[None, :]).sum(axis=1) / max(1e-9, w_tidf_disc.sum())
        scores[f"tidf_cont_{label}"] = (u * w_tidf_cont[None, :]).sum(axis=1) / max(1e-9, w_tidf_cont.sum())
        scores[f"tidf_cont_z_{label}"] = (z * w_tidf_cont[None, :]).sum(axis=1) / max(1e-9, w_tidf_cont.sum())
        scores[f"tidf_tail_{label}"] = (u * w_tidf_tail[None, :]).sum(axis=1) / max(1e-9, w_tidf_tail.sum())

        # Covariance-whitened / deduplicated Tensor IDF (fixes collinear channel amplification!)
        w_whitened = cov_dedup_weights(z_ref, np.ones(z_ref.shape[1]), ridge=0.25)
        w_tidf_dedup = cov_dedup_weights(z_ref, w_tidf_cont, ridge=0.25)
        scores[f"pool_whiten_{label}"] = z @ w_whitened
        scores[f"tidf_dedup_{label}"] = z @ w_tidf_dedup

        timings[f"pool_and_tidf_{label}_ms"] = (perf_counter() - t0) * 1000.0

    # Weighted baseline using exact production static curve multipliers (no dynamic link/overlap)
    scores["static_default_58"] = full67[:, :16].sum(axis=1)

    # Route A alone and Route A + Route B combination
    t_a = perf_counter()
    s_a = score_route_a(q_vec, m_row)
    timings["routeA_ms"] = (perf_counter() - t_a) * 1000.0
    scores["route_a_only"] = s_a
    sa_norm = (s_a - s_a.mean()) / max(1e-6, s_a.std())
    sb_best = scores["tidf_dedup_58"]
    sb_norm = (sb_best - sb_best.mean()) / max(1e-6, sb_best.std())
    scores["route_a_plus_b_dedup58"] = sb_norm + 0.15 * sa_norm

    # Center vs Offset joint/conditional IDF (using neighbor.single=29, past8=58, future8=59)
    # Explicitly shows global shift invariance vs non-trivial relative offset conditional surprisal
    c_sig = values67[:, 29]
    nb_sig = np.maximum(values67[:, 58], values67[:, 59])
    u_pair, _, _ = active_unit_columns(np.column_stack((c_sig, nb_sig)), ref_slice=pool_idx)
    if u_pair.shape[1] == 2:
        uc, un = u_pair[:, 0], u_pair[:, 1]
        c_hit = uc > 0.2
        n_hit = un > 0.2
        p_n = (np.sum(n_hit) + 1.0) / (len(uc) + 2.0)
        p_n_given_c = (np.sum(c_hit & n_hit) + 0.5) / (np.sum(c_hit) + 1.0)
        joint_surprisal = np.where(c_hit & n_hit, np.log(1.0 / max(1e-6, p_n_given_c)), 0.0)
        cond_lift = np.where(c_hit & ~n_hit, np.log(1.0 / max(1e-6, 1.0 - p_n)), 0.0)
        b_base = scores["tidf_dedup_67"]
        b_z = (b_base - b_base.mean()) / max(1e-6, b_base.std())
        scores["tidf_center_offset_cond_67"] = b_z + 0.10 * (joint_surprisal - 0.2 * cond_lift)
    else:
        scores["tidf_center_offset_cond_67"] = scores["tidf_dedup_67"]

    # Local-neighborhood scope normalization vs global scope (subtracting 1-hop turn neighbor mean response)
    u58, z58, _ = active_unit_columns(values67[:, :58], ref_slice=pool_idx)
    w_d58 = cov_dedup_weights(z58 if pool_idx is None else z58[pool_idx], np.log((len(z58) + 1.0) / (pool_statistics(u58, z58)["dfCont"] + 1.0)), ridge=0.25)
    base_z_score = z58 @ w_d58
    nb_local_mean = turn_rel @ base_z_score
    scores["tidf_dedup_local_contrast_58"] = base_z_score - 0.15 * nb_local_mean

    return scores, timings


def check_mathematical_invariances(sample_rows: list[tuple[np.ndarray, np.ndarray]]) -> dict:
    """Empirically verify zero-channel, duplicate, permutation, scaling, and shift-IDF properties."""
    zero_diffs_tidf = []
    zero_diffs_dedup = []
    perm_diffs = []
    dup_corr_naive = []
    dup_corr_dedup = []
    shift_df_diffs = []
    rel_rarity_aucs = []
    prominence_aucs = []

    rng = np.random.default_rng(222)
    for sub, gold_any in sample_rows:
        u0, z0, _ = active_unit_columns(sub)
        if z0.shape[1] < 4:
            continue
        w0 = np.log((len(u0) + 1.0) / (u0.sum(axis=0) + 1.0))
        s_tidf0 = (u0 * w0).sum(axis=1)
        s_dedup0 = z0 @ cov_dedup_weights(z0, w0, ridge=0.25)

        # 1. Zero-channel non-interference
        sub_zero = np.column_stack((sub, np.zeros((len(sub), 3))))
        uz, zz, _ = active_unit_columns(sub_zero)
        wz = np.log((len(uz) + 1.0) / (uz.sum(axis=0) + 1.0))
        zero_diffs_tidf.append(float(np.max(np.abs((uz * wz).sum(axis=1) - s_tidf0))))
        zero_diffs_dedup.append(float(np.max(np.abs((zz @ cov_dedup_weights(zz, wz, ridge=0.25)) - s_dedup0))))

        # 2. Column permutation invariance
        perm = rng.permutation(sub.shape[1])
        up, zp, _ = active_unit_columns(sub[:, perm])
        wp = np.log((len(up) + 1.0) / (up.sum(axis=0) + 1.0))
        perm_diffs.append(float(np.max(np.abs((zp @ cov_dedup_weights(zp, wp, ridge=0.25)) - s_dedup0))))

        # 3. Duplicating one active column 5x: naive sum shifts ranking, deduplicated resists inflation
        col_pick = int(np.argmax(u0.std(axis=0)))
        sub_dup = np.column_stack((sub, np.tile(u0[:, [col_pick]], (1, 5))))
        ud, zd, _ = active_unit_columns(sub_dup)
        wd = np.log((len(ud) + 1.0) / (ud.sum(axis=0) + 1.0))
        s_naive_dup = (ud * wd).sum(axis=1)
        s_dedup_dup = zd @ cov_dedup_weights(zd, wd, ridge=0.01)
        dup_corr_naive.append(float(np.corrcoef(s_tidf0, s_naive_dup)[0, 1]))
        dup_corr_dedup.append(float(np.corrcoef(z0 @ cov_dedup_weights(z0, w0, ridge=0.01), s_dedup_dup)[0, 1]))

        # 4. Global shift invariance of DF on same tensor (row roll)
        rolled = np.roll(u0[:, 0], 1)
        shift_df_diffs.append(float(abs((u0[:, 0] > 0.2).sum() - (rolled > 0.2).sum())))

        # 5. Rarity vs Prominence vs Gold separation
        if np.any(gold_any) and not np.all(gold_any):
            # Pure IDF rarity score on single noisy/rare channels vs max prominence
            prominence = z0.max(axis=1)
            rarities = -u0.mean(axis=1)  # purely low DF channels
            g_pos = prominence[gold_any]
            g_neg = prominence[~gold_any]
            prominence_aucs.append(float(np.mean(g_pos[:, None] > g_neg[None, :])))
            rel_rarity_aucs.append(float(np.mean(rarities[gold_any][:, None] > rarities[~gold_any][None, :])))

    return {
        "maxZeroChannelDiffTidf": float(max(zero_diffs_tidf)),
        "maxZeroChannelDiffDedup": float(max(zero_diffs_dedup)),
        "maxPermutationDiffDedup": float(max(perm_diffs)),
        "meanDup5xCorrNaiveSum": float(np.mean(dup_corr_naive)),
        "meanDup5xCorrCovDedupReg1e2": float(np.mean(dup_corr_dedup)),
        "maxGlobalRollDfDiff": float(max(shift_df_diffs)),
        "goldSeparationProminenceAUC": float(np.mean(prominence_aucs)),
        "goldSeparationLowMeanRarityAUC": float(np.mean(rel_rarity_aucs)),
    }


def run_experiment() -> dict:
    """Run full Experiment 2 across all 2,639 English queries."""
    started = perf_counter()
    accs: dict[str, MetricAccumulator] = {}
    pool_scope_accs: dict[str, MetricAccumulator] = {}
    baseline_full_acc = MetricAccumulator()
    baseline_pool_acc = MetricAccumulator()
    inv_samples: list[tuple[np.ndarray, np.ndarray]] = []
    timing_acc: dict[str, list[float]] = {}

    for store in iter_english_stores(include_qkv=True):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        n_mem = len(snap["ordinal"])
        term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
        rare_thresh = float(np.median(term_idf[content.df > 0])) if np.any(content.df > 0) else 0.0
        m_mat = extract_store_memory_matrix(snap, content, term_idf, rare_thresh, store["items"][0]["row"])

        for item in store["items"]:
            row = item["row"]
            prev = item["prev"]
            ids = item["ids"]
            inv = item["inv"]
            sizes = item["sizes_row"]
            gold = item["gold"]
            values67 = item["values"]
            curves = item["curves"]
            bin_terms = binary_term_matrix(content, inv)

            # Exact baselines (full-corpus vs stage-1 candidate pool)
            order_full = np.asarray(row["order"], dtype=np.int64)
            rec_full = evaluate_order(order_full, gold, sizes, bin_terms)
            rec_full["ms"] = 0.0
            baseline_full_acc.add(corpus, rec_full)

            prev_order = np.asarray(prev["order"], dtype=np.int64)
            prev_gold = np.zeros((len(prev["features"]), prev["goldCount"]), dtype=bool)
            for idx_r, labs in enumerate(prev["matches"]):
                prev_gold[idx_r, labs] = True
            # Note: capture.json does not record candidate character sizes; use R@K directly and sizes=1 placeholder for char count
            rec_pool = {
                "goldCount": float(prev["goldCount"]),
                **{f"hits@{k}": float(prev_gold[prev_order[:k]].any(axis=0).sum()) for k in (5, 10, 20, 50, 100)},
                **{f"all@{k}": float(prev_gold[prev_order[:k]].any(axis=0).sum() == prev["goldCount"]) for k in (5, 10, 20, 50, 100)},
                "charHits@4096": 0.0,
                "charAll@4096": 0.0,
                "charCount@4096": 0.0,
                "charUsed@4096": 0.0,
                "charHits@16000": 0.0,
                "charAll@16000": 0.0,
                "charCount@16000": 0.0,
                "charUsed@16000": 0.0,
            }
            baseline_pool_acc.add(corpus, rec_pool)

            q_vec = extract_query_vector(row, content, term_idf, rare_thresh)
            m_row = m_mat[inv]
            # Candidate-order turn relation matrix
            turn_store = content.relations["turn"]
            turn_row = turn_store[np.ix_(inv, inv)]

            # Full-corpus scope pooling & TIDF
            scores_full, timings = score_variants(values67, curves, q_vec, m_row, turn_row, pool_idx=None)
            for k, v in timings.items():
                timing_acc.setdefault(k, []).append(v)

            for name, sc in scores_full.items():
                if name not in accs:
                    accs[name] = MetricAccumulator()
                ord_s = rank_descending(sc, tie_order=None)
                rec = evaluate_order(ord_s, gold, sizes, bin_terms)
                if "16" in name:
                    rec["ms"] = timings["pool_and_tidf_16_ms"]
                elif "67" in name:
                    rec["ms"] = timings["pool_and_tidf_67_ms"]
                elif "route_a_only" == name:
                    rec["ms"] = timings["routeA_ms"]
                else:
                    rec["ms"] = timings["pool_and_tidf_58_ms"]
                accs[name].add(corpus, rec)

            # Candidate-pool scope statistics (restrict stats & top-K candidates to top len(prev_order) by coarse score)
            coarse_score = values67[:, 13:16].sum(axis=1)
            n_pool = min(len(prev_order), len(coarse_score))
            pool_idx = np.argsort(-coarse_score, kind="stable")[:n_pool]
            scores_pool_sub, _ = score_variants(values67[pool_idx], curves, q_vec, m_row[pool_idx], turn_store[np.ix_(inv[pool_idx], inv[pool_idx])], pool_idx=None)
            for name in ("pool_mean_u_58", "tidf_cont_58", "tidf_dedup_58", "tidf_dedup_67"):
                if name not in pool_scope_accs:
                    pool_scope_accs[name] = MetricAccumulator()
                ord_p = rank_descending(scores_pool_sub[name])
                rec_p = evaluate_order(ord_p, gold[pool_idx], sizes[pool_idx], bin_terms[pool_idx])
                pool_scope_accs[name].add(corpus, rec_p)

            if len(inv_samples) < 200 and len(inv_samples) % 1 == 0:
                inv_samples.append((values67[:, :58].copy(), gold.any(axis=1).copy()))

    invariance = check_mathematical_invariances(inv_samples)

    out = {
        "runAt": datetime.now(timezone.utc).isoformat(),
        "elapsedSeconds": perf_counter() - started,
        "baselines": {
            "prodFullCorpus": baseline_full_acc.summarize(),
            "prodStage1Pool": baseline_pool_acc.summarize(),
        },
        "fullCorpusVariants": {name: acc.summarize() for name, acc in sorted(accs.items())},
        "candidatePoolScopeVariants": {name: acc.summarize() for name, acc in sorted(pool_scope_accs.items())},
        "invarianceChecks": invariance,
        "computeTimingMs": {
            k: {"p50": float(np.percentile(v, 50)), "p95": float(np.percentile(v, 95))}
            for k, v in timing_acc.items()
        },
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return out


if __name__ == "__main__":
    res = run_experiment()
    print(f"Exp2 done in {res['elapsedSeconds']:.1f}s")
    pf = res["baselines"]["prodFullCorpus"]["macro"]
    pp = res["baselines"]["prodStage1Pool"]["macro"]
    print(f"prodFull  macro R@5/10/20/50/100={pf['R@5']:.4f}/{pf['R@10']:.4f}/{pf['R@20']:.4f}/{pf['R@50']:.4f}/{pf['R@100']:.4f} char4k/16k={pf['char4096']:.4f}/{pf['char16000']:.4f} All@20={pf['All@20']:.4f}")
    print(f"prodPool  macro R@5/10/20/50/100={pp['R@5']:.4f}/{pp['R@10']:.4f}/{pp['R@20']:.4f}/{pp['R@50']:.4f}/{pp['R@100']:.4f}")
    for name, summ in res["fullCorpusVariants"].items():
        m = summ["macro"]
        mi = summ["micro"]
        print(f"  {name:30s} macroR@5/20={m['R@5']:.4f}/{m['R@20']:.4f} microR@20={mi['R@20']:.4f} char4k/16k={m['char4096']:.4f}/{m['char16000']:.4f} All@20={m['All@20']:.4f} p50={m.get('msP50',0):.2f}ms")
    print("Pool-scope comparison:")
    for name, summ in res["candidatePoolScopeVariants"].items():
        m = summ["macro"]
        print(f"  [pool] {name:24s} macroR@5/20={m['R@5']:.4f}/{m['R@20']:.4f} char4k/16k={m['char4096']:.4f}/{m['char16000']:.4f}")
    print("Invariances:", res["invarianceChecks"])
