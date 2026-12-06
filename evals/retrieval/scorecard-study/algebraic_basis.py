"""Label-free algebraic rank, conical extreme rays, and approximate basis study for the 60-direction space."""
from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
from time import perf_counter

import numpy as np
import scipy.linalg
import scipy.optimize

from effective_rank import CURVE_GROUPS, STATIC
from full_corpus import COARSE, catalogues, matched_rows, score_arrays
from geometry import read_json
from tensor_operators import Content
from unified_tensor import NAMES, NEW, content_capture, response

STATIC_NAMES: tuple[str, ...] = tuple(NAMES[:STATIC]) + tuple(COARSE) + tuple(NEW)
assert len(STATIC_NAMES) == 58
STATIC_CURVE_GROUP = np.r_[CURVE_GROUPS[:STATIC], np.zeros(len(COARSE) + len(NEW), dtype=int)]
assert len(STATIC_CURVE_GROUP) == 58

TIERS = [
    ("Tier 1: Coarse (3)", ["vector", "termFts", "trigramFts"]),
    (
        "Tier 2: Single-Doc Fine & Recency (7)",
        [
            "recencyIntercept",
            "recencyAmplitude",
            "bm25f",
            "bm25Qtf",
            "intent",
            "coverage",
            "proximity",
        ],
    ),
    (
        "Tier 3: Structural Pivots (6)",
        ["turn", "chronology", "concept", "session", "temporal", "lineage"],
    ),
    (
        "Tier 4: 1-Hop Turn Lexical & Pairwise (13)",
        [
            "neighbor.single",
            "neighbor.independent",
            "neighbor.joint",
            "neighbor.residual",
            "neighbor.hop1",
            "neighbor.separateHop1",
            "neighbor.jointHop1",
            "neighbor.arnoldi1",
            "pairMean1",
            "termMax1",
            "pairMax1",
            "neighbor.hop2",
            "neighbor.arnoldi2",
        ],
    ),
    (
        "Tier 5: Multi-Hop, Vector Relations & Feedback (13)",
        [
            "ring4",
            "ring8",
            "ring16",
            "ringBeyond16",
            "turnVector",
            "sessionVector",
            "nodeVector",
            "timeVector",
            "turnAfterTime",
            "timeAfterTurn",
            "turnResolvent",
            "timeResolvent",
            "lexicalFeedbackDelta",
        ],
    ),
    (
        "Tier 6: Explicit Temporal Intervals (16)",
        [n for n in STATIC_NAMES if n.startswith("event.") or n.startswith("mentions.")],
    ),
]
assert sum(len(cols) for _, cols in TIERS) == 58

_worker_cats = None


def init_worker(cats):
    global _worker_cats
    _worker_cats = cats


def build_curves_100(curves_26: np.ndarray, n_cand: int) -> np.ndarray:
    """Return B_K of shape (5, min(K, n_cand)) for K=100 using slot-60 common tail."""
    k = min(100, n_cand)
    if k <= 25:
        return curves_26[:k].T
    head = curves_26[:25]
    tail = np.repeat(curves_26[25:26], k - 25, axis=0)
    return np.vstack((head, tail)).T


def factor_block(rx_centered: np.ndarray, curves: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Compute thin QR of B.T and build exact Khatri-Rao factor M of shape (r_X * r_B, 58)."""
    qb, rb = scipy.linalg.qr(curves.T, mode="economic", check_finite=False)
    rx = rx_centered.shape[0]
    r_b = rb.shape[0]
    m_cols = rx_centered.shape[1]
    factor = np.empty((rx * r_b, m_cols), dtype=np.float64)
    for group in range(5):
        mask = STATIC_CURVE_GROUP[:m_cols] == group
        if np.any(mask):
            factor[:, mask] = np.einsum("ir,jr->ijr", rx_centered[:, mask], rb[:, group : group + 1]).reshape(
                rx * r_b, -1
            )
    return qb, factor


def local_rank_and_loo(
    factor: np.ndarray, tol: float = 1e-9
) -> tuple[np.ndarray, int, int, int, np.ndarray, np.ndarray]:
    """Return active mask, unit-normalized SVD ranks, and per-column LOO residual eta."""
    m_cols = factor.shape[1]
    norms = np.linalg.norm(factor, axis=0)
    active = norms > 1e-12
    n_active = int(active.sum())
    eta = np.full(m_cols, np.nan, dtype=np.float64)
    dep = np.zeros(m_cols, dtype=bool)
    if n_active == 0:
        return active, 0, 0, 0, eta, dep
    r_act = np.linalg.qr(factor[:, active], mode="r")
    r_unit = r_act / norms[active]
    s_unit = np.linalg.svd(r_unit, compute_uv=False)
    s0 = s_unit[0] if s_unit.size else 1.0
    rank_8 = int(np.sum(s_unit > 1e-8 * s0))
    rank_10 = int(np.sum(s_unit > 1e-10 * s0))
    rank_12 = int(np.sum(s_unit > 1e-12 * s0))

    act_idx = np.flatnonzero(active)
    for local_i, col_i in enumerate(act_idx):
        if n_active == 1:
            eta[col_i] = 1.0
            dep[col_i] = False
            continue
        other = np.delete(r_unit, local_i, axis=1)
        target = r_unit[:, local_i]
        coeff, _, _, _ = np.linalg.lstsq(other, target, rcond=1e-11)
        res = float(np.linalg.norm(target - other @ coeff))
        eta[col_i] = min(1.0, max(0.0, res))
        dep[col_i] = res <= tol
    return active, rank_8, rank_10, rank_12, eta, dep


def analyze_store(item):
    name, captured, batch = item
    content = Content(captured)
    cat = _worker_cats[name]

    r_store = {"C": np.zeros((0, 58)), "S20": np.zeros((0, 58)), "S100": np.zeros((0, 58))}
    g_store = {"C": np.zeros((58, 58)), "S20": np.zeros((58, 58)), "S100": np.zeros((58, 58))}
    g_bal = {"C": np.zeros((58, 58)), "S20": np.zeros((58, 58)), "S100": np.zeros((58, 58))}

    query_records = []
    witness_candidates = []
    parity_max = 0.0
    max_gram_diff = 0.0

    for row, fold in batch:
        matrix, coarse, link, overlap = score_arrays(row, cat)
        extras, _, telemetry = response(content, row, verify=True)
        parity_max = max(parity_max, telemetry[2], telemetry[3])

        x_mat = np.column_stack((matrix, coarse, extras))
        assert x_mat.shape[1] == 58
        n_cand = x_mat.shape[0]
        xc = x_mat - x_mat.mean(axis=0, keepdims=True)

        qx, rx = np.linalg.qr(xc, mode="reduced")
        curves_26 = np.asarray(row["curves"], dtype=np.float64)
        b20 = curves_26[: min(20, n_cand)].T
        b100 = build_curves_100(curves_26, n_cand)

        m_c = rx
        qb20, m_20 = factor_block(rx, b20)
        _, m_100 = factor_block(rx, b100)

        if len(query_records) < 3:
            gx = xc.T @ xc
            gb20 = b20 @ b20.T
            g_direct = gx * gb20[np.ix_(STATIC_CURVE_GROUP, STATIC_CURVE_GROUP)]
            max_gram_diff = max(max_gram_diff, float(np.max(np.abs(m_20.T @ m_20 - g_direct))))

        for key, mat in (("C", m_c), ("S20", m_20), ("S100", m_100)):
            g_q = mat.T @ mat
            g_store[key] += g_q
            g_bal[key] += g_q / max(1, n_cand)
            stacked = np.vstack((r_store[key], mat)) if r_store[key].shape[0] else mat
            r_store[key] = np.linalg.qr(stacked, mode="r")

        act_c, r8_c, r10_c, r12_c, eta_c, dep_c = local_rank_and_loo(m_c)
        act_20, r8_20, r10_20, r12_20, eta_20, dep_20 = local_rank_and_loo(m_20)
        act_100, r8_100, r10_100, r12_100, eta_100, dep_100 = local_rank_and_loo(m_100)

        k20 = b20.shape[1]
        ord0 = np.asarray(row["order"][:k20], dtype=int)
        f_link = np.zeros((n_cand, k20), dtype=np.float64)
        f_red = np.zeros((n_cand, k20), dtype=np.float64)
        for slot in range(1, k20):
            sel = ord0[:slot]
            f_link[:, slot] = link[:, sel].max(axis=1).astype(np.float64)
            f_red[:, slot] = -overlap[:, sel].max(axis=1)

        u_m, s_m, _ = np.linalg.svd(m_20, full_matrices=False)
        u_stat = u_m[:, s_m > 1e-12 * (s_m[0] if s_m.size else 1.0)]

        dyn_eta_s20 = []
        dyn_eta_cand = []
        dyn_norms = []
        for f_dyn in (f_link, f_red):
            fc = f_dyn - f_dyn.mean(axis=0, keepdims=True)
            fnorm = float(np.linalg.norm(fc, "fro"))
            dyn_norms.append(fnorm)
            if fnorm <= 1e-12:
                dyn_eta_s20.append(np.nan)
                dyn_eta_cand.append(np.nan)
            else:
                coord_cand = qx.T @ fc
                cand_proj = float(np.linalg.norm(coord_cand, "fro"))
                coord_kb = (coord_cand @ qb20).reshape(-1)
                stat_proj = float(np.linalg.norm(u_stat.T @ coord_kb))
                dyn_eta_cand.append(float(np.sqrt(max(0.0, 1.0 - (cand_proj / fnorm) ** 2))))
                dyn_eta_s20.append(float(np.sqrt(max(0.0, 1.0 - (stat_proj / fnorm) ** 2))))

        t_scope = row["temporal"]["query"]
        has_time = t_scope is not None
        t_kind = t_scope["kind"] if has_time else "none"

        query_records.append(
            {
                "dataset": name,
                "id": row["id"],
                "fold": int(fold),
                "N_q": int(n_cand),
                "has_time": bool(has_time),
                "time_kind": t_kind,
                "active_C": act_c,
                "active_20": act_20,
                "active_100": act_100,
                "ranks_C": (r8_c, r10_c, r12_c),
                "ranks_20": (r8_20, r10_20, r12_20),
                "ranks_100": (r8_100, r10_100, r12_100),
                "eta_C": eta_c,
                "dep_C": dep_c,
                "eta_20": eta_20,
                "dep_20": dep_20,
                "eta_100": eta_100,
                "dep_100": dep_100,
                "dyn_eta_s20": dyn_eta_s20,
                "dyn_eta_cand": dyn_eta_cand,
                "dyn_norms": dyn_norms,
            }
        )

        has_temporal_active = bool(np.any(act_100[13:29]))
        score_witness = (
            r10_100
            + (200 if (act_100[13] or act_100[20]) else 0)
            + (50 if t_kind == "bounded" else 0)
            + (40 if t_kind in ("before", "after", "asOf") else 0)
        )
        if has_temporal_active or score_witness >= 45 or len(witness_candidates) < 1:
            witness_candidates.append(
                {
                    "score": score_witness,
                    "dataset": name,
                    "id": row["id"],
                    "time_kind": t_kind,
                    "rank_100": r10_100,
                    "rank_20": r10_20,
                    "rank_C": r10_c,
                    "act_mask": act_100,
                    "R_100_q": np.linalg.qr(m_100, mode="r"),
                    "Xc": xc,
                    "B20": b20,
                    "B100": b100,
                    "order": np.asarray(row["order"], dtype=np.int32),
                    "matches": row["matches"],
                    "goldCount": int(row["goldCount"]),
                }
            )

    witness_candidates.sort(key=lambda d: (not np.any(d["act_mask"][13:29]), -d["score"], d["id"]))
    kept = []
    seen_kinds = set()
    store_cov = np.zeros(58, dtype=int)
    for witness in witness_candidates:
        uncovered = bool(np.any(witness["act_mask"] & (store_cov < 2)))
        if np.any(witness["act_mask"][13:29]) or len(kept) < 2 or witness["time_kind"] not in seen_kinds or uncovered:
            kept.append(witness)
            seen_kinds.add(witness["time_kind"])
            store_cov += witness["act_mask"].astype(int)
        if len(kept) >= 24 and not np.any(witness["act_mask"][13:29]):
            break

    return {
        "store": (name, captured["userId"]),
        "R_store": r_store,
        "G_store": g_store,
        "G_bal": g_bal,
        "query_records": query_records,
        "witnesses": kept,
        "parity_max": parity_max,
        "max_gram_diff": max_gram_diff,
    }


def _compute_loo_global(
    r_unit_nz: np.ndarray,
    nz_idx: np.ndarray,
    zero_idx: np.ndarray,
    norms: np.ndarray,
    m_cols: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute per-column leave-one-out residual eta and linear reconstruction weights."""
    eta_loo_all = np.zeros(m_cols, dtype=np.float64)
    dep_global = np.zeros(m_cols, dtype=bool)
    recon_all = np.zeros((m_cols, m_cols), dtype=np.float64)
    for loc_j, col_j in enumerate(nz_idx):
        other = np.delete(r_unit_nz, loc_j, axis=1)
        coeff, _, _, _ = scipy.linalg.lstsq(
            other, r_unit_nz[:, loc_j], cond=1e-12, check_finite=False, lapack_driver="gelsy"
        )
        res = float(np.linalg.norm(r_unit_nz[:, loc_j] - other @ coeff))
        eta_loo_all[col_j] = res
        dep_global[col_j] = res <= 1e-10
        for ci, col_k in enumerate(np.delete(nz_idx, loc_j)):
            recon_all[col_j, col_k] = coeff[ci] * (norms[col_j] / norms[col_k])
    for z in zero_idx:
        eta_loo_all[z] = 0.0
        dep_global[z] = True
    return eta_loo_all, dep_global, recon_all


def _compute_nullspace_raw(
    vt_unit_nz: np.ndarray,
    rank_global: int,
    nz_idx: np.ndarray,
    zero_idx: np.ndarray,
    norms: np.ndarray,
    m_cols: int,
) -> np.ndarray:
    """Rescale global right-singular nullspace basis into raw column coordinates."""
    null_basis_nz = vt_unit_nz[rank_global:]
    null_raw = np.zeros((len(null_basis_nz) + len(zero_idx), m_cols), dtype=np.float64)
    for i, v_nz in enumerate(null_basis_nz):
        row_raw = np.zeros(m_cols, dtype=np.float64)
        row_raw[nz_idx] = v_nz / norms[nz_idx]
        max_v = np.max(np.abs(row_raw))
        null_raw[i] = row_raw / max_v if max_v > 0 else row_raw
    for zi, z in enumerate(zero_idx):
        null_raw[len(null_basis_nz) + zi, z] = 1.0
    return null_raw


def _tier_step(
    r_unit_full: np.ndarray,
    prior_nz: list[int],
    t_nz: list[int],
    eta_hier: np.ndarray,
) -> np.ndarray:
    """Project current non-zero tier columns off prior non-zero columns and record eta."""
    if not prior_nz:
        eta_hier[t_nz] = 1.0
        return r_unit_full[:, t_nz]
    if not t_nz:
        return np.zeros((r_unit_full.shape[0], 0))
    p_mat = r_unit_full[:, prior_nz]
    for j in t_nz:
        coeff, _, _, _ = scipy.linalg.lstsq(
            p_mat, r_unit_full[:, j], cond=1e-12, check_finite=False, lapack_driver="gelsy"
        )
        eta_hier[j] = float(np.linalg.norm(r_unit_full[:, j] - p_mat @ coeff))
    coeff_blk, _, _, _ = scipy.linalg.lstsq(
        p_mat, r_unit_full[:, t_nz], cond=1e-12, check_finite=False, lapack_driver="gelsy"
    )
    return r_unit_full[:, t_nz] - p_mat @ coeff_blk


def _compute_tiered_eta(
    r_unit_full: np.ndarray,
    nz_mask: np.ndarray,
    names: tuple[str, ...],
) -> tuple[np.ndarray, list[dict]]:
    """Compute incremental tier residuals relative to earlier feature tiers."""
    m_cols = r_unit_full.shape[1]
    eta_hier = np.zeros(m_cols, dtype=np.float64)
    tier_stats: list[dict] = []
    if len(names) != 58:
        return eta_hier, tier_stats
    prior_nz: list[int] = []
    name_to_idx = {n: i for i, n in enumerate(names)}
    for tier_name, tier_cols in TIERS:
        t_nz = [name_to_idx[n] for n in tier_cols if nz_mask[name_to_idx[n]]]
        rem = _tier_step(r_unit_full, prior_nz, t_nz, eta_hier)
        s_rem = scipy.linalg.svd(rem, compute_uv=False, check_finite=False) if rem.shape[1] else np.zeros(0)
        prior_nz.extend(t_nz)
        s_cum = scipy.linalg.svd(r_unit_full[:, prior_nz], compute_uv=False, check_finite=False)
        tier_stats.append(
            {
                "tier": tier_name,
                "cols": len(tier_cols),
                "nonZeroCols": len(t_nz),
                "addedExactRank": int(np.sum(s_rem > 1e-10)),
                "cumExactRank": int(np.sum(s_cum > 1e-10 * s_cum[0])),
                "meanEtaFromPrior": float(np.mean(eta_hier[t_nz])) if t_nz else 0.0,
                "maxEtaFromPrior": float(np.max(eta_hier[t_nz])) if t_nz else 0.0,
            }
        )
    return eta_hier, tier_stats


def _compute_conic_rays(
    r_unit_nz: np.ndarray,
    nz_idx: np.ndarray,
    norms: np.ndarray,
    names: tuple[str, ...],
) -> tuple[list[dict], list[dict]]:
    """Classify non-zero columns into conical extreme rays vs. conic-redundant rays via L1 LP."""
    extreme_rays: list[dict] = []
    conic_redundant: list[dict] = []
    n_rows = r_unit_nz.shape[0]
    for loc_j, col_j in enumerate(nz_idx):
        other = np.delete(r_unit_nz, loc_j, axis=1)
        m = other.shape[1]
        target = r_unit_nz[:, loc_j]
        cost = np.r_[np.zeros(m), np.ones(n_rows), np.ones(n_rows)]
        a_eq = np.hstack((other, np.eye(n_rows), -np.eye(n_rows)))
        lp_res = scipy.optimize.linprog(cost, A_eq=a_eq, b_eq=target, bounds=(0, None), method="highs")
        assert lp_res.success, f"LP failed on col {col_j}: {lp_res.message}"
        l2_err = float(np.linalg.norm(other @ lp_res.x[:m] - target))
        if l2_err <= 1e-8:
            other_cols = np.delete(nz_idx, loc_j)
            weights_orig = {
                names[other_cols[idx]]: float(lp_res.x[idx] * norms[col_j] / norms[other_cols[idx]])
                for idx in np.flatnonzero(lp_res.x[:m] > 1e-7)
            }
            conic_redundant.append({"name": names[col_j], "l2Err": l2_err, "weights": weights_orig})
        else:
            extreme_rays.append({"name": names[col_j], "l2DistanceToCone": l2_err})
    return extreme_rays, conic_redundant


def global_analysis_for_space(
    r_global: np.ndarray,
    g_global: np.ndarray,
    g_bal: np.ndarray,
    space_label: str,
    names: tuple[str, ...] = STATIC_NAMES,
):
    """Compute exact global rank, nullspace, SVD spectra, LOO, tiered eta, and conic extreme rays."""
    m_cols = r_global.shape[1]
    gram_err = float(np.max(np.abs(r_global.T @ r_global - g_global)))
    norms = np.linalg.norm(r_global, axis=0)
    nz_mask = norms > 1e-12
    nz_idx = np.flatnonzero(nz_mask)
    zero_idx = np.flatnonzero(~nz_mask)
    n_nz = len(nz_idx)

    r_nz = r_global[:, nz_idx]
    r_unit_nz = r_nz / norms[nz_idx]

    _, s_raw_nz, _ = scipy.linalg.svd(r_nz, full_matrices=True, check_finite=False)
    _, s_unit_nz, vt_unit_nz = scipy.linalg.svd(r_unit_nz, full_matrices=True, check_finite=False)

    s_raw = np.r_[s_raw_nz, np.zeros(m_cols - n_nz)]
    s_unit = np.r_[s_unit_nz, np.zeros(m_cols - n_nz)]

    _, r_piv, perm_nz = scipy.linalg.qr(r_unit_nz, pivoting=True, check_finite=False)
    diag_abs = np.r_[np.abs(np.diag(r_piv)), np.zeros(m_cols - n_nz)]
    perm = np.r_[nz_idx[perm_nz], zero_idx]

    eta_loo_all, dep_global, recon_all = _compute_loo_global(r_unit_nz, nz_idx, zero_idx, norms, m_cols)
    rank_global = int(np.sum(s_unit_nz > 1e-10 * s_unit_nz[0]))
    null_raw = _compute_nullspace_raw(vt_unit_nz, rank_global, nz_idx, zero_idx, norms, m_cols)

    basis_cols = list(nz_idx[perm_nz[:rank_global]])
    dropped_cols = list(nz_idx[perm_nz[rank_global:]]) + list(zero_idx)

    r_basis = r_global[:, basis_cols] / norms[basis_cols]
    eta_loo_dedup = np.zeros(m_cols, dtype=np.float64)
    for bi, j in enumerate(basis_cols):
        other = np.delete(r_basis, bi, axis=1)
        coeff, _, _, _ = scipy.linalg.lstsq(
            other, r_basis[:, bi], cond=1e-12, check_finite=False, lapack_driver="gelsy"
        )
        eta_loo_dedup[j] = float(np.linalg.norm(r_basis[:, bi] - other @ coeff))

    r_unit_full = np.zeros_like(r_global)
    r_unit_full[:, nz_idx] = r_unit_nz
    eta_hier, tier_stats = _compute_tiered_eta(r_unit_full, nz_mask, names)

    g_bal_nz = g_bal[np.ix_(nz_idx, nz_idx)]
    d_bal = np.diag(g_bal_nz)
    evals_bal = np.linalg.eigvalsh(g_bal_nz / np.sqrt(np.outer(d_bal, d_bal)))[::-1]
    s_bal_unit = np.r_[np.sqrt(np.maximum(0.0, evals_bal)), np.zeros(m_cols - n_nz)]

    extreme_rays, conic_redundant = _compute_conic_rays(r_unit_nz, nz_idx, norms, names)

    energy = (s_unit_nz ** 2) / np.sum(s_unit_nz ** 2)
    cum_energy = np.cumsum(energy)
    approx_ranks = {
        str(thr): int(np.searchsorted(cum_energy, thr) + 1)
        for thr in (0.90, 0.95, 0.99, 0.999, 0.9999, 0.999999)
    }

    return {
        "space": space_label,
        "qrVsGramMaxDiff": gram_err,
        "nonZeroColsCount": n_nz,
        "zeroGlobalCols": [names[i] for i in zero_idx],
        "globalRank": rank_global,
        "singularValuesRaw": s_raw.tolist(),
        "singularValuesUnit": s_unit.tolist(),
        "singularValuesBalancedUnit": s_bal_unit.tolist(),
        "pivotedQrDiag": diag_abs.tolist(),
        "pivotedOrder": [names[i] for i in perm],
        "cumulativeEnergy": cum_energy.tolist(),
        "approxRanksByEnergy": approx_ranks,
        "nullspaceRaw": null_raw.tolist(),
        "globalDependentCols": [names[i] for i in np.flatnonzero(dep_global)],
        "basisColsOrder": [names[i] for i in basis_cols],
        "droppedCols": [names[i] for i in dropped_cols],
        "etaLooAll": eta_loo_all.tolist(),
        "etaLooDedup": eta_loo_dedup.tolist(),
        "etaHier": eta_hier.tolist(),
        "tierStats": tier_stats,
        "extremeRaysCount": len(extreme_rays),
        "extremeRays": extreme_rays,
        "conicRedundant": conic_redundant,
        "norms": norms.tolist(),
        "nz_idx": nz_idx,
        "Vt_unit_nz": vt_unit_nz,
        "reconAll": recon_all,
    }


def evaluate_approx_basis_ranking(witnesses, global_res_20):
    """Test how truncated orthogonal global basis (rank r) approximates default + dense scores & Top-20 order."""
    norms = np.array(global_res_20["norms"])
    nz_idx = np.array(global_res_20["nz_idx"])
    vt_unit_nz = global_res_20["Vt_unit_nz"]
    max_r = len(vt_unit_nz)
    ranks_to_test = [r for r in (4, 8, 12, 16, 20, 24, 28, 32, 38, 45, max_r) if r <= max_r]
    if max_r not in ranks_to_test:
        ranks_to_test.append(max_r)

    w_default = np.zeros(58)
    w_default[:13] = 1.0
    w_default[39:42] = 1.0
    w_dense = np.ones(58)

    results = {}
    for prof_name, w_orig in (("default_16", w_default), ("dense_58", w_dense)):
        w_unit_nz = w_orig[nz_idx] * norms[nz_idx]
        prof_out = []
        for rank_k in ranks_to_test:
            v_r = vt_unit_nz[:rank_k]
            w_proj_unit_nz = v_r.T @ (v_r @ w_unit_nz)
            w_proj_orig = np.zeros(58)
            w_proj_orig[nz_idx] = w_proj_unit_nz / norms[nz_idx]
            exact_matches = 0
            frob_errs = []
            gold_hits_orig = 0
            gold_hits_proj = 0
            gold_total = 0
            for wit in witnesses:
                xc = wit["Xc"]
                b20 = wit["B20"]
                k_cut = b20.shape[1]

                def score_mat(weight):
                    grouped = np.zeros((5, xc.shape[0]))
                    for g in range(5):
                        mask = STATIC_CURVE_GROUP == g
                        grouped[g] = xc[:, mask] @ weight[mask]
                    return grouped.T @ b20

                s_true = score_mat(w_orig)
                s_approx = score_mat(w_proj_orig)
                tn = np.linalg.norm(s_true, "fro")
                frob_errs.append(float(np.linalg.norm(s_true - s_approx, "fro") / max(1e-12, tn)))

                def topk(scores):
                    rem = np.arange(scores.shape[0])
                    sel = []
                    for slot in range(k_cut):
                        winner = int(np.argmax(scores[rem, slot]))
                        sel.append(int(rem[winner]))
                        rem = np.delete(rem, winner)
                    return sel

                o1 = topk(s_true)
                o2 = topk(s_approx)
                if o1 == o2:
                    exact_matches += 1
                gold = np.zeros((xc.shape[0], wit["goldCount"]), dtype=bool)
                for ci, labs in enumerate(wit["matches"]):
                    gold[ci, labs] = True
                gold_hits_orig += int(gold[o1].any(axis=0).sum())
                gold_hits_proj += int(gold[o2].any(axis=0).sum())
                gold_total += int(wit["goldCount"])

            prof_out.append(
                {
                    "rank": rank_k,
                    "meanRelFrobErr": float(np.mean(frob_errs)),
                    "exactTop20PrefixAgree": f"{exact_matches}/{len(witnesses)}",
                    "goldHitsOrig": gold_hits_orig,
                    "goldHitsApprox": gold_hits_proj,
                    "goldTotal": gold_total,
                }
            )
        results[prof_name] = prof_out
    return results


def postprocess(payload, out_path: Path):
    r_acc = payload["R_acc"]
    g_acc = payload["G_acc"]
    g_bal_acc = payload["G_bal_acc"]
    all_records = payload["all_records"]
    chosen_witnesses = payload["chosen_witnesses"]

    g_s100 = global_analysis_for_space(r_acc["S100"], g_acc["S100"], g_bal_acc["S100"], "S100")
    g_s20 = global_analysis_for_space(r_acc["S20"], g_acc["S20"], g_bal_acc["S20"], "S20")
    g_c = global_analysis_for_space(r_acc["C"], g_acc["C"], g_bal_acc["C"], "CandidateOnly")

    approx_ranking = evaluate_approx_basis_ranking(chosen_witnesses, g_s20)

    def summarize_local(key_suffix):
        r8 = np.array([q[f"ranks_{key_suffix}"][0] for q in all_records])
        r10 = np.array([q[f"ranks_{key_suffix}"][1] for q in all_records])
        r12 = np.array([q[f"ranks_{key_suffix}"][2] for q in all_records])
        has_time = np.array([q["has_time"] for q in all_records])
        bounded = np.array([q["time_kind"] == "bounded" for q in all_records])
        k_tag = "20" if key_suffix == "20" else "100" if key_suffix == "100" else "C"
        act = np.vstack([q[f"active_{k_tag}"] for q in all_records])
        eta = np.vstack([q[f"eta_{k_tag}"] for q in all_records])
        dep = np.vstack([q[f"dep_{k_tag}"] for q in all_records])

        def dist_summary(arr):
            vals, cnts = np.unique(arr, return_counts=True)
            return {
                "count": int(len(arr)),
                "min": int(arr.min()),
                "p10": float(np.percentile(arr, 10)),
                "median": float(np.median(arr)),
                "mean": float(np.mean(arr)),
                "p90": float(np.percentile(arr, 90)),
                "max": int(arr.max()),
                "hist": {int(v): int(c) for v, c in zip(vals, cnts)},
            }

        per_col = []
        for j, col_name in enumerate(STATIC_NAMES):
            m_act = act[:, j]
            n_act = int(m_act.sum())
            n_dep = int((dep[:, j] & m_act).sum())
            mean_eta = float(np.nanmean(eta[m_act, j])) if n_act > 0 else 0.0
            median_eta = float(np.nanmedian(eta[m_act, j])) if n_act > 0 else 0.0
            per_col.append(
                {
                    "name": col_name,
                    "curveGroup": int(STATIC_CURVE_GROUP[j]),
                    "activeQueries": n_act,
                    "localDepCount": n_dep,
                    "localDepRateOnActive": n_dep / n_act if n_act > 0 else 0.0,
                    "meanLocalEta": mean_eta,
                    "medianLocalEta": median_eta,
                }
            )

        return {
            "allQueries_r1e10": dist_summary(r10),
            "allQueries_r1e8": dist_summary(r8),
            "allQueries_r1e12": dist_summary(r12),
            "nonTemporal_r1e10": dist_summary(r10[~has_time]),
            "temporalAll_r1e10": dist_summary(r10[has_time]),
            "temporalBounded_r1e10": dist_summary(r10[bounded]),
            "temporalCutoff_r1e10": dist_summary(r10[has_time & ~bounded]),
            "perColumn": per_col,
        }

    dyn_s20 = np.array([q["dyn_eta_s20"] for q in all_records])
    dyn_cand = np.array([q["dyn_eta_cand"] for q in all_records])
    dyn_norms = np.array([q["dyn_norms"] for q in all_records])
    dyn_summary = {}
    for di, dname in enumerate(("dynamic.link", "dynamic.redundancy")):
        act_d = dyn_norms[:, di] > 1e-12
        dyn_summary[dname] = {
            "activeQueries": int(act_d.sum()),
            "meanEtaGivenStaticS20": float(np.nanmean(dyn_s20[act_d, di])),
            "medianEtaGivenStaticS20": float(np.nanmedian(dyn_s20[act_d, di])),
            "minEtaGivenStaticS20": float(np.nanmin(dyn_s20[act_d, di])),
            "meanEtaGivenCandidateSpanX": float(np.nanmean(dyn_cand[act_d, di])),
            "medianEtaGivenCandidateSpanX": float(np.nanmedian(dyn_cand[act_d, di])),
            "depRateGivenStaticS20": float(np.mean(dyn_s20[act_d, di] <= 1e-9)),
        }

    def clean_g(g):
        return {k: v for k, v in g.items() if k not in ("nz_idx", "Vt_unit_nz", "reconAll")}

    out_report = {
        "queries": len(all_records),
        "stores": payload["n_stores"],
        "maxParityDiff": payload["max_parity"],
        "maxKhatriRaoGramDiff": payload["max_gram_diff"],
        "staticNames": list(STATIC_NAMES),
        "staticCurveGroup": STATIC_CURVE_GROUP.tolist(),
        "global": {"S100": clean_g(g_s100), "S20": clean_g(g_s20), "CandidateOnly": clean_g(g_c)},
        "local": {
            "S100": summarize_local("100"),
            "S20": summarize_local("20"),
            "CandidateOnly": summarize_local("C"),
        },
        "dynamic": dyn_summary,
        "approxBasisRanking": approx_ranking,
    }
    out_path.write_text(json.dumps(out_report, indent=2) + "\n", encoding="utf-8")


def _group_store_batches(
    trace_path: Path, content_path: Path, frozen_path: Path, folds_path: Path
) -> tuple[dict, list]:
    cats = catalogues(trace_path)
    stores = content_capture(content_path)
    folds = {(r["dataset"], r["userId"], r["id"]): r["fold"] for r in read_json(folds_path)["rows"]}

    groups = []
    cur_batch = []
    cur_key = None
    for ds, row, _ in matched_rows(trace_path, frozen_path):
        key = (ds, row["userId"])
        if key != cur_key:
            if cur_key is not None:
                groups.append((cur_key[0], stores.pop(cur_key), cur_batch))
            cur_key = key
            cur_batch = []
        cur_batch.append((row, folds.pop((*key, row["id"]))))
    if cur_key is not None:
        groups.append((cur_key[0], stores.pop(cur_key), cur_batch))
    assert not stores and not folds
    return cats, groups


def _accumulate_stores(cats: dict, groups: list, workers: int) -> tuple:
    r_acc = {"C": np.zeros((0, 58)), "S20": np.zeros((0, 58)), "S100": np.zeros((0, 58))}
    g_acc = {"C": np.zeros((58, 58)), "S20": np.zeros((58, 58)), "S100": np.zeros((58, 58))}
    g_bal_acc = {"C": np.zeros((58, 58)), "S20": np.zeros((58, 58)), "S100": np.zeros((58, 58))}
    all_records, all_witnesses = [], []
    max_parity = 0.0
    max_gram_diff = 0.0

    def consume(results_iter) -> None:
        nonlocal max_parity, max_gram_diff
        for res in results_iter:
            max_parity = max(max_parity, res["parity_max"])
            max_gram_diff = max(max_gram_diff, res["max_gram_diff"])
            for key in ("C", "S20", "S100"):
                g_acc[key] += res["G_store"][key]
                g_bal_acc[key] += res["G_bal"][key]
                stacked = (
                    np.vstack((r_acc[key], res["R_store"][key])) if r_acc[key].shape[0] else res["R_store"][key]
                )
                r_acc[key] = np.linalg.qr(stacked, mode="r")
            all_records.extend(res["query_records"])
            all_witnesses.extend(res["witnesses"])

    if workers == 1:
        init_worker(cats)
        consume(map(analyze_store, groups))
    else:
        with ProcessPoolExecutor(max_workers=workers, initializer=init_worker, initargs=(cats,)) as pool:
            consume(pool.map(analyze_store, groups, chunksize=2))
    return r_acc, g_acc, g_bal_acc, all_records, all_witnesses, max_parity, max_gram_diff


def _select_witnesses(all_witnesses: list[dict]) -> list[dict]:
    all_witnesses.sort(key=lambda w: (not np.any(w["act_mask"][13:29]), -w["score"], w["dataset"], w["id"]))
    chosen_witnesses = []
    chosen_ids = set()
    r_wit = np.zeros((0, 58), dtype=np.float64)
    cur_rank = 0
    for idx, witness in enumerate(all_witnesses):
        stacked = np.vstack((r_wit, witness["R_100_q"])) if r_wit.shape[0] else witness["R_100_q"]
        r_try = np.linalg.qr(stacked, mode="r")
        cn = np.linalg.norm(r_try, axis=0)
        nz = cn > 1e-12
        sv = scipy.linalg.svd(r_try[:, nz] / cn[nz], compute_uv=False, check_finite=False)
        new_rank = int(np.sum(sv > 1e-10 * sv[0]))
        if new_rank > cur_rank:
            cur_rank = new_rank
            r_wit = r_try
            chosen_ids.add(idx)
            chosen_witnesses.append(witness)
            if cur_rank >= 53:
                break

    by_cat: dict[tuple, int] = {}
    for witness in chosen_witnesses:
        cat_key = (witness["dataset"], witness["time_kind"])
        by_cat[cat_key] = by_cat.get(cat_key, 0) + 1
    for idx, witness in enumerate(all_witnesses):
        if len(chosen_witnesses) >= 36:
            break
        cat_key = (witness["dataset"], witness["time_kind"])
        if idx not in chosen_ids and by_cat.get(cat_key, 0) < 3:
            chosen_ids.add(idx)
            chosen_witnesses.append(witness)
            by_cat[cat_key] = by_cat.get(cat_key, 0) + 1
    return chosen_witnesses


def _save_witnesses(path: Path, r_acc: dict, chosen_witnesses: list[dict]) -> None:
    np.savez_compressed(
        path,
        static_names=np.array(STATIC_NAMES),
        static_curve_group=STATIC_CURVE_GROUP,
        R_S100=r_acc["S100"],
        R_S20=r_acc["S20"],
        R_C=r_acc["C"],
        count=len(chosen_witnesses),
        **{f"Xc_{i}": w["Xc"] for i, w in enumerate(chosen_witnesses)},
        **{f"B20_{i}": w["B20"] for i, w in enumerate(chosen_witnesses)},
        **{f"B100_{i}": w["B100"] for i, w in enumerate(chosen_witnesses)},
        **{
            f"meta_{i}": json.dumps(
                {
                    "dataset": w["dataset"],
                    "id": w["id"],
                    "time_kind": w["time_kind"],
                    "rank_100": w["rank_100"],
                    "rank_20": w["rank_20"],
                    "rank_C": w["rank_C"],
                }
            )
            for i, w in enumerate(chosen_witnesses)
        },
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("trace", "content", "frozen", "folds", "out"):
        parser.add_argument(f"--{flag}", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--witnesses", type=Path)
    args = parser.parse_args()

    t0 = perf_counter()
    cats, groups = _group_store_batches(args.trace, args.content, args.frozen, args.folds)
    r_acc, g_acc, g_bal_acc, all_records, all_witnesses, max_parity, max_gram_diff = _accumulate_stores(
        cats, groups, args.workers
    )
    chosen_witnesses = _select_witnesses(all_witnesses)

    payload = {
        "n_stores": len(groups),
        "R_acc": r_acc,
        "G_acc": g_acc,
        "G_bal_acc": g_bal_acc,
        "all_records": all_records,
        "chosen_witnesses": chosen_witnesses,
        "max_parity": max_parity,
        "max_gram_diff": max_gram_diff,
    }
    if args.witnesses:
        _save_witnesses(args.witnesses, r_acc, chosen_witnesses)

    postprocess(payload, args.out)
    print(f"Completed {len(all_records)} queries in {perf_counter() - t0:.1f}s")


if __name__ == "__main__":
    main()
