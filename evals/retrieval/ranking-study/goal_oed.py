"""PR #222 Round 6: Goal-Oriented Optimal Experimental Design (OED) on the shared Fisher matrix H_S."""
from __future__ import annotations

from time import perf_counter
import tracemalloc

import numpy as np
from scipy.special import softmax as _softmax


def _weighted_unit_centroid(z_mat: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """Compute L2-unit weighted centroid in R^d without touching labels."""
    w = np.maximum(0.0, np.asarray(weights, dtype=np.float64))
    s = float(w.sum())
    if s <= 1e-12 or z_mat.shape[1] == 0:
        return np.zeros(z_mat.shape[1], dtype=np.float64)
    vec = (w / s) @ z_mat
    nrm = float(np.linalg.norm(vec))
    return vec / nrm if nrm > 1e-12 else np.zeros(z_mat.shape[1], dtype=np.float64)


def _matrix_eff_rank(gram_m: np.ndarray) -> float:
    """Shannon effective rank exp(entropy) of PSD matrix eigenvalue spectrum."""
    if gram_m.size == 0:
        return 0.0
    vals = np.linalg.eigvalsh(gram_m)
    vals = np.maximum(0.0, vals)
    tot = float(vals.sum())
    if tot <= 1e-15:
        return 0.0
    p = vals / tot
    p_nz = p[p > 1e-15]
    return float(np.exp(-np.sum(p_nz * np.log(p_nz))))


def build_pooled_target_factors(
    z_mat: np.ndarray, state, utility: np.ndarray, r: np.ndarray
) -> dict:
    """Pool relevance-weighted ray centroids into one normalized target direction."""
    if z_mat.shape[1] == 0 or len(z_mat) == 0:
        return {"u_q": np.zeros((z_mat.shape[1], 0)), "c_dom": np.zeros(z_mat.shape[1]), "p": np.zeros(0), "wqEffRank": 0.0}
    scores = np.asarray(state.scores, dtype=np.float64)
    hits = np.asarray(state.hits, dtype=np.float64)
    ray_dirs: list[np.ndarray] = []
    ray_quals: list[float] = []
    for h in range(scores.shape[1]):
        mask = hits[:, h] > 0
        if np.any(mask):
            scores_z = (scores[:, h] - float(scores[:, h].mean())) / max(1e-6, float(scores[:, h].std()))
            cw = np.where(mask, np.exp(np.clip(scores_z, -3.0, 3.0)), 0.0)
            quality = float(utility[mask].mean())
        else:
            cw = np.maximum(0.0, r)
            quality = 0.0
        direction = _weighted_unit_centroid(z_mat, cw)
        if np.any(direction):
            ray_dirs.append(direction)
            ray_quals.append(quality)
    if not ray_dirs:
        return {"u_q": np.zeros((z_mat.shape[1], 0)), "c_dom": np.zeros(z_mat.shape[1]), "p": np.zeros(0), "wqEffRank": 0.0}
    weights = np.maximum(0.0, np.asarray(ray_quals, dtype=np.float64))
    if float(weights.sum()) <= 1e-12:
        weights = np.ones(len(ray_dirs), dtype=np.float64)
    pooled = weights @ np.vstack(ray_dirs)
    norm = float(np.linalg.norm(pooled))
    if norm <= 1e-12:
        return {"u_q": np.zeros((z_mat.shape[1], 0)), "c_dom": np.zeros(z_mat.shape[1]), "p": np.zeros(0), "wqEffRank": 0.0}
    direction = pooled / norm
    return {"u_q": direction[:, None], "c_dom": direction, "p": np.ones(1), "wqEffRank": 1.0}


def build_target_factors(
    z_mat: np.ndarray,
    state,
    utility: np.ndarray,
    beams: np.ndarray,
    demand: np.ndarray,
    r: np.ndarray,
    kind: str = "ray_softmax",
    beta: float = 2.0,
) -> dict:
    """Construct low-rank target factor U_Q (d x m) with W_Q = U_Q U_Q^T = sum_h p_h w_h w_h^T (tr(W_Q) <= 1)."""
    n, d = z_mat.shape
    if n == 0 or d == 0:
        return {"u_q": np.zeros((d, 0)), "c_dom": np.zeros(d), "p": np.zeros(0), "wqEffRank": 0.0}

    cols: list[np.ndarray] = []
    raw_weights: list[float] = []

    if kind == "ray_softmax":

        # Each column corresponds to one bidirectional illumination ray in state.scores
        scores_mat = np.asarray(state.scores, dtype=np.float64)
        hits_mat = np.asarray(state.hits, dtype=np.float64)
        for h in range(scores_mat.shape[1]):
            sc = scores_mat[:, h]
            top_mask = hits_mat[:, h] > 0
            if np.any(top_mask):
                sc_z = (sc - float(sc.mean())) / max(1e-6, float(sc.std()))
                cw = np.where(top_mask, np.exp(np.clip(sc_z, -3.0, 3.0)), 0.0)
                qual = float(utility[top_mask].mean())
            else:
                cw = np.maximum(0.0, r)
                qual = 0.0
            w_h = _weighted_unit_centroid(z_mat, cw)
            if np.any(w_h):
                cols.append(w_h)
                raw_weights.append(qual)
    elif kind in ("beam_softmax", "beam_uniform"):
        # Complementary beam response channels (demand is N x 4)
        for b in range(demand.shape[1]):
            dem = np.maximum(0.0, demand[:, b]) * np.maximum(1e-6, r)
            if not np.any(dem > 0):
                b_idx = int(beams[b])
                dem = np.maximum(0.0, state.hits[:, b_idx].astype(np.float64)) * np.maximum(1e-6, r)
            w_b = _weighted_unit_centroid(z_mat, dem)
            if np.any(w_b):
                cols.append(w_b)
                qual = float(np.sum(dem * utility) / max(1e-9, float(dem.sum())))
                raw_weights.append(qual)
    elif kind == "top_rel_cov":
        # Direct relevance-weighted covariance over top-20 relevant items (no ray bank needed)
        k_top = min(20, n)
        top_idx = np.argpartition(-r, k_top - 1)[:k_top]
        rw = _softmax(beta * (r[top_idx] - float(r[top_idx].mean())) / max(1e-6, float(r[top_idx].std())))
        for idx, weight in zip(top_idx, rw, strict=True):
            zi = z_mat[idx]
            nrm = float(np.linalg.norm(zi))
            if nrm > 1e-12:
                cols.append(zi / nrm)
                raw_weights.append(float(weight))
    else:
        raise ValueError(f"Unknown target matrix kind: {kind}")

    if not cols:
        dom = _weighted_unit_centroid(z_mat, r * r)
        if not np.any(dom):
            return {"u_q": np.zeros((d, 0)), "c_dom": np.zeros(d), "p": np.zeros(0), "wqEffRank": 0.0}
        return {"u_q": dom[:, None], "c_dom": dom, "p": np.ones(1), "wqEffRank": 1.0}

    w_arr = np.column_stack(cols)  # (d, m), each column unit norm
    rw_arr = np.asarray(raw_weights, dtype=np.float64)
    if kind in ("beam_uniform",):
        p = np.full(len(cols), 1.0 / len(cols), dtype=np.float64)
    elif kind == "top_rel_cov":
        p = rw_arr / max(1e-12, float(rw_arr.sum()))
    else:
        sd = max(1e-6, float(rw_arr.std()))
        p = _softmax(beta * (rw_arr - float(rw_arr.mean())) / sd)

    u_q = w_arr * np.sqrt(p)[None, :]  # W_Q = U_Q U_Q^T, tr(W_Q) = sum p_h = 1.0
    dom_col = int(np.argmax(p))
    c_dom = w_arr[:, dom_col]
    # Non-zero eigenvalues of W_Q = U_Q U_Q^T equal eigenvalues of U_Q^T U_Q (m x m)
    eff_rank = _matrix_eff_rank(u_q.T @ u_q)
    return {"u_q": np.ascontiguousarray(u_q, dtype=np.float64), "c_dom": c_dom, "p": p, "wqEffRank": eff_rank}


def exact_goal_oed(
    z_mat: np.ndarray, r: np.ndarray, indices: list[int] | np.ndarray, u_q: np.ndarray, gamma: float = 0.25
) -> float:
    """Exact tr(W_Q) - tr(W_Q H_S^{-1}) evaluated via matrix inverse."""
    idx = np.asarray(indices, dtype=np.int64)
    d = z_mat.shape[1]
    if d == 0 or u_q.shape[1] == 0:
        return 0.0
    tr_wq = float(np.sum(u_q * u_q))
    if len(idx) == 0 or gamma <= 0.0:
        return 0.0
    v = z_mat[idx] * (np.sqrt(gamma) * r[idx, None])
    h = np.eye(d, dtype=np.float64) + v.T @ v
    h_inv_uq = np.linalg.solve(h, u_q)
    return float(tr_wq - np.sum(u_q * h_inv_uq))


def exact_a_opt(z_mat: np.ndarray, r: np.ndarray, indices: list[int] | np.ndarray, gamma: float = 0.25) -> float:
    """Exact total uncertainty reduction d - tr(H_S^{-1})."""
    d = z_mat.shape[1]
    if d == 0:
        return 0.0
    return exact_goal_oed(z_mat, r, indices, np.eye(d, dtype=np.float64), gamma=gamma)


def exact_c_opt(
    z_mat: np.ndarray, r: np.ndarray, indices: list[int] | np.ndarray, c_vec: np.ndarray, gamma: float = 0.25
) -> float:
    """Exact directional uncertainty reduction c^T c - c^T H_S^{-1} c."""
    return exact_goal_oed(z_mat, r, indices, c_vec[:, None], gamma=gamma)


def select_oed(
    z_mat: np.ndarray,
    r: np.ndarray,
    k_limit: int,
    criterion: str = "Goal",
    *,
    gamma: float = 0.25,
    u_q: np.ndarray | None = None,
    c_vec: np.ndarray | None = None,
    fallback_order: np.ndarray | None = None,
    track_memory: bool = False,
) -> dict:
    """Select k_limit items using D, A, E_full, E_sub, C, or Goal OED via shared O(KN(d+m)+Kd^2) Sherman-Morrison."""
    if track_memory:
        tracemalloc.start()
    t0 = perf_counter()
    n, d = z_mat.shape
    k_eff = min(k_limit, n)
    if d == 0 or k_eff == 0 or gamma <= 0.0:
        order = np.argsort(-r, kind="stable") if fallback_order is None else np.asarray(fallback_order, dtype=np.int64)
        return {"selected": order[:k_eff], "gains": np.zeros(k_eff), "order": order, "ms": 0.0, "peakBytes": 0}

    h_inv = np.eye(d, dtype=np.float64)
    quad = np.sum(z_mat * z_mat, axis=1)
    r_sq = gamma * (r * r)
    used = np.zeros(n, dtype=bool)
    selected = np.empty(k_eff, dtype=np.int64)
    gains = np.empty(k_eff, dtype=np.float64)

    # Criterion-specific cached O(Nd) / O(Nm) projection matrices
    b_a = z_mat.copy() if criterion == "A" else None
    g_goal = np.ascontiguousarray(z_mat @ u_q, dtype=np.float64) if (criterion == "Goal" and u_q is not None and u_q.shape[1] > 0) else None
    g_c = np.ascontiguousarray(z_mat @ c_vec, dtype=np.float64) if (criterion == "C" and c_vec is not None) else None

    for step in range(k_eff):
        denom = 1.0 + r_sq * quad
        if criterion == "D":
            marginal = np.log1p(np.maximum(0.0, r_sq * quad))
        elif criterion == "A":
            assert b_a is not None
            num = np.sum(b_a * b_a, axis=1)
            marginal = (r_sq * num) / denom
        elif criterion == "C":
            assert g_c is not None
            marginal = (r_sq * (g_c * g_c)) / denom
        elif criterion == "Goal":
            if g_goal is None:
                marginal = r_sq * quad
            else:
                num = np.sum(g_goal * g_goal, axis=1)
                marginal = (r_sq * num) / denom
        elif criterion in ("E_full", "E_sub"):
            if criterion == "E_sub" and u_q is not None and u_q.shape[1] > 0:
                sub_mat = u_q.T @ (h_inv @ u_q)
                _, evecs = np.linalg.eigh(sub_mat)
                v_worst = h_inv @ (u_q @ evecs[:, -1])
            else:
                _, evecs = np.linalg.eigh(h_inv)
                v_worst = h_inv @ evecs[:, -1]
            proj = z_mat @ v_worst
            marginal = (r_sq * (proj * proj)) / denom
        else:
            raise ValueError(f"Unknown OED criterion: {criterion}")

        marginal[used] = -np.inf
        pick = int(np.argmax(marginal))
        selected[step] = pick
        gains[step] = float(marginal[pick])
        used[pick] = True

        rp2 = float(r_sq[pick])
        if rp2 > 1e-18 and quad[pick] > 1e-18:
            zp = z_mat[pick]
            u_vec = h_inv @ zp
            alpha = 1.0 + rp2 * float(np.dot(zp, u_vec))
            coef = rp2 / alpha
            h_inv -= coef * np.outer(u_vec, u_vec)
            dots = z_mat @ u_vec
            quad = np.maximum(0.0, quad - coef * (dots * dots))
            if b_a is not None:
                b_a -= coef * np.outer(dots, u_vec)
            if g_goal is not None:
                g_goal -= coef * np.outer(dots, g_goal[pick])
            if g_c is not None:
                g_c -= (coef * float(g_c[pick])) * dots

    rem = np.flatnonzero(~used)
    if len(rem):
        if fallback_order is not None:
            rem_set = set(rem.tolist())
            tail = np.array([int(i) for i in fallback_order if int(i) in rem_set], dtype=np.int64)
        else:
            tail = rem[np.argsort(-r[rem], kind="stable")]
        full_order = np.concatenate((selected, tail))
    else:
        full_order = selected
    ms = (perf_counter() - t0) * 1000.0
    peak = 0
    if track_memory:
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
    return {"selected": selected, "gains": gains, "order": full_order, "ms": ms, "peakBytes": int(peak)}


def select_oed_budgeted(
    z_mat: np.ndarray,
    r: np.ndarray,
    sizes: np.ndarray,
    budget: int,
    criterion: str = "Goal",
    *,
    gamma: float = 0.25,
    u_q: np.ndarray | None = None,
    c_vec: np.ndarray | None = None,
    mode: str = "rubber_band",
    lam: float = 0.5,
    backfill: bool = False,
    limit: int = 100,
) -> dict:
    """Budgeted OED selection integrated directly with existing rubber-band quadratic potential."""
    from residual_budget_selection import potential_value

    t0 = perf_counter()
    n, d = z_mat.shape
    eff_d = d if (d > 0 and gamma > 0.0) else 0
    h_inv = np.eye(eff_d, dtype=np.float64) if eff_d > 0 else np.zeros((0, 0), dtype=np.float64)
    quad = np.sum(z_mat * z_mat, axis=1) if eff_d > 0 else np.zeros(n, dtype=np.float64)
    r_sq = gamma * (r * r)
    used = np.zeros(n, dtype=bool)
    chosen: list[int] = []
    consumed = 0.0
    stopped_early = False

    b_a = z_mat.copy() if (eff_d > 0 and criterion == "A") else None
    g_goal = np.ascontiguousarray(z_mat @ u_q, dtype=np.float64) if (eff_d > 0 and criterion == "Goal" and u_q is not None and u_q.shape[1] > 0) else None
    g_c = np.ascontiguousarray(z_mat @ c_vec, dtype=np.float64) if (eff_d > 0 and criterion == "C" and c_vec is not None) else None

    def _marginal() -> np.ndarray:
        if eff_d == 0:
            return r.copy()
        denom = 1.0 + r_sq * quad
        if criterion == "D":
            return np.log1p(np.maximum(0.0, r_sq * quad))
        if criterion == "A":
            assert b_a is not None
            return (r_sq * np.sum(b_a * b_a, axis=1)) / denom
        if criterion == "C":
            assert g_c is not None
            return (r_sq * (g_c * g_c)) / denom
        if criterion == "Goal" and g_goal is not None:
            return (r_sq * np.sum(g_goal * g_goal, axis=1)) / denom
        return r_sq * quad

    gain_scale = max(1e-9, float(np.max(_marginal()))) if n else 1.0

    for _ in range(min(limit, n)):
        fit = (~used) & (consumed + sizes <= budget)
        if not np.any(fit):
            break
        df_norm = _marginal() / gain_scale
        if mode == "hard_greedy":
            val = df_norm
        elif mode == "per_char":
            val = df_norm / np.maximum(1.0, sizes.astype(np.float64)) * 256.0
        elif mode == "rubber_band":
            u_now = consumed / max(1.0, float(budget))
            u_next = (consumed + sizes) / max(1.0, float(budget))
            delta_e = potential_value("quadratic", u_next) - potential_value("quadratic", u_now)
            val = df_norm - lam * delta_e
        else:
            raise ValueError(f"Unknown budget mode: {mode}")

        val[~fit] = -np.inf
        pick = int(np.argmax(val))
        if mode == "rubber_band" and val[pick] <= 0.0 and len(chosen) > 0:
            stopped_early = True
            if not backfill:
                break
            rem_fit = np.flatnonzero(fit)
            order_rem = rem_fit[np.argsort(-(r[rem_fit] / np.maximum(1.0, sizes[rem_fit])), kind="stable")]
            for idx in order_rem:
                if consumed + sizes[idx] <= budget:
                    chosen.append(int(idx))
                    used[idx] = True
                    consumed += float(sizes[idx])
            break

        used[pick] = True
        chosen.append(pick)
        consumed += float(sizes[pick])
        if eff_d > 0 and r_sq[pick] > 1e-18 and quad[pick] > 1e-18:
            zp = z_mat[pick]
            u_vec = h_inv @ zp
            alpha = 1.0 + float(r_sq[pick]) * float(np.dot(zp, u_vec))
            coef = float(r_sq[pick]) / alpha
            h_inv -= coef * np.outer(u_vec, u_vec)
            dots = z_mat @ u_vec
            quad = np.maximum(0.0, quad - coef * (dots * dots))
            if b_a is not None:
                b_a -= coef * np.outer(dots, u_vec)
            if g_goal is not None:
                g_goal -= coef * np.outer(dots, g_goal[pick])
            if g_c is not None:
                g_c -= (coef * float(g_c[pick])) * dots

    return {
        "chosen": np.array(chosen, dtype=np.int64),
        "usedChars": float(consumed),
        "stoppedEarly": stopped_early,
        "ms": (perf_counter() - t0) * 1000.0,
    }
