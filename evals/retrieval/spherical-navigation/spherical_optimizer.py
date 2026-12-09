"""Spherical unit-norm optimization (||w||_2 = 1) with training-inference objective alignment."""
from __future__ import annotations

import numpy as np
from scipy.optimize import minimize

from common import rank_descending
from direction_layers import (
    _eval_w_micro_r20,
    _prepare_pairwise_records,
    fit_pairwise_logistic,
    score_order_hits,
    select_lambda_and_fit,
)

TAU_GRID = (0.5, 1.0, 2.0)
PRIOR_GAMMA_GRID = (0.0, 0.02)


def prepare_centered_pairwise(
    records: list[dict],
) -> list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
    """Precompute pool-centered Z_c and positive/negative index arrays once per optimization call."""
    prepared = []
    for rec in records:
        gold = rec["goldPool"]
        any_g = gold.any(axis=1)
        pos = np.flatnonzero(any_g)
        neg = np.flatnonzero(~any_g)
        if len(pos) == 0 or len(neg) == 0:
            continue
        z = np.asarray(rec["ZPool"], dtype=np.float64)
        z_c = np.ascontiguousarray(z - z.mean(axis=0, keepdims=True), dtype=np.float64)
        base_c = np.ascontiguousarray(rec["baseC"], dtype=np.float64)
        prepared.append((z_c, base_c, pos, neg, np.empty(0)))
    return prepared


def normalize_unit_sphere(w: np.ndarray) -> np.ndarray:
    """Project nonzero vector w onto the unit L2 sphere S^{d-1}."""
    arr = np.asarray(w, dtype=np.float64)
    nrm = float(np.linalg.norm(arr))
    if nrm <= 1e-12:
        out = np.zeros_like(arr)
        if len(out):
            out[0] = 1.0
        return out
    return arr / nrm


def centered_linear_response(z_mat: np.ndarray, w: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Compute u = Zw - mean(Zw) and centered Z_c = Z - mean(Z, axis=0) cleanly."""
    z = np.asarray(z_mat, dtype=np.float64)
    z_c = z - z.mean(axis=0, keepdims=True)
    u = z_c @ np.asarray(w, dtype=np.float64)
    return u, z_c


def delta_lp_norm(u: np.ndarray, alpha: float, p: float) -> tuple[np.ndarray, float, float, np.ndarray]:
    """Overflow-safe alpha * u / ||u||_p along with S = sum(|u|/m)^p, r = ||u||_p, and scale ratio |u|/m."""
    arr = np.asarray(u, dtype=np.float64)
    if len(arr) == 0 or (np.isfinite(alpha) and alpha <= 0.0):
        return np.zeros_like(arr), 0.0, 0.0, np.zeros_like(arr)
    abs_u = np.abs(arr)
    m = float(np.max(abs_u))
    if m <= 1e-12:
        return np.zeros_like(arr), 0.0, 0.0, np.zeros_like(arr)
    if not np.isfinite(p):
        delta = (float(alpha) if np.isfinite(alpha) else 1.0) * (arr / m)
        return delta, m, 1.0, abs_u / m
    ratio = abs_u / m
    ratio_p = np.power(ratio, p)
    sum_p = float(np.sum(ratio_p))
    r = m * (sum_p ** (1.0 / float(p)))
    scale = float(alpha) if np.isfinite(alpha) else 1.0
    return scale * (arr / r), r, sum_p, ratio


def transform_response(
    z_mat: np.ndarray,
    w: np.ndarray,
    alpha: float,
    mode: str,
    tau: float = 1.0,
) -> np.ndarray:
    """Compute bounded score delta(w) under sup / lp:<p> / tanh / clip rules.

    All bounded modes strictly satisfy max|delta| <= alpha (within 1e-12) and
    satisfy exact scale invariance delta(c*w) == delta(w) when w is first
    projected onto ||w||_2 = 1.
    """
    if np.isfinite(alpha) and alpha <= 0.0:
        return np.zeros(z_mat.shape[0], dtype=np.float64)
    w_hat = normalize_unit_sphere(w)
    u, _ = centered_linear_response(z_mat, w_hat)
    a = float(alpha) if np.isfinite(alpha) else 1.0
    if mode == "sup":
        delta, _, _, _ = delta_lp_norm(u, a, float("inf"))
        return delta
    if mode.startswith("lp:"):
        p_val = float(mode.split(":", 1)[1])
        delta, _, _, _ = delta_lp_norm(u, a, p_val)
        return delta
    if mode == "tanh":
        return a * np.tanh(u / max(1e-6, float(tau)))
    if mode == "clip":
        return np.clip(a * (u / max(1e-6, float(tau))), -a, a)
    raise ValueError(f"Unknown transform mode: {mode}")


def order_with_mode(
    base_c: np.ndarray,
    z_mat: np.ndarray,
    w: np.ndarray,
    alpha: float,
    mode: str,
    tau: float = 1.0,
    tie_order: np.ndarray | None = None,
) -> np.ndarray:
    """Sort candidates descending under base_c + transform_response(..., mode)."""
    base = np.asarray(base_c, dtype=np.float64)
    n = len(base)
    tie = np.arange(n, dtype=np.int64) if tie_order is None else np.asarray(tie_order, dtype=np.int64)
    if np.isfinite(alpha) and alpha <= 0.0:
        return rank_descending(base, tie)
    delta = transform_response(z_mat, w, alpha, mode=mode, tau=tau)
    if float(np.max(np.abs(delta))) <= 1e-12:
        return rank_descending(base, tie)
    if not np.isfinite(alpha):
        return np.lexsort((tie, -base, -delta))
    return rank_descending(base + delta, tie)


def _response_and_grad_u(
    u: np.ndarray,
    alpha: float,
    mode: str,
    tau: float = 1.0,
) -> tuple[np.ndarray, callable]:
    """Return (delta, pullback(g_delta) -> g_u) for exact autodiff wrt centered u = Z_c w_hat."""
    a = float(alpha)
    if mode == "sup":
        abs_u = np.abs(u)
        m = float(np.max(abs_u))
        if m <= 1e-12:
            return np.zeros_like(u), lambda g_d: np.zeros_like(u)
        delta = a * (u / m)
        max_mask = abs_u >= (m - 1e-12)
        n_max = max(1, int(np.sum(max_mask)))

        def pb_sup(g_d: np.ndarray) -> np.ndarray:
            dot_ug = float(np.dot(u, g_d))
            dm_du = np.zeros_like(u)
            dm_du[max_mask] = np.sign(u[max_mask]) / float(n_max)
            return (a / m) * (g_d - (dot_ug / m) * dm_du)

        return delta, pb_sup

    if mode.startswith("lp:"):
        p_val = float(mode.split(":", 1)[1])
        delta, r, sum_p, ratio = delta_lp_norm(u, a, p_val)
        if r <= 1e-12:
            return np.zeros_like(u), lambda g_d: np.zeros_like(u)
        dr_du = np.sign(u) * (np.power(ratio, p_val - 1.0) / (sum_p ** (1.0 - 1.0 / p_val)))

        def pb_lp(g_d: np.ndarray) -> np.ndarray:
            dot_ug = float(np.dot(u, g_d))
            return (a / r) * (g_d - (dot_ug / r) * dr_du)

        return delta, pb_lp

    if mode == "tanh":
        t = max(1e-6, float(tau))
        y = np.tanh(u / t)
        delta = a * y
        deriv = (a / t) * (1.0 - y * y)
        return delta, lambda g_d: g_d * deriv

    if mode == "clip":
        t = max(1e-6, float(tau))
        raw = a * (u / t)
        delta = np.clip(raw, -a, a)
        active = np.abs(u) < t
        slope = a / t

        def pb_clip(g_d: np.ndarray) -> np.ndarray:
            out = np.zeros_like(g_d)
            out[active] = slope * g_d[active]
            return out

        return delta, pb_clip

    raise ValueError(f"Unknown mode: {mode}")


def spherical_loss_and_grad(
    v: np.ndarray,
    prep: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
    alpha: float,
    mode: str,
    tau: float = 1.0,
    w_prior: np.ndarray | None = None,
    prior_gamma: float = 0.0,
    radial_reg: float = 1e-4,
) -> tuple[float, np.ndarray]:
    """Exact pairwise logistic loss and Euclidean gradient wrt v where w_hat = v / ||v||_2."""
    nrm = float(np.linalg.norm(v))
    if nrm <= 1e-12:
        w_hat = np.zeros_like(v)
        w_hat[0] = 1.0
        nrm = 1.0
    else:
        w_hat = v / nrm

    n_q = float(len(prep))
    dim = len(v)
    tot_loss = 0.0
    grad_w_hat = np.zeros(dim, dtype=np.float64)

    for item in prep:
        z_c = item[0]
        base_c = item[1]
        pos = item[2]
        neg = item[3]
        u = z_c @ w_hat
        delta, pullback = _response_and_grad_u(u, alpha, mode=mode, tau=tau)
        scores = base_c + delta
        diff = scores[pos, None] - scores[neg, None].T
        tot_loss += float(np.mean(np.logaddexp(0.0, -diff)))
        p_err = 1.0 / (1.0 + np.exp(np.clip(diff, -40.0, 40.0)))
        scale = 1.0 / float(diff.size)
        g_delta = np.zeros(len(scores), dtype=np.float64)
        g_delta[pos] = -np.sum(p_err, axis=1) * scale
        g_delta[neg] = np.sum(p_err, axis=0) * scale
        g_u = pullback(g_delta)
        grad_w_hat += z_c.T @ g_u

    loss = tot_loss / n_q
    grad_w_hat /= n_q

    if w_prior is not None and prior_gamma > 0.0:
        wp = normalize_unit_sphere(w_prior)
        loss += float(prior_gamma) * (1.0 - float(np.dot(w_hat, wp)))
        grad_w_hat += -float(prior_gamma) * wp

    # Chain rule for w_hat = v / ||v||_2 gives exact tangent projection / ||v||_2
    tangent = (grad_w_hat - float(np.dot(w_hat, grad_w_hat)) * w_hat) / nrm

    # Mild radial anchor 0.5 * radial_reg * (||v||_2^2 - 1)^2 keeps ||v||_2 ~ 1
    if radial_reg > 0.0:
        diff_norm = nrm * nrm - 1.0
        loss += 0.25 * float(radial_reg) * (diff_norm * diff_norm)
        tangent += float(radial_reg) * diff_norm * v

    return float(loss), tangent


def fit_spherical_aligned(
    records: list[dict],
    alpha: float,
    mode: str,
    *,
    tau: float = 1.0,
    w_init: np.ndarray | None = None,
    w_prior: np.ndarray | None = None,
    prior_gamma: float = 0.0,
    max_iter: int = 25,
) -> np.ndarray:
    """Optimize unit-sphere direction w_hat on S^{d-1} aligning training loss with bounded inference."""
    if not records:
        return np.zeros(0, dtype=np.float64)
    dim = int(records[0]["ZPool"].shape[1])
    if np.isfinite(alpha) and alpha <= 0.0:
        return normalize_unit_sphere(w_init if w_init is not None else np.ones(dim, dtype=np.float64))

    prep = prepare_centered_pairwise(records)
    if not prep:
        return normalize_unit_sphere(w_init if w_init is not None else np.ones(dim, dtype=np.float64))

    # Warm-start from convex pairwise solution (normalized to unit sphere)
    if w_init is None:
        w0 = fit_pairwise_logistic(records, lam=1e-2, max_iter=30)
    else:
        w0 = np.asarray(w_init, dtype=np.float64)
    v_curr = normalize_unit_sphere(w0)

    def _run_lbfgs(v_start: np.ndarray, m_mode: str, n_iter: int) -> np.ndarray:
        res = minimize(
            lambda v: spherical_loss_and_grad(
                v, prep, alpha, m_mode, tau=tau, w_prior=w_prior, prior_gamma=prior_gamma
            ),
            v_start,
            jac=True,
            method="L-BFGS-B",
            options={"maxiter": n_iter, "ftol": 1e-6},
        )
        return normalize_unit_sphere(res.x)

    if mode == "sup":
        # Smooth L_p homotopy continuation p = 8 -> 16 -> 32, then exact-sup Riemannian Armijo subgradient steps
        for p_val in (8, 16, 32):
            v_curr = _run_lbfgs(v_curr, f"lp:{p_val}", max(8, max_iter // 2))
        best_w = v_curr.copy()
        best_loss, g_tan = spherical_loss_and_grad(
            best_w, prep, alpha, "sup", tau=tau, w_prior=w_prior, prior_gamma=prior_gamma, radial_reg=0.0
        )
        step = 0.25
        for _ in range(10):
            g_nrm = float(np.linalg.norm(g_tan))
            if g_nrm <= 1e-8:
                break
            cand_w = normalize_unit_sphere(best_w - step * (g_tan / g_nrm))
            cand_loss, cand_g = spherical_loss_and_grad(
                cand_w, prep, alpha, "sup", tau=tau, w_prior=w_prior, prior_gamma=prior_gamma, radial_reg=0.0
            )
            if cand_loss < best_loss - 1e-9:
                best_w, best_loss, g_tan = cand_w, cand_loss, cand_g
                step = min(0.5, step * 1.2)
            else:
                step *= 0.5
        return best_w

    if mode == "clip":
        # Warm start from smooth tanh, then run projected subgradient steps on exact clip objective
        v_curr = _run_lbfgs(v_curr, "tanh", max(15, max_iter // 2))
        best_w = v_curr.copy()
        best_loss, g_tan = spherical_loss_and_grad(
            best_w, prep, alpha, "clip", tau=tau, w_prior=w_prior, prior_gamma=prior_gamma, radial_reg=0.0
        )
        step = 0.2
        for _ in range(20):
            g_nrm = float(np.linalg.norm(g_tan))
            if g_nrm <= 1e-8:
                break
            cand_w = normalize_unit_sphere(best_w - step * (g_tan / g_nrm))
            cand_loss, cand_g = spherical_loss_and_grad(
                cand_w, prep, alpha, "clip", tau=tau, w_prior=w_prior, prior_gamma=prior_gamma, radial_reg=0.0
            )
            if cand_loss < best_loss - 1e-9:
                best_w, best_loss, g_tan = cand_w, cand_loss, cand_g
                step = min(0.4, step * 1.2)
            else:
                step *= 0.5
        return best_w

    return _run_lbfgs(v_curr, mode, max_iter)


def _eval_mode_micro_r20(
    records: list[dict],
    w: np.ndarray,
    alpha: float,
    mode: str,
    tau: float = 1.0,
    k: int = 20,
) -> float:
    hits_sum, slots_sum = 0, 0
    for rec in records:
        order = order_with_mode(rec["baseC"], rec["ZPool"], w, alpha, mode=mode, tau=tau, tie_order=rec["tieOrder"])
        h, g = score_order_hits(order, rec["goldPool"], k=k)
        hits_sum += h
        slots_sum += g
    return float(hits_sum / max(1, slots_sum))


def select_and_fit_spherical(
    train_records: list[dict],
    alpha: float,
    mode: str,
    *,
    w_prior: np.ndarray | None = None,
    use_prior_grid: bool = False,
    tau_override: float | None = None,
    w_init_override: np.ndarray | None = None,
    k: int = 20,
    max_iter: int = 25,
) -> dict:
    """Select tau (for tanh/clip) and optional spherical prior gamma via inner store validation, then refit."""
    if not train_records:
        return {"w": np.zeros(0, dtype=np.float64), "tau": 1.0, "priorGamma": 0.0}

    dim = int(train_records[0]["ZPool"].shape[1])
    if np.isfinite(alpha) and alpha <= 0.0:
        return {"w": normalize_unit_sphere(np.ones(dim)), "tau": 1.0, "priorGamma": 0.0}

    if tau_override is not None:
        taus = (float(tau_override),)
    else:
        taus = TAU_GRID if mode in ("tanh", "clip") else (1.0,)
    gammas = PRIOR_GAMMA_GRID if (use_prior_grid and w_prior is not None) else (0.0,)

    # Convex warm start computed once per training fold/category
    if w_init_override is not None:
        w_init = normalize_unit_sphere(w_init_override)
    else:
        w_conv, _ = select_lambda_and_fit(train_records, k=k)
        w_init = normalize_unit_sphere(w_conv)

    if len(taus) == 1 and len(gammas) == 1:
        w_fit = fit_spherical_aligned(
            train_records, alpha, mode, tau=taus[0], w_init=w_init, w_prior=w_prior, prior_gamma=gammas[0], max_iter=max_iter
        )
        return {"w": w_fit, "tau": float(taus[0]), "priorGamma": float(gammas[0]), "wInit": w_init}

    stores = sorted({(r["corpus"], r["userId"]) for r in train_records})
    if len(stores) >= 4:
        val_stores = {st for idx, st in enumerate(stores) if idx % 4 == 0}
        inner_tr = [r for r in train_records if (r["corpus"], r["userId"]) not in val_stores]
        inner_va = [r for r in train_records if (r["corpus"], r["userId"]) in val_stores]
    elif len(train_records) >= 8:
        inner_tr = [r for i, r in enumerate(train_records) if i % 4 != 0]
        inner_va = [r for i, r in enumerate(train_records) if i % 4 == 0]
    else:
        inner_tr, inner_va = train_records, []

    if not inner_tr or not inner_va:
        tau0 = float(tau_override) if tau_override is not None else 1.0
        gam0 = gammas[-1] if use_prior_grid else 0.0
        w_fit = fit_spherical_aligned(
            train_records, alpha, mode, tau=tau0, w_init=w_init, w_prior=w_prior, prior_gamma=gam0, max_iter=max_iter
        )
        return {"w": w_fit, "tau": tau0, "priorGamma": float(gam0), "wInit": w_init}

    w_inner_init = normalize_unit_sphere(fit_pairwise_logistic(inner_tr, lam=1e-2, max_iter=35))
    best_cfg = (taus[1] if len(taus) > 1 else taus[0], gammas[0])
    best_sc = -1.0
    for gam in gammas:
        for tau in taus:
            w_try = fit_spherical_aligned(
                inner_tr, alpha, mode, tau=tau, w_init=w_inner_init, w_prior=w_prior, prior_gamma=gam, max_iter=max(18, max_iter - 10)
            )
            sc = _eval_mode_micro_r20(inner_va, w_try, alpha, mode=mode, tau=tau, k=k)
            if sc > best_sc + 1e-12:
                best_sc = sc
                best_cfg = (tau, gam)

    best_tau, best_gam = best_cfg
    w_fit = fit_spherical_aligned(
        train_records, alpha, mode, tau=best_tau, w_init=w_init, w_prior=w_prior, prior_gamma=best_gam, max_iter=max_iter
    )
    return {"w": w_fit, "tau": float(best_tau), "priorGamma": float(best_gam), "wInit": w_init}
