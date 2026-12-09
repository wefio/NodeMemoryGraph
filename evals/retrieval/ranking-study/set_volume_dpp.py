"""PR #222 Round 5: DPP, regularized log-det information volume, and unified orthogonal residual operator."""
from __future__ import annotations

from time import perf_counter
import tracemalloc

import numpy as np
from scipy.linalg import solve_triangular

from adaptive_qkv import scale_columns
from brightness_graph import unit
from residual_budget_selection import potential_value


class OrthogonalResidualOperator:
    """Unified twice-iterated Modified Gram-Schmidt operator across property or addressing axes."""

    def __init__(self, initial_basis: np.ndarray | None = None, tol_rel: float = 1e-8, tol_abs: float = 1e-12) -> None:
        self.tol_rel = tol_rel
        self.tol_abs = tol_abs
        if initial_basis is None:
            self.basis = None
        else:
            self.basis = np.ascontiguousarray(initial_basis, dtype=np.float64)

    @classmethod
    def from_property_matrix(cls, raw_mat: np.ndarray, rank_tol: float = 1e-10) -> "OrthogonalResidualOperator":
        """Initialize orthonormal column basis along the sample axis (matches adaptive_qkv.Novelty)."""
        normed, _ = scale_columns(raw_mat)
        centered = normed - normed.mean(axis=0)
        u, s, _ = np.linalg.svd(centered, full_matrices=False)
        thresh = s[0] * rank_tol if len(s) else 0.0
        q = u[:, s > thresh]
        return cls(q)

    def _project_residual(self, vec: np.ndarray) -> np.ndarray:
        r = np.asarray(vec, dtype=np.float64).copy()
        if self.basis is None or self.basis.shape[1] == 0:
            return r
        # Two passes prevent loss of orthogonality in ill-conditioned candidate spaces.
        for _ in range(2):
            r -= self.basis @ (self.basis.T @ r)
        return r

    def add_property_columns(self, candidate_cols: np.ndarray) -> tuple[np.ndarray, list[float]]:
        """Run orthogonal innovation along the property axis to accept independent expansion columns."""
        if candidate_cols.shape[1] == 0:
            return candidate_cols, []
        if self.basis is None:
            self.basis = np.zeros((candidate_cols.shape[0], 0), dtype=np.float64)
        accepted = []
        ratios = []
        for j in range(candidate_cols.shape[1]):
            raw = candidate_cols[:, j] - candidate_cols[:, j].mean()
            denom = float(np.linalg.norm(raw))
            res = self._project_residual(raw)
            res_norm = float(np.linalg.norm(res))
            ratio = res_norm / denom if denom > self.tol_abs else 0.0
            ratios.append(ratio)
            if ratio > self.tol_rel and res_norm > self.tol_abs:
                self.basis = np.column_stack((self.basis, res / res_norm))
                accepted.append(j)
        return candidate_cols[:, accepted], ratios

    def batch_residual_norms_sq(self, z_mat: np.ndarray) -> np.ndarray:
        """Compute ||z_{i, perp}||_2^2 for all candidate rows in O(N d m)."""
        row_sq = np.sum(z_mat * z_mat, axis=1)
        if self.basis is None or self.basis.shape[1] == 0:
            return np.maximum(0.0, row_sq)
        proj = z_mat @ self.basis  # (N, m)
        return np.maximum(0.0, row_sq - np.sum(proj * proj, axis=1))

    def step_addressing(self, vec: np.ndarray, rem_sq: np.ndarray, all_rows: np.ndarray) -> tuple[float, bool]:
        """Append one candidate vector along the addressing axis and update all rem_sq in O(N d)."""
        if self.basis is None:
            self.basis = np.zeros((len(vec), 0), dtype=np.float64)
        res = self._project_residual(vec)
        res_norm = float(np.linalg.norm(res))
        if res_norm <= max(self.tol_abs, 1e-10):
            return 0.0, False
        q_new = res / res_norm
        self.basis = np.column_stack((self.basis, q_new))
        dots = all_rows @ q_new
        np.maximum(0.0, rem_sq - dots * dots, out=rem_sq)
        return res_norm * res_norm, True


def map_relevance(scores: np.ndarray, kind: str = "exp_temp", temp: float = 1.0) -> np.ndarray:
    """Map real-valued or signed scores cleanly to non-negative weights r_i >= 0."""
    s = np.asarray(scores, dtype=np.float64)
    n = len(s)
    if n == 0:
        return s.copy()
    sd = max(1e-6, float(np.std(s)))
    z = (s - float(np.mean(s))) / sd
    if kind == "min_max_01":
        ptp = float(np.ptp(s))
        return (s - float(np.min(s))) / ptp if ptp > 1e-12 else np.full(n, 0.5)
    if kind == "exp_temp":
        return np.exp(np.clip(temp * z, -4.0, 4.0))
    if kind == "softplus":
        zc = np.clip(z, -20.0, 20.0)
        return np.log1p(np.exp(zc))
    if kind == "rank_power":
        order = np.argsort(-s, kind="stable")
        ranks = np.empty(n, dtype=np.float64)
        ranks[order] = np.arange(n, dtype=np.float64)
        return (1.0 - ranks / max(1, n)) ** max(0.5, float(temp))
    if kind == "relu_shift":
        return np.maximum(0.0, z + 1.5)
    if kind == "unit_const":
        return np.ones(n, dtype=np.float64)
    raise ValueError(f"Unknown relevance mapping kind: {kind}")


def transform_space(raw_mat: np.ndarray, repr_kind: str = "unit_norm") -> np.ndarray:
    """Transform N x D response matrix into raw_01, unit_norm, centered, or orth_basis coordinates."""
    mat = np.asarray(raw_mat, dtype=np.float64)
    if mat.shape[1] == 0:
        return np.zeros((len(mat), 0), dtype=np.float64)
    u, valid = scale_columns(mat)
    u = u[:, valid]
    if u.shape[1] == 0:
        return np.zeros((len(mat), 0), dtype=np.float64)
    if repr_kind == "raw_01":
        return np.ascontiguousarray(u, dtype=np.float64)
    if repr_kind == "centered":
        return np.ascontiguousarray(u - u.mean(axis=0, keepdims=True), dtype=np.float64)
    if repr_kind == "unit_norm":
        c = u - u.mean(axis=0, keepdims=True)
        norms = np.linalg.norm(c, axis=1, keepdims=True)
        out = np.divide(c, norms, out=np.zeros_like(c), where=norms > 1e-12)
        return np.ascontiguousarray(out, dtype=np.float64)
    if repr_kind == "orth_basis":
        c = u - u.mean(axis=0, keepdims=True)
        left, s, _ = np.linalg.svd(c, full_matrices=False)
        thresh = s[0] * 1e-10 if len(s) and s[0] > 0 else 1e-12
        keep = s > thresh
        if not np.any(keep):
            return np.zeros((len(mat), 0), dtype=np.float64)
        # Scale by sqrt(N) so each orthonormal column retains unit per-item RMS energy.
        orth = left[:, keep] * np.sqrt(len(mat))
        norms = np.linalg.norm(orth, axis=1, keepdims=True)
        out = np.divide(orth, norms, out=np.zeros_like(orth), where=norms > 1e-12)
        return np.ascontiguousarray(out, dtype=np.float64)
    raise ValueError(f"Unknown representation kind: {repr_kind}")


def exact_reg_logdet(z_mat: np.ndarray, r: np.ndarray, indices: list[int] | np.ndarray, gamma: float = 1.0) -> float:
    """Direct slogdet evaluation of log det(I + gamma * sum_{i in S} r_i^2 z_i z_i^T)."""
    idx = np.asarray(indices, dtype=np.int64)
    d = z_mat.shape[1]
    if len(idx) == 0 or d == 0 or gamma <= 0.0:
        return 0.0
    v = z_mat[idx] * (np.sqrt(gamma) * r[idx, None])
    h = np.eye(d, dtype=np.float64) + v.T @ v
    _, ld = np.linalg.slogdet(h)
    return float(ld)


def exact_raw_dpp_logdet(z_mat: np.ndarray, r: np.ndarray, indices: list[int] | np.ndarray) -> float:
    """Direct slogdet of L_S = diag(r_S) Z_S Z_S^T diag(r_S); returns -inf if numerically singular."""
    idx = np.asarray(indices, dtype=np.int64)
    if len(idx) == 0:
        return 0.0
    v = z_mat[idx] * r[idx, None]
    gram = v @ v.T
    sign, ld = np.linalg.slogdet(gram)
    if sign <= 0 or ld < -40.0:
        return float("-inf")
    return float(ld)


def exact_sep_logdet(
    z_unit: np.ndarray, r: np.ndarray, indices: list[int] | np.ndarray, theta: float = 0.5, eps: float = 1e-3
) -> float:
    """Direct slogdet evaluation of theta * sum r_i + (1-theta) * log det(G_S + eps I)."""
    idx = np.asarray(indices, dtype=np.int64)
    if len(idx) == 0:
        return 0.0
    rel_sum = float(r[idx].sum())
    zv = z_unit[idx]
    gram = zv @ zv.T + eps * np.eye(len(idx), dtype=np.float64)
    _, ld = np.linalg.slogdet(gram)
    return float(theta * rel_sum + (1.0 - theta) * ld)


def select_reg_logdet_sm(
    z_mat: np.ndarray,
    r: np.ndarray,
    k_limit: int,
    *,
    gamma: float = 1.0,
    fallback_order: np.ndarray | None = None,
    track_memory: bool = False,
) -> dict:
    """Greedy selection under log det(I + gamma * sum r_i^2 z_i z_i^T) via batch Sherman-Morrison."""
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

    for step in range(k_eff):
        marginal = np.log1p(np.maximum(0.0, r_sq * quad))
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


def _cholesky_rank1_update(l_mat: np.ndarray, vec: np.ndarray) -> None:
    """In-place numerically stable rank-1 update of lower-triangular L for L L^T + v v^T."""
    x = vec.copy()
    d = len(x)
    for k in range(d):
        lkk = l_mat[k, k]
        xk = x[k]
        if abs(xk) <= 1e-18:
            continue
        r_val = float(np.hypot(lkk, xk))
        c = r_val / lkk
        s = xk / lkk
        l_mat[k, k] = r_val
        if k + 1 < d:
            l_tail = l_mat[k + 1 :, k]
            x_tail = x[k + 1 :]
            l_new = (l_tail + s * x_tail) / c
            x[k + 1 :] = c * x_tail - s * l_new
            l_mat[k + 1 :, k] = l_new


def select_reg_logdet_chol(
    z_mat: np.ndarray, r: np.ndarray, k_limit: int, *, gamma: float = 1.0, track_memory: bool = False
) -> dict:
    """Exact primal incremental-Cholesky reference solver for log det(I + gamma * sum r_i^2 z_i z_i^T)."""
    if track_memory:
        tracemalloc.start()
    t0 = perf_counter()
    n, d = z_mat.shape
    k_eff = min(k_limit, n)
    if d == 0 or k_eff == 0 or gamma <= 0.0:
        order = np.argsort(-r, kind="stable")
        return {"selected": order[:k_eff], "gains": np.zeros(k_eff), "order": order, "ms": 0.0, "peakBytes": 0}

    l_mat = np.eye(d, dtype=np.float64)
    sqrt_g = float(np.sqrt(gamma))
    r_sq = gamma * (r * r)
    used = np.zeros(n, dtype=bool)
    selected = np.empty(k_eff, dtype=np.int64)
    gains = np.empty(k_eff, dtype=np.float64)
    z_t = np.ascontiguousarray(z_mat.T, dtype=np.float64)

    for step in range(k_eff):
        y = solve_triangular(l_mat, z_t, lower=True, check_finite=False)
        quad = np.sum(y * y, axis=0)
        marginal = np.log1p(np.maximum(0.0, r_sq * quad))
        marginal[used] = -np.inf
        pick = int(np.argmax(marginal))
        selected[step] = pick
        gains[step] = float(marginal[pick])
        used[pick] = True
        if sqrt_g * r[pick] > 1e-12 and quad[pick] > 1e-18:
            _cholesky_rank1_update(l_mat, (sqrt_g * r[pick]) * z_mat[pick])

    rem = np.flatnonzero(~used)
    tail = rem[np.argsort(-r[rem], kind="stable")] if len(rem) else np.empty(0, dtype=np.int64)
    ms = (perf_counter() - t0) * 1000.0
    peak = 0
    if track_memory:
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
    return {"selected": selected, "gains": gains, "order": np.concatenate((selected, tail)), "ms": ms, "peakBytes": int(peak)}


def select_raw_dpp(
    z_mat: np.ndarray, r: np.ndarray, k_limit: int, *, stop_on_nonpos: bool = False, backfill: bool = True
) -> dict:
    """Greedy maximization of log det(L_S) via unified OrthogonalResidualOperator."""
    t0 = perf_counter()
    n, d = z_mat.shape
    k_eff = min(k_limit, n)
    if d == 0 or k_eff == 0:
        order = np.argsort(-r, kind="stable")
        return {"selected": order[:k_eff], "gains": np.zeros(k_eff), "order": order, "singularStopped": True, "ms": 0.0}

    op = OrthogonalResidualOperator(np.zeros((d, 0), dtype=np.float64))
    rem_sq = op.batch_residual_norms_sq(z_mat)
    log_r2 = 2.0 * np.log(np.maximum(1e-12, r))
    used = np.zeros(n, dtype=bool)
    chosen: list[int] = []
    gains: list[float] = []
    singular_stopped = False

    for _ in range(k_eff):
        valid = (~used) & (rem_sq > 1e-12)
        if not np.any(valid):
            singular_stopped = True
            break
        marginal = np.full(n, -np.inf, dtype=np.float64)
        marginal[valid] = log_r2[valid] + np.log(rem_sq[valid])
        pick = int(np.argmax(marginal))
        if stop_on_nonpos and marginal[pick] <= 0.0 and len(chosen) > 0:
            singular_stopped = True
            break
        _, ok = op.step_addressing(z_mat[pick], rem_sq, z_mat)
        if not ok:
            singular_stopped = True
            break
        used[pick] = True
        chosen.append(pick)
        gains.append(float(marginal[pick]))

    sel = np.array(chosen, dtype=np.int64)
    rem = np.flatnonzero(~used)
    tail = rem[np.argsort(-r[rem], kind="stable")] if len(rem) else np.empty(0, dtype=np.int64)
    order = np.concatenate((sel, tail))
    if backfill and len(sel) < k_eff and len(tail):
        sel_full = order[:k_eff]
    else:
        sel_full = sel
    return {
        "selected": sel,
        "selectedFilled": sel_full,
        "gains": np.array(gains, dtype=np.float64),
        "order": order,
        "singularStopped": singular_stopped,
        "ms": (perf_counter() - t0) * 1000.0,
    }


def select_sep_rel_div(
    z_unit: np.ndarray, r: np.ndarray, k_limit: int, theta: float = 0.5, eps: float = 1e-3, stop_on_nonpos: bool = False
) -> dict:
    """Maximize theta * sum r_i + (1-theta) * log det(G_S + eps I) in O(KNd) via Woodbury-Sherman-Morrison."""
    t0 = perf_counter()
    n, d = z_unit.shape
    k_eff = min(k_limit, n)
    if d == 0 or k_eff == 0:
        order = np.argsort(-r, kind="stable")
        return {"selected": order[:k_eff], "gains": np.zeros(k_eff), "order": order, "ms": 0.0}

    # Woodbury identity: det(G_{S+{i}}+eps I)/det(G_S+eps I) = eps + z_i^T H_eps^{-1} z_i,
    # where H_eps = I_d + (1/eps) * Z_S^T Z_S.
    h_inv = np.eye(d, dtype=np.float64)
    quad = np.sum(z_unit * z_unit, axis=1)
    inv_eps = 1.0 / eps
    used = np.zeros(n, dtype=bool)
    chosen: list[int] = []
    gains: list[float] = []

    for _ in range(k_eff):
        div_gain = np.log(eps + np.maximum(0.0, quad))
        marginal = theta * r + (1.0 - theta) * div_gain
        marginal[used] = -np.inf
        pick = int(np.argmax(marginal))
        if stop_on_nonpos and marginal[pick] <= 0.0 and len(chosen) > 0:
            break
        used[pick] = True
        chosen.append(pick)
        gains.append(float(marginal[pick]))

        zp = z_unit[pick]
        u_vec = h_inv @ zp
        alpha = 1.0 + inv_eps * float(np.dot(zp, u_vec))
        coef = inv_eps / alpha
        h_inv -= coef * np.outer(u_vec, u_vec)
        dots = z_unit @ u_vec
        quad = np.maximum(0.0, quad - coef * (dots * dots))

    sel = np.array(chosen, dtype=np.int64)
    rem = np.flatnonzero(~used)
    tail = rem[np.argsort(-r[rem], kind="stable")] if len(rem) else np.empty(0, dtype=np.int64)
    return {"selected": sel, "gains": np.array(gains), "order": np.concatenate((sel, tail)), "ms": (perf_counter() - t0) * 1000.0}


def select_mmr(z_unit: np.ndarray, r: np.ndarray, k_limit: int, theta: float = 0.65) -> dict:
    """Maximal Marginal Relevance: theta * norm(r_i) - (1-theta) * max_{j in S} cos(z_i, z_j) in O(KNd)."""
    t0 = perf_counter()
    n = len(r)
    k_eff = min(k_limit, n)
    r_ptp = float(np.ptp(r))
    r_norm = (r - float(np.min(r))) / r_ptp if r_ptp > 1e-12 else np.full(n, 0.5)
    max_sim = np.zeros(n, dtype=np.float64)
    used = np.zeros(n, dtype=bool)
    selected = np.empty(k_eff, dtype=np.int64)

    for step in range(k_eff):
        val = theta * r_norm if step == 0 else theta * r_norm - (1.0 - theta) * max_sim
        val[used] = -np.inf
        pick = int(np.argmax(val))
        selected[step] = pick
        used[pick] = True
        if z_unit.shape[1] > 0:
            sim = z_unit @ z_unit[pick]
            np.maximum(max_sim, sim, out=max_sim)

    rem = np.flatnonzero(~used)
    tail = rem[np.argsort(-r[rem], kind="stable")] if len(rem) else np.empty(0, dtype=np.int64)
    return {"selected": selected, "order": np.concatenate((selected, tail)), "ms": (perf_counter() - t0) * 1000.0}


def select_reg_logdet_budgeted(
    z_mat: np.ndarray,
    r: np.ndarray,
    sizes: np.ndarray,
    budget: int,
    *,
    gamma: float = 1.0,
    mode: str = "rubber_band",
    lam: float = 0.5,
    potential_kind: str = "quadratic",
    backfill: bool = False,
    limit: int = 100,
) -> dict:
    """Budgeted regularized log-det selection with continuous diversity strength gamma."""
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

    # Normalize Delta F against first-step scale so elastic lambda operates in matched dimensionless units.
    first_gains = np.log1p(np.maximum(0.0, r_sq * quad)) if eff_d > 0 else r.copy()
    gain_scale = max(1e-6, float(np.max(first_gains))) if n else 1.0

    for _ in range(min(limit, n)):
        fit = (~used) & (consumed + sizes <= budget)
        if not np.any(fit):
            break
        raw_df = np.log1p(np.maximum(0.0, r_sq * quad)) if eff_d > 0 else r.copy()
        df_norm = raw_df / gain_scale
        if mode == "hard_greedy":
            val = df_norm
        elif mode == "per_char":
            val = df_norm / np.maximum(1.0, sizes.astype(np.float64)) * 256.0
        elif mode == "rubber_band":
            u_now = consumed / max(1.0, float(budget))
            u_next = (consumed + sizes) / max(1.0, float(budget))
            delta_e = potential_value(potential_kind, u_next) - potential_value(potential_kind, u_now)
            val = df_norm - lam * delta_e
        else:
            raise ValueError(f"Unknown budget mode: {mode}")

        val[~fit] = -np.inf
        pick = int(np.argmax(val))
        if mode == "rubber_band" and val[pick] <= 0.0 and len(chosen) > 0:
            stopped_early = True
            if not backfill:
                break
            # Explicit backfill fallback packs highest-relevance remaining fitting items by r/size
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

    return {
        "chosen": np.array(chosen, dtype=np.int64),
        "usedChars": float(consumed),
        "stoppedEarly": stopped_early,
        "ms": (perf_counter() - t0) * 1000.0,
    }


def adaptive_gamma_from_dispersion(
    z_mat: np.ndarray,
    r: np.ndarray,
    top_k: int = 20,
    gamma_min: float = 0.01,
    gamma_max: float = 0.50,
) -> float:
    """Label-free smooth gamma(Q) from top-K relevance candidates' pairwise cosine dispersion."""
    n = len(r)
    k_eff = min(top_k, n)
    if k_eff < 2 or z_mat.shape[1] == 0:
        return gamma_min
    top_idx = np.argpartition(-r, k_eff - 1)[:k_eff]
    sub = z_mat[top_idx]
    norms = np.linalg.norm(sub, axis=1, keepdims=True)
    sub_u = np.divide(sub, norms, out=np.zeros_like(sub), where=norms > 1e-12)
    cos_m = sub_u @ sub_u.T
    mean_cos = float(np.mean(cos_m[np.triu_indices(k_eff, k=1)]))
    disp = float(np.clip(1.0 - mean_cos, 0.0, 1.0))
    return float(gamma_min + (gamma_max - gamma_min) * disp)


def set_geometry_stats(
    z_mat: np.ndarray, r: np.ndarray, selected: np.ndarray, gamma: float = 1.0
) -> dict[str, float]:
    """Compute effective rank, participation ratio, Gram log-det, regularized log-det, mean r, and mean cosine."""
    idx = np.asarray(selected, dtype=np.int64)
    if len(idx) == 0 or z_mat.shape[1] == 0:
        return {"effRank": 0.0, "pr": 0.0, "regLogDet": 0.0, "gramLogDet": 0.0, "meanRel": 0.0, "meanCos": 0.0}
    sub = z_mat[idx]
    norms = np.linalg.norm(sub, axis=1, keepdims=True)
    sub_u = np.divide(sub, norms, out=np.zeros_like(sub), where=norms > 1e-12)
    _, s, _ = np.linalg.svd(sub_u, full_matrices=False)
    e = s * s
    tot = float(e.sum())
    if tot > 1e-15:
        p = e / tot
        p_nz = p[p > 1e-15]
        eff_rank = float(np.exp(-np.sum(p_nz * np.log(p_nz))))
        pr = float((tot * tot) / max(1e-15, float(np.sum(e * e))))
    else:
        eff_rank = 0.0
        pr = 0.0

    reg_ld = exact_reg_logdet(z_mat, r, idx, gamma=gamma)
    gram = sub_u @ sub_u.T + 1e-6 * np.eye(len(idx), dtype=np.float64)
    _, gram_ld = np.linalg.slogdet(gram)
    if len(idx) >= 2:
        cos_mat = sub_u @ sub_u.T
        tri_u = cos_mat[np.triu_indices(len(idx), k=1)]
        mean_cos = float(np.mean(tri_u))
    else:
        mean_cos = 0.0
    return {
        "effRank": eff_rank,
        "pr": pr,
        "regLogDet": float(reg_ld),
        "gramLogDet": float(gram_ld),
        "meanRel": float(np.mean(r[idx])),
        "meanCos": mean_cos,
    }


def build_six_spaces(
    item: dict,
    matrix: np.ndarray,
    e: np.ndarray,
    ray: np.ndarray,
    state,
    view_qr: np.ndarray,
    *,
    directions: dict | None = None,
    beam_demand: np.ndarray | None = None,
) -> dict[str, np.ndarray]:
    """Construct the 6 evaluation spaces reusing the exact frozen adaptive-QKV + query-region outputs."""
    raw67 = item["values"]
    u67, valid67 = scale_columns(raw67)
    u67_act = u67[:, valid67]
    if directions is not None:
        dir_rows = np.vstack((directions["A"][:, valid67], directions["forward"][:, valid67], directions["reverse"][:, valid67]))
    else:
        dir_rows = np.vstack((np.log((len(u67_act) + 1.0) / (1.0 + u67_act.sum(axis=0))), ray[valid67]))
    _, s_d, vt_d = np.linalg.svd(dir_rows, full_matrices=False)
    illum_proj = vt_d[s_d > (s_d[0] * 1e-10 if len(s_d) else 0.0)]
    s_illum_sub = (u67_act - u67_act.mean(axis=0)) @ illum_proj.T

    beam_scores = np.asarray(beam_demand if beam_demand is not None else state.scores, dtype=np.float64)
    return {
        "S_raw67": raw67,
        "S_illum_sub": s_illum_sub,
        "S_expanded": matrix,
        "S_innov_only": e,
        "S_multibeam": beam_scores,
        "S_query_region": view_qr,
    }
