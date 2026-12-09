"""Query-adaptive perturbation amplitude alpha(q) and label-free query-feature gating."""
from __future__ import annotations

import numpy as np
from scipy.optimize import minimize

from common import rank_descending
from direction_layers import _prepare_pairwise_records, score_order_hits
from spherical_optimizer import (
    _response_and_grad_u,
    centered_linear_response,
    normalize_unit_sphere,
    transform_response,
)

GATE_OPS = ("offset_resp", "bidir_B", "rank_norm", "low_rank_mix", "multidir", "query_region")
B0_GRID = (-1.0, 0.0, 1.0, 2.0)
B1_GRID = (0.0, 0.5, 1.5, 3.0)
GATE_LAM_GRID = (1e-2, 1e-1)


def query_anchor_geometry(base_c: np.ndarray) -> tuple[float, float, float, float]:
    """Return label-free anchor geometry (gap20, top1_gap, head_std, flatness) inside descending P_q."""
    b = np.asarray(base_c, dtype=np.float64)
    m = len(b)
    if m == 0:
        return 0.0, 0.0, 0.0, 0.0
    gap20 = float(b[19] - b[20]) if m > 20 else 0.0
    head_end = min(20, m)
    top1_gap = float(b[0] - b[head_end - 1])
    head_std = float(np.std(b[:head_end]))
    # Higher flatness means a flatter/more uncertain production anchor margin around K=20
    flatness = float(-gap20 - 0.15 * head_std)
    return gap20, top1_gap, head_std, flatness


def query_feature_vector(rec: dict) -> np.ndarray:
    """Build 5-dim raw label-free query vector [hasTemporal, log1p(nTerms), top1_gap, gap20, head_std]."""
    gap20, top1_gap, head_std, _ = query_anchor_geometry(rec["baseC"])
    return np.array(
        [
            1.0 if rec.get("hasTemporalQuery") else 0.0,
            float(np.log1p(max(0, int(rec.get("nQueryTerms", 0))))),
            top1_gap,
            gap20,
            head_std,
        ],
        dtype=np.float64,
    )


def standardize_query_features(
    train_recs: list[dict],
    other_recs: list[dict] | None = None,
) -> tuple[np.ndarray, np.ndarray | None, np.ndarray, np.ndarray]:
    """Compute standardized [1.0, z(feat_0..4)] using training-fold mean/std strictly."""
    raw_tr = np.vstack([query_feature_vector(r) for r in train_recs]) if train_recs else np.zeros((0, 5))
    mean = raw_tr.mean(axis=0) if len(raw_tr) else np.zeros(5)
    std = np.maximum(1e-6, raw_tr.std(axis=0)) if len(raw_tr) else np.ones(5)

    def _encode(recs: list[dict]) -> np.ndarray:
        if not recs:
            return np.zeros((0, 6), dtype=np.float64)
        mat = np.vstack([query_feature_vector(r) for r in recs])
        z = (mat - mean) / std
        return np.hstack([np.ones((len(recs), 1), dtype=np.float64), z])

    tr_enc = _encode(train_recs)
    oth_enc = None if other_recs is None else _encode(other_recs)
    return tr_enc, oth_enc, mean, std


def adaptive_alpha_value(flatness: float, alpha_max: float, b0: float, b1: float) -> float:
    """Monotone sigmoid gate alpha(q) = alpha_max * sigmoid(b0 + b1 * flatness) in [0, alpha_max]."""
    if not np.isfinite(alpha_max) or alpha_max <= 0.0:
        return 0.0
    logit = float(np.clip(float(b0) + max(0.0, float(b1)) * float(flatness), -30.0, 30.0))
    sig = 1.0 / (1.0 + float(np.exp(-logit)))
    return float(alpha_max) * sig


def calibrate_adaptive_alpha_gate(
    train_records: list[dict],
    raw_deltas_train: list[np.ndarray],
    alpha_max: float,
    mode: str = "sup",
    tau: float = 1.0,
    k: int = 20,
    response_is_transformed: bool = False,
) -> tuple[float, float, float]:
    """Calibrate (b0, b1 >= 0) on training fold records via small grid maximizing micro R@20.

    Set response_is_transformed when inputs already contain bounded responses; those
    values are scaled by alpha(q) directly without centering or another transform.
    """
    if not train_records or alpha_max <= 0.0:
        return 0.0, 0.0, 0.0

    # Precompute unit-scaled raw response vectors r_i so scaling by alpha(q) is O(M) without re-centering
    unit_deltas: list[np.ndarray] = []
    flatnesses = np.empty(len(train_records), dtype=np.float64)
    golds = [rec["goldPool"] for rec in train_records]
    bases = [np.asarray(rec["baseC"], dtype=np.float64) for rec in train_records]
    ties = [rec["tieOrder"] for rec in train_records]
    tot_g = max(1, sum(int(r["nGold"]) for r in train_records))

    for idx, (rec, raw_d) in enumerate(zip(train_records, raw_deltas_train)):
        _, _, _, fl = query_anchor_geometry(rec["baseC"])
        flatnesses[idx] = fl
        d = np.asarray(raw_d, dtype=np.float64)
        dc = d if response_is_transformed else (d - float(np.mean(d)) if len(d) else d)
        if response_is_transformed:
            unit_deltas.append(dc)
        elif mode == "tanh":
            unit_deltas.append(np.tanh(dc / max(1e-6, float(tau))))
        elif mode == "clip":
            unit_deltas.append(np.clip(dc / max(1e-6, float(tau)), -1.0, 1.0))
        else:
            mx = float(np.max(np.abs(dc))) if len(dc) else 0.0
            unit_deltas.append(dc / mx if mx > 1e-12 else np.zeros_like(dc))

    best_cfg = (0.0, 0.0)
    best_score = -1.0
    for b1 in B1_GRID:
        for b0 in B0_GRID:
            logits = np.clip(b0 + b1 * flatnesses, -30.0, 30.0)
            alphas_q = float(alpha_max) / (1.0 + np.exp(-logits))
            hits_sum = 0
            for base, ud, gp, tie, aq in zip(bases, unit_deltas, golds, ties, alphas_q):
                ord_q = rank_descending(base + float(aq) * ud, tie)
                hits_sum += int(gp[ord_q[: min(k, len(ord_q))]].any(axis=0).sum())
            sc = float(hits_sum / tot_g)
            if sc > best_score + 1e-12:
                best_score = sc
                best_cfg = (float(b0), float(b1))

    return best_cfg[0], best_cfg[1], float(best_score)


def evaluate_adaptive_alpha_curve(
    records: list[dict],
    raw_deltas: list[np.ndarray],
    alpha_max: float,
    b0: float,
    b1: float,
    mode: str = "sup",
    tau: float = 1.0,
    k: int = 20,
    response_is_transformed: bool = False,
) -> list[int]:
    """Return per-query covered gold hits under alpha(q).

    Set response_is_transformed when raw_deltas are already bounded responses;
    they are scaled directly by alpha(q), without centering or retransforming.
    """
    hits: list[int] = []
    for rec, raw_d in zip(records, raw_deltas):
        if alpha_max <= 0.0:
            ord_q = rank_descending(rec["baseC"], rec["tieOrder"])
        else:
            _, _, _, fl = query_anchor_geometry(rec["baseC"])
            aq = adaptive_alpha_value(fl, alpha_max, b0, b1)
            d = np.asarray(raw_d, dtype=np.float64)
            dc = d if response_is_transformed else (d - float(np.mean(d)) if len(d) else d)
            if response_is_transformed:
                delta = aq * dc
            elif mode == "tanh":
                delta = aq * np.tanh(dc / max(1e-6, float(tau)))
            elif mode == "clip":
                delta = aq * np.clip(dc / max(1e-6, float(tau)), -1.0, 1.0)
            else:
                mx = float(np.max(np.abs(dc))) if len(dc) else 0.0
                delta = aq * (dc / mx) if mx > 1e-12 else np.zeros_like(dc)
            ord_q = rank_descending(rec["baseC"] + delta, rec["tieOrder"])
        h, _ = score_order_hits(ord_q, rec["goldPool"], k=k)
        hits.append(h)
    return hits


def build_basis_directions_matrix(
    rec: dict,
    w_l1_unit: np.ndarray,
    gate_ops: tuple[str, ...] = GATE_OPS,
) -> np.ndarray:
    """Build (M, n_dirs) normalized centered response basis per query: 6 L3 ops + 1 L1 spherical dir."""
    u_l1, _ = centered_linear_response(rec["ZPool"], normalize_unit_sphere(w_l1_unit))
    cols = []
    for op in gate_ops:
        raw = np.asarray(rec["l3DeltasPool"].get(op, np.zeros(rec["nPool"])), dtype=np.float64)
        c = raw - float(np.mean(raw)) if len(raw) else raw
        sd = float(np.std(c)) if len(c) else 0.0
        cols.append(c / sd if sd > 1e-9 else np.zeros_like(c))
    sd_l1 = float(np.std(u_l1)) if len(u_l1) else 0.0
    cols.append(u_l1 / sd_l1 if sd_l1 > 1e-9 else np.zeros_like(u_l1))
    return np.column_stack(cols)


def qadapt_gate_loss_and_grad(
    w_gate_flat: np.ndarray,
    prep_gate: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
    phi_mat: np.ndarray,
    alpha: float,
    mode: str,
    tau: float = 1.0,
    lam: float = 1e-2,
) -> tuple[float, np.ndarray]:
    """Exact pairwise logistic loss and gradient wrt softmax gate matrix W in R^{n_dirs x feat_dim}."""
    n_q = len(prep_gate)
    feat_dim = phi_mat.shape[1]
    n_dirs = len(w_gate_flat) // feat_dim
    w_mat = w_gate_flat.reshape(n_dirs, feat_dim)

    tot_loss = 0.0
    grad_w = np.zeros_like(w_mat)
    for idx, (dir_mat, base_c, pos, neg) in enumerate(prep_gate):
        phi = phi_mat[idx]
        logits = w_mat @ phi
        logits_s = logits - float(np.max(logits))
        exp_l = np.exp(logits_s)
        pi = exp_l / float(np.sum(exp_l))
        u = dir_mat @ pi
        u_c = u - float(np.mean(u))

        delta, pullback = _response_and_grad_u(u_c, alpha, mode=mode, tau=tau)
        scores = base_c + delta
        diff = scores[pos, None] - scores[neg, None].T
        tot_loss += float(np.mean(np.logaddexp(0.0, -diff)))
        p_err = 1.0 / (1.0 + np.exp(np.clip(diff, -40.0, 40.0)))
        scale = 1.0 / float(diff.size)
        g_delta = np.zeros(len(scores), dtype=np.float64)
        g_delta[pos] = -np.sum(p_err, axis=1) * scale
        g_delta[neg] = np.sum(p_err, axis=0) * scale

        g_uc = pullback(g_delta)
        # Centering pullback: dL/du = g_uc - mean(g_uc)
        g_u = g_uc - float(np.mean(g_uc))
        g_pi = dir_mat.T @ g_u
        # Softmax pullback: dL/dlogits = pi * (g_pi - dot(pi, g_pi))
        g_logits = pi * (g_pi - float(np.dot(pi, g_pi)))
        grad_w += np.outer(g_logits, phi)

    loss = tot_loss / float(n_q) + 0.5 * float(lam) * float(np.sum(w_mat * w_mat))
    grad = grad_w / float(n_q) + float(lam) * w_mat
    return float(loss), grad.ravel()


def fit_qadapt_gate(
    train_records: list[dict],
    w_l1_unit: np.ndarray,
    alpha: float,
    mode: str = "tanh",
    tau: float = 1.0,
    gate_ops: tuple[str, ...] = GATE_OPS,
    k: int = 20,
    max_iter: int = 35,
) -> dict:
    """Fit label-free linear softmax gate mixing 6 L3 directions + 1 L1 spherical direction."""
    phi_tr, _, mean_q, std_q = standardize_query_features(train_records)
    n_dirs = len(gate_ops) + 1
    feat_dim = phi_tr.shape[1]

    if not train_records or alpha <= 0.0:
        w_zero = np.zeros((n_dirs, feat_dim), dtype=np.float64)
        return {"W": w_zero, "meanQ": mean_q, "stdQ": std_q, "lam": 1e-2}

    def _make_prep(recs: list[dict], phis: np.ndarray) -> tuple[list, np.ndarray]:
        p_list, p_phis = [], []
        for r, ph in zip(recs, phis):
            any_g = r["goldPool"].any(axis=1)
            pos, neg = np.flatnonzero(any_g), np.flatnonzero(~any_g)
            if len(pos) == 0 or len(neg) == 0:
                continue
            dmat = build_basis_directions_matrix(r, w_l1_unit, gate_ops=gate_ops)
            p_list.append((dmat, np.asarray(r["baseC"], dtype=np.float64), pos, neg))
            p_phis.append(ph)
        return p_list, np.vstack(p_phis) if p_phis else np.zeros((0, feat_dim))

    # Inner store split to pick gate lambda
    stores = sorted({(r["corpus"], r["userId"]) for r in train_records})
    best_lam = GATE_LAM_GRID[0]
    if len(stores) >= 4 and len(GATE_LAM_GRID) > 1:
        val_st = {st for i, st in enumerate(stores) if i % 4 == 0}
        in_tr_idx = [i for i, r in enumerate(train_records) if (r["corpus"], r["userId"]) not in val_st]
        in_va_idx = [i for i, r in enumerate(train_records) if (r["corpus"], r["userId"]) in val_st]
        if in_tr_idx and in_va_idx:
            in_tr_recs = [train_records[i] for i in in_tr_idx]
            in_va_recs = [train_records[i] for i in in_va_idx]
            phi_itr, phi_iva, _, _ = standardize_query_features(in_tr_recs, in_va_recs)
            prep_itr, p_phi_itr = _make_prep(in_tr_recs, phi_itr)
            if prep_itr:
                best_sc = -1.0
                for lam in GATE_LAM_GRID:
                    res = minimize(
                        lambda wg: qadapt_gate_loss_and_grad(wg, prep_itr, p_phi_itr, alpha, mode, tau=tau, lam=lam),
                        np.zeros(n_dirs * feat_dim, dtype=np.float64),
                        jac=True,
                        method="L-BFGS-B",
                        options={"maxiter": max(15, max_iter - 10), "ftol": 1e-7},
                    )
                    hits_va = evaluate_qadapt_gate(
                        in_va_recs,
                        {"W": res.x.reshape(n_dirs, feat_dim), "meanQ": in_tr_mean(in_tr_recs)[0], "stdQ": in_tr_mean(in_tr_recs)[1]},
                        w_l1_unit,
                        alpha,
                        mode=mode,
                        tau=tau,
                        gate_ops=gate_ops,
                        k=k,
                        phi_override=phi_iva,
                    )
                    sc = float(sum(hits_va) / max(1, sum(r["nGold"] for r in in_va_recs)))
                    if sc > best_sc + 1e-12:
                        best_sc = sc
                        best_lam = lam

    prep_all, p_phi_all = _make_prep(train_records, phi_tr)
    if not prep_all:
        w_zero = np.zeros((n_dirs, feat_dim), dtype=np.float64)
        return {"W": w_zero, "meanQ": mean_q, "stdQ": std_q, "lam": best_lam}

    res_full = minimize(
        lambda wg: qadapt_gate_loss_and_grad(wg, prep_all, p_phi_all, alpha, mode, tau=tau, lam=best_lam),
        np.zeros(n_dirs * feat_dim, dtype=np.float64),
        jac=True,
        method="L-BFGS-B",
        options={"maxiter": max_iter, "ftol": 1e-7},
    )
    return {"W": res_full.x.reshape(n_dirs, feat_dim), "meanQ": mean_q, "stdQ": std_q, "lam": best_lam}


def in_tr_mean(recs: list[dict]) -> tuple[np.ndarray, np.ndarray]:
    mat = np.vstack([query_feature_vector(r) for r in recs])
    return mat.mean(axis=0), np.maximum(1e-6, mat.std(axis=0))


def evaluate_qadapt_gate(
    records: list[dict],
    model: dict,
    w_l1_unit: np.ndarray,
    alpha: float,
    mode: str = "tanh",
    tau: float = 1.0,
    gate_ops: tuple[str, ...] = GATE_OPS,
    k: int = 20,
    phi_override: np.ndarray | None = None,
) -> list[int]:
    """Evaluate fitted QAdapt_gate model and return per-query covered gold slot counts."""
    if not records:
        return []
    if alpha <= 0.0:
        return [score_order_hits(rank_descending(r["baseC"], r["tieOrder"]), r["goldPool"], k=k)[0] for r in records]

    w_mat = model["W"]
    if phi_override is None:
        raw_m = np.vstack([query_feature_vector(r) for r in records])
        z = (raw_m - model["meanQ"]) / model["stdQ"]
        phis = np.hstack([np.ones((len(records), 1), dtype=np.float64), z])
    else:
        phis = phi_override

    hits: list[int] = []
    for r, ph in zip(records, phis):
        dmat = build_basis_directions_matrix(r, w_l1_unit, gate_ops=gate_ops)
        logits = w_mat @ ph
        logits_s = logits - float(np.max(logits))
        exp_l = np.exp(logits_s)
        pi = exp_l / float(np.sum(exp_l))
        u = dmat @ pi
        delta = transform_response(u[:, None], np.ones(1), alpha, mode=mode, tau=tau)
        ord_q = rank_descending(r["baseC"] + delta, r["tieOrder"])
        h, _ = score_order_hits(ord_q, r["goldPool"], k=k)
        hits.append(h)
    return hits
