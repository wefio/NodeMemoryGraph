"""Exact analytic reachability bounds and unified-pool space MILP solvers."""
from __future__ import annotations

import numpy as np
from scipy import sparse
from scipy.optimize import Bounds, LinearConstraint, milp

from common import rank_descending
from prod_anchors import orthonormal_basis_with_rank

BOUNDARY_TOL = 1e-12


def build_unified_pool(
    s_eff: np.ndarray,
    gold: np.ndarray,
    order_ref: np.ndarray,
    pool_limit: int = 250,
    k: int = 20,
) -> dict:
    """Construct the unified candidate pool P_q = top-min(N, pool_limit) by s_eff.

    Standardizes scores inside P_q via ``base_c = (s_pool - mean) / std_s`` so
    perturbation radius ``alpha`` is measured in within-pool standard deviation units.
    Also records ``anchorParity`` between descending ``s_eff`` Top-K and ``order_ref[:K]``.
    """
    s = np.asarray(s_eff, dtype=np.float64)
    g = np.asarray(gold, dtype=bool)
    ref = np.asarray(order_ref, dtype=np.int64)
    n_cand = len(s)
    k_eff = min(k, n_cand)

    # Sort descending by s_eff with deterministic tie break by reference position
    ref_rank = np.argsort(ref)
    s_order = rank_descending(s, ref_rank)
    s_top_set = set(map(int, s_order[:k_eff]))
    ref_top_set = set(map(int, ref[:k_eff]))
    top_k_agreement = float(len(s_top_set & ref_top_set) / max(1, k_eff)) if k_eff > 0 else 1.0

    m_pool = min(n_cand, pool_limit)
    pool_idx = np.ascontiguousarray(s_order[:m_pool], dtype=np.int64)
    s_pool = np.ascontiguousarray(s[pool_idx], dtype=np.float64)
    mean_s = float(np.mean(s_pool)) if m_pool > 0 else 0.0
    std_s = max(1e-6, float(np.std(s_pool))) if m_pool > 0 else 1.0
    base_c = (s_pool - mean_s) / std_s

    gold_pool = np.ascontiguousarray(g[pool_idx], dtype=bool)
    pool_tie = np.arange(m_pool, dtype=np.int64)  # pool_idx is already ordered by (s_eff, ref_rank)

    return {
        "poolIdx": pool_idx,
        "sPool": s_pool,
        "baseC": base_c,
        "meanS": mean_s,
        "stdS": std_s,
        "goldPool": gold_pool,
        "tieOrder": pool_tie,
        "nCand": n_cand,
        "nPool": m_pool,
        "nGold": int(g.shape[1]),
        "fullCorpusHits": int(g.any(axis=0).sum()),
        "poolCeilingHits": int(gold_pool.any(axis=0).sum()) if m_pool > 0 else 0,
        "sEffAnchorHits": int(gold_pool[: min(k, m_pool)].any(axis=0).sum()) if m_pool > 0 else 0,
        "orderRefHits": int(g[ref[:k_eff]].any(axis=0).sum()) if k_eff > 0 else 0,
        "topKSetAgreement": top_k_agreement,
        "sTopKExactSeqMatch": bool(np.array_equal(s_order[:k_eff], ref[:k_eff])),
    }


def zscore_columns(mat: np.ndarray, tol: float = 1e-9) -> np.ndarray:
    """Column-wise zero-mean unit-std standardization keeping near-constant columns at 0."""
    arr = np.asarray(mat, dtype=np.float64)
    if arr.shape[0] == 0 or arr.shape[1] == 0:
        return np.zeros_like(arr)
    mean = arr.mean(axis=0, keepdims=True)
    centered = arr - mean
    std = centered.std(axis=0, keepdims=True)
    out = np.zeros_like(centered)
    active = std.ravel() > tol
    if np.any(active):
        out[:, active] = centered[:, active] / std[:, active]
    return np.ascontiguousarray(out, dtype=np.float64)


def space_basis_full_and_pc(
    values67_pool: np.ndarray,
    n_pc: int = 20,
    tol: float = 1e-9,
) -> tuple[np.ndarray, np.ndarray, int]:
    """Return full-rank orthonormal basis Q_full and top-n_pc basis Q_pc of pool-z-scored values67."""
    z_pool = zscore_columns(values67_pool, tol=tol)
    q_full, rank, _ = orthonormal_basis_with_rank(z_pool, tol=tol)
    q_pc = np.ascontiguousarray(q_full[:, : min(n_pc, rank)], dtype=np.float64)
    return q_full, q_pc, rank


def best_rank_lower_bound(
    s: np.ndarray,
    eps: float,
    tol: float = BOUNDARY_TOL,
) -> np.ndarray:
    """Compute analytic best-possible rank lower bound under |delta_i| <= eps.

    For each candidate i:
        L_i(eps) = 1 + #{j != i : s_j - s_i > 2*eps + tol}.
    Boundary equalities s_j - s_i == 2*eps (within ``tol = 1e-12``) are NOT counted
    as strictly dominating i, so i is allowed to tie/enter ahead of j.
    """
    scores = np.asarray(s, dtype=np.float64)
    n = len(scores)
    if n == 0:
        return np.zeros(0, dtype=np.int64)
    if not np.isfinite(eps):
        return np.ones(n, dtype=np.int64)

    order = np.argsort(-scores, kind="stable")
    s_desc = scores[order]
    targets = -(s_desc + 2.0 * float(eps) + tol)
    counts = np.searchsorted(-s_desc, targets, side="left")
    lb = np.empty(n, dtype=np.int64)
    lb[order] = 1 + counts
    return lb


def slot_reachable_relaxed(
    s: np.ndarray,
    cover: np.ndarray,
    k: int,
    eps: float,
    tol: float = BOUNDARY_TOL,
) -> dict:
    """Relaxed slot reachability bound R_slot(eps) ignoring Top-K capacity contention.

    Gold slot g is counted reachable iff min_{i covers g} L_i(eps) <= K.
    Always satisfies R_box(eps) <= R_slot(eps) <= R_pool.
    """
    cov = np.asarray(cover, dtype=bool)
    n_cand, n_slots = cov.shape
    lb = best_rank_lower_bound(s, eps, tol=tol)
    k_eff = min(k, n_cand)

    reachable = np.zeros(n_slots, dtype=bool)
    best_slot_rank = np.full(n_slots, n_cand + 1, dtype=np.int64)
    for g in range(n_slots):
        supp = np.flatnonzero(cov[:, g])
        if len(supp) > 0:
            min_r = int(np.min(lb[supp]))
            best_slot_rank[g] = min_r
            reachable[g] = min_r <= k_eff

    in_pool_slots = cov.any(axis=0)
    hits = int(reachable.sum())
    provably_unreachable_in_pool = int((in_pool_slots & ~reachable).sum())
    return {
        "coverage": hits,
        "recall": float(hits / max(1, n_slots)),
        "reachableSlots": reachable,
        "bestSlotRank": best_slot_rank,
        "provablyUnreachableInPool": provably_unreachable_in_pool,
        "rankLowerBounds": lb,
    }


def _solve_window_milp(masks: list[int], n_slots: int, rem: int) -> int:
    """Exact MILP fallback for maximizing newly covered gold slots using <= rem candidates."""
    if rem <= 0 or not masks:
        return 0
    m = len(masks)
    slots = sorted({b for mk in masks for b in range(n_slots) if (mk >> b) & 1})
    n_s = len(slots)
    if n_s == 0:
        return 0
    n_vars = m + n_s
    c_obj = np.zeros(n_vars, dtype=np.float64)
    c_obj[m:] = -1.0
    rows, cols, vals, lbs, ubs = [], [], [], [], []
    # sum x_i <= rem
    rows.extend([0] * m)
    cols.extend(range(m))
    vals.extend([1.0] * m)
    lbs.append(-np.inf)
    ubs.append(float(rem))
    r_idx = 1
    for j, b in enumerate(slots):
        sup = [i for i, mk in enumerate(masks) if (mk >> b) & 1]
        rows.extend([r_idx] * (len(sup) + 1))
        cols.extend(sup + [m + j])
        vals.extend([1.0] * len(sup) + [-1.0])
        lbs.append(0.0)
        ubs.append(np.inf)
        r_idx += 1
    res = milp(
        c=c_obj,
        integrality=np.ones(n_vars, dtype=int),
        bounds=Bounds(np.zeros(n_vars), np.ones(n_vars)),
        constraints=LinearConstraint(sparse.csc_matrix((vals, (rows, cols)), shape=(r_idx, n_vars)), lbs, ubs),
    )
    if res.x is None:
        return 0
    chosen = [i for i in range(m) if res.x[i] > 0.5]
    cov = 0
    for i in chosen:
        cov |= masks[i]
    return cov.bit_count()


def _max_extra_coverage(win_masks: list[int], rem: int, n_slots: int) -> int:
    """Choose <= rem masks from win_masks maximizing union popcount."""
    if rem <= 0 or not win_masks:
        return 0
    # Deduplicate and drop masks strictly subsumed by another mask
    uniq = sorted(set(win_masks), key=lambda m: (-m.bit_count(), m))
    pruned: list[int] = []
    for m in uniq:
        if any((m & keep) == m for keep in pruned):
            continue
        pruned.append(m)
    if len(pruned) <= rem:
        union = 0
        for m in pruned:
            union |= m
        return union.bit_count()

    # Check number of distinct active slots
    active_union = 0
    for m in pruned:
        active_union |= m
    if active_union.bit_count() > 20:
        return _solve_window_milp(pruned, n_slots, rem)

    # Remap active slots to compact 0..L_rem-1 bits for compact DP
    slot_bits = [b for b in range(n_slots) if (active_union >> b) & 1]
    compact_masks = []
    for m in pruned:
        cm = 0
        for idx, b in enumerate(slot_bits):
            if (m >> b) & 1:
                cm |= 1 << idx
        compact_masks.append(cm)

    dp: dict[int, int] = {0: 0}
    best_cov = 0
    for cm in compact_masks:
        snapshot = list(dp.items())
        for cur_m, cur_cnt in snapshot:
            if cur_cnt >= rem:
                continue
            nxt = cur_m | cm
            if nxt == cur_m:
                continue
            nc = cur_cnt + 1
            prev_cnt = dp.get(nxt)
            if prev_cnt is None or nc < prev_cnt:
                dp[nxt] = nc
                bc = nxt.bit_count()
                if bc > best_cov:
                    best_cov = bc
        if len(dp) > 50000:
            return _solve_window_milp(pruned, n_slots, rem)
    return best_cov


def box_bound_exact(
    s: np.ndarray,
    cover: np.ndarray,
    k: int,
    eps: float,
    tie_order: np.ndarray | None = None,
    tol: float = BOUNDARY_TOL,
) -> dict:
    """Exact maximum Top-K gold slot coverage under arbitrary |delta_i| <= eps.

    Sweeps the lowest-scoring candidate ``p`` inside the selected Top-K subset S:
      - Forced set F_p = {q < p : s_ord[q] > s_ord[p] + 2*eps + tol} MUST enter S.
      - Optional window W_p = {q < p : s_ord[q] <= s_ord[p] + 2*eps + tol} MAY enter S
        up to remaining capacity ``K - 1 - |F_p|`` (subject to ``|F_p| <= K - 1``).
    For ``eps <= 0``, returns the exact Top-K coverage of ``rank_descending(s, tie_order)``.
    Boundary equalities ``s_q - s_p == 2*eps`` within ``tol = 1e-12`` are treated
    non-strictly (not forced ahead of p), guaranteeing ``R_mip <= R_box``.
    """
    scores = np.asarray(s, dtype=np.float64)
    cov = np.asarray(cover, dtype=bool)
    n_cand, n_slots = cov.shape
    if n_cand == 0 or n_slots == 0 or k <= 0:
        return {"coverage": 0, "recall": 0.0, "optimal": True}

    order = rank_descending(scores, tie_order)
    if n_cand <= k:
        hits = int(cov.any(axis=0).sum())
        return {"coverage": hits, "recall": float(hits / n_slots), "optimal": True}

    if not np.isfinite(eps):
        cand_masks_inf = [
            sum(1 << g for g in range(n_slots) if cov[i, g])
            for i in range(n_cand)
        ]
        hits = _max_extra_coverage([m for m in cand_masks_inf if m], k, n_slots)
        return {"coverage": hits, "recall": float(hits / n_slots), "optimal": True}

    if eps <= 0.0:
        hits = int(cov[order[:k]].any(axis=0).sum())
        return {"coverage": hits, "recall": float(hits / n_slots), "optimal": True}

    s_ord = scores[order]
    c_ord = cov[order]
    neg_s = -s_ord

    cand_masks = [
        sum(1 << g for g in range(n_slots) if c_ord[i, g])
        for i in range(n_cand)
    ]
    pref_masks = [0] * (n_cand + 1)
    for i in range(n_cand):
        pref_masks[i + 1] = pref_masks[i] | cand_masks[i]

    pool_full_mask = pref_masks[n_cand]
    max_possible = pool_full_mask.bit_count()
    if max_possible == 0:
        return {"coverage": 0, "recall": 0.0, "optimal": True}

    best_hits = int(c_ord[:k].any(axis=0).sum())
    two_eps_tol = 2.0 * float(eps) + tol

    for p in range(n_cand):
        f_end = int(np.searchsorted(neg_s, -(s_ord[p] + two_eps_tol), side="left"))
        if f_end > k - 1:
            break  # f_end is monotonically non-decreasing in p

        base_mask = pref_masks[f_end] | cand_masks[p]
        base_hits = base_mask.bit_count()
        if base_hits > best_hits:
            best_hits = base_hits
            if best_hits == max_possible:
                break

        rem = (k - 1) - f_end
        if rem <= 0:
            continue

        # Upper check: even if every remaining uncovered slot in W_p is covered, can it beat best_hits?
        rem_uncov_in_w = (pref_masks[p] ^ (pref_masks[p] & pref_masks[f_end])) & (~base_mask)
        if rem_uncov_in_w == 0:
            continue
        if base_hits + min(rem_uncov_in_w.bit_count(), n_slots) <= best_hits:
            continue

        win_masks = []
        for q in range(f_end, p):
            extra = cand_masks[q] & (~base_mask)
            if extra:
                win_masks.append(extra)
        if not win_masks:
            continue

        extra_hits = _max_extra_coverage(win_masks, rem, n_slots)
        if base_hits + extra_hits > best_hits:
            best_hits = base_hits + extra_hits
            if best_hits == max_possible:
                break

    return {
        "coverage": int(best_hits),
        "recall": float(best_hits / n_slots),
        "optimal": True,
    }


def solve_space_mip(
    base_c: np.ndarray,
    x_space: np.ndarray,
    cover: np.ndarray,
    k: int = 20,
    alpha: float = 0.25,
    w_bound: float = 50.0,
    time_limit: float = 20.0,
    mip_eps: float = 1e-5,
    tie_order: np.ndarray | None = None,
) -> dict:
    """Unified-pool offline MILP: max Top-K gold coverage for s = base_c + X w, |X_i w| <= alpha.

    Does NOT fall back to production coverage on infeasibility/failure, and reports
    ONLY actual realized Top-K coverage verified by descending sort of ``base_c + X w_sol``
    plus the solver dual upper bound when finite.
    """
    base = np.asarray(base_c, dtype=np.float64)
    xd = np.asarray(x_space, dtype=np.float64)
    cov_bool = np.asarray(cover, dtype=bool)
    n_cand, d = xd.shape
    n_slots = cov_bool.shape[1]
    max_possible = int(cov_bool.any(axis=0).sum()) if n_slots > 0 else 0

    if n_slots == 0 or max_possible == 0 or k <= 0:
        return {
            "coverage": 0,
            "recall": 0.0,
            "dualUpperBound": 0,
            "optimal": True,
            "infeasible": False,
            "status": 0,
            "mipGap": 0.0,
            "wAtBound": False,
            "w": np.zeros(d, dtype=np.float64),
        }

    base_order = rank_descending(base, tie_order)
    base_cov = int(cov_bool[base_order[: min(k, n_cand)]].any(axis=0).sum())

    if n_cand <= k:
        return {
            "coverage": max_possible,
            "recall": 1.0,
            "dualUpperBound": max_possible,
            "optimal": True,
            "infeasible": False,
            "status": 0,
            "mipGap": 0.0,
            "wAtBound": False,
            "w": np.zeros(d, dtype=np.float64),
        }

    if np.isfinite(alpha) and alpha <= 0.0:
        return {
            "coverage": base_cov,
            "recall": float(base_cov / n_slots),
            "dualUpperBound": base_cov,
            "optimal": True,
            "infeasible": False,
            "status": 0,
            "mipGap": 0.0,
            "wAtBound": False,
            "w": np.zeros(d, dtype=np.float64),
        }

    if d == 0:
        return {
            "coverage": base_cov,
            "recall": float(base_cov / n_slots),
            "dualUpperBound": base_cov,
            "optimal": True,
            "infeasible": False,
            "status": 0,
            "mipGap": 0.0,
            "wAtBound": False,
            "w": np.zeros(0, dtype=np.float64),
        }

    row_l1 = np.sum(np.abs(xd), axis=1)
    max_abs_delta = float(max(float(row_l1.max()), 1.0) * w_bound) if not np.isfinite(alpha) else float(alpha)
    t_lo = float(np.min(base)) - max_abs_delta - 1.0
    t_hi = float(np.max(base)) + max_abs_delta + 1.0
    t_span = max(2.0, t_hi - t_lo)
    big_m = np.abs(base - t_hi) + row_l1 * w_bound + t_span + 1.0

    # Variables: [w (d), t (1), y (n_cand), u (n_slots)]
    n_vars = d + 1 + n_cand + n_slots
    t_col = d
    y_start = d + 1
    u_start = y_start + n_cand

    c_obj = np.zeros(n_vars, dtype=np.float64)
    c_obj[u_start:] = -1.0

    integrality = np.zeros(n_vars, dtype=int)
    integrality[y_start:] = 1

    lb = np.full(n_vars, -w_bound, dtype=np.float64)
    ub = np.full(n_vars, w_bound, dtype=np.float64)
    lb[t_col], ub[t_col] = t_lo, t_hi
    lb[y_start:], ub[y_start:] = 0.0, 1.0

    rows: list[int] = []
    cols: list[int] = []
    vals: list[float] = []
    lbs: list[float] = []
    ubs: list[float] = []
    r_idx = 0

    for i in range(n_cand):
        nz = np.flatnonzero(np.abs(xd[i]) > 1e-12)
        # Selected (y_i=1): x_i w - t - M_i y_i >= mip_eps - base[i] - M_i
        rows.extend([r_idx] * (len(nz) + 2))
        cols.extend(list(map(int, nz)) + [t_col, y_start + i])
        vals.extend(list(map(float, xd[i, nz])) + [-1.0, -float(big_m[i])])
        lbs.append(mip_eps - float(base[i]) - float(big_m[i]))
        ubs.append(np.inf)
        r_idx += 1

        # Unselected (y_i=0): x_i w - t - M_i y_i <= -mip_eps - base[i]
        rows.extend([r_idx] * (len(nz) + 2))
        cols.extend(list(map(int, nz)) + [t_col, y_start + i])
        vals.extend(list(map(float, xd[i, nz])) + [-1.0, -float(big_m[i])])
        lbs.append(-np.inf)
        ubs.append(-mip_eps - float(base[i]))
        r_idx += 1

        if np.isfinite(alpha) and len(nz) > 0:
            rows.extend([r_idx] * len(nz))
            cols.extend(list(map(int, nz)))
            vals.extend(list(map(float, xd[i, nz])))
            lbs.append(-float(alpha))
            ubs.append(float(alpha))
            r_idx += 1

    # Cardinality sum y_i <= k
    rows.extend([r_idx] * n_cand)
    cols.extend(range(y_start, y_start + n_cand))
    vals.extend([1.0] * n_cand)
    lbs.append(-np.inf)
    ubs.append(float(k))
    r_idx += 1

    # Gold slot coverage u_g <= sum_{i covers g} y_i
    for g in range(n_slots):
        sup = np.flatnonzero(cov_bool[:, g])
        rows.extend([r_idx] * (len(sup) + 1))
        cols.extend([y_start + int(i) for i in sup] + [u_start + g])
        vals.extend([1.0] * len(sup) + [-1.0])
        lbs.append(0.0)
        ubs.append(np.inf)
        r_idx += 1

    a_mat = sparse.csc_matrix((vals, (rows, cols)), shape=(r_idx, n_vars))
    res = milp(
        c=c_obj,
        integrality=integrality,
        bounds=Bounds(lb, ub),
        constraints=LinearConstraint(a_mat, lbs, ubs),
        options={"time_limit": float(time_limit), "mip_rel_gap": 0.0},
    )

    if res.x is None:
        return {
            "coverage": None,
            "recall": None,
            "dualUpperBound": max_possible,
            "optimal": False,
            "infeasible": True,
            "status": int(res.status),
            "mipGap": None,
            "wAtBound": False,
            "w": np.zeros(d, dtype=np.float64),
        }

    w_sol = np.asarray(res.x[:d], dtype=np.float64)
    delta_sol = xd @ w_sol
    if np.isfinite(alpha):
        # Clamp tiny numerical solver primal tolerance overshoot (< 1e-7) if needed before verifying
        max_d = float(np.max(np.abs(delta_sol))) if len(delta_sol) else 0.0
        if max_d > float(alpha) and max_d <= float(alpha) + 1e-5:
            scale = float(alpha) / max_d
            w_sol = w_sol * scale
            delta_sol = xd @ w_sol

    s_sol = base + delta_sol
    top_k = rank_descending(s_sol, tie_order)[:k]
    realized_cov = int(cov_bool[top_k].any(axis=0).sum())

    raw_dual = getattr(res, "mip_dual_bound", None)
    if raw_dual is not None and np.isfinite(raw_dual):
        dual_ub = int(min(max_possible, max(realized_cov, int(np.floor(-float(raw_dual) + 1e-6)))))
    else:
        dual_ub = max_possible

    gap = getattr(res, "mip_gap", None)
    gap_val = None if (gap is None or not np.isfinite(gap)) else float(gap)
    w_at_bound = bool(np.any(np.abs(w_sol) >= (w_bound - 1e-5))) if len(w_sol) else False

    return {
        "coverage": realized_cov,
        "recall": float(realized_cov / n_slots),
        "dualUpperBound": dual_ub,
        "optimal": bool(res.success),
        "infeasible": False,
        "status": int(res.status),
        "mipGap": gap_val,
        "wAtBound": w_at_bound,
        "w": w_sol,
    }
