"""Reverse residual addressing, analytic Omega_i^(K) light-cone brightness, and bidirectional ray retrieval."""
from __future__ import annotations

from dataclasses import dataclass
from time import perf_counter

import numpy as np
from scipy import sparse
from scipy.special import ndtr

from cross_space_protocol import measure_space_geometry
from residual_directions import (
    _safe_unit,
    _softmax,
    aggregate_multi_direction_scores,
    select_multi_direction_dynamic,
)


@dataclass
class ReverseResidualResult:
    """Outputs of O(ND) exact Leave-One-Out reverse residual addressing."""

    mu_r: np.ndarray
    p_r_a: np.ndarray
    p_r_not_a: np.ndarray
    g_top: np.ndarray
    g_low: np.ndarray
    r_ctr: np.ndarray
    r_foc: np.ndarray
    r_hat: np.ndarray
    q_dir: np.ndarray
    loo_top: np.ndarray
    loo_low: np.ndarray
    loo_unif: np.ndarray
    loo_diff: np.ndarray
    q_ray_align: np.ndarray
    sal_gate: np.ndarray
    pure_reverse_score: np.ndarray
    ctrl_rev_self_leak: np.ndarray
    ctrl_rev_raw_norm: np.ndarray
    ctrl_rev_raw_density: np.ndarray
    elapsed_ms: float
    bytes_used: int


def build_space_common_base(raw_mat: np.ndarray) -> dict:
    """Measure mandatory geometry and construct dimension-agnostic active u and A_tidf."""
    geom = measure_space_geometry(raw_mat)
    u = geom["u_full"]
    act = geom["active_mask"]
    n_cand = max(1, len(u))

    df_cont = u.sum(axis=0)
    w_tidf = np.log((n_cand + 1.0) / (df_cont + 1.0)) * act
    a_vec = _safe_unit(w_tidf, act)
    s_a = u @ a_vec

    u_act = u[:, act]
    if u_act.shape[1] > 0:
        p90_act = np.percentile(u_act, 90, axis=0)
        s_p90 = np.maximum(0.0, u_act - p90_act[None, :]).mean(axis=1)
    else:
        s_p90 = np.zeros(len(u), dtype=np.float64)

    return {
        "geom": geom,
        "u": u,
        "act": act,
        "w_tidf": w_tidf,
        "a_vec": a_vec,
        "s_a": s_a,
        "s_p90": s_p90,
    }


def _zscore(x: np.ndarray) -> np.ndarray:
    if len(x) == 0:
        return x.copy()
    mu = float(np.mean(x))
    sd = max(1e-6, float(np.std(x)))
    return (x - mu) / sd


def compute_forward_ab_bank(
    u: np.ndarray,
    act: np.ndarray,
    w_tidf: np.ndarray,
    a_vec: np.ndarray,
    s_a: np.ndarray,
    turn_rel,
    m16: np.ndarray,
    q16: np.ndarray,
    qk16: np.ndarray,
) -> dict:
    """Construct dimension-agnostic forward B1..B5 bank matching Round 3 / cross-space protocol."""
    n_cand = max(1, len(u))
    p_r_mean = u.mean(axis=0)
    p_r_p90 = np.percentile(u, 90, axis=0)
    s0_z = _zscore(s_a)
    g_top = _softmax(2.0 * s0_z)
    g_low = _softmax(-2.0 * s0_z)

    g_nbr = np.asarray(turn_rel @ g_top, dtype=np.float64).ravel()
    nbr_sum = float(g_nbr.sum())
    g_nbr = g_nbr / nbr_sum if nbr_sum > 1e-12 else g_top

    p_r_a = g_top @ u
    p_r_not_a = g_low @ u
    p_r_nbr = g_nbr @ u
    p_m_a = g_top @ m16

    uc = u - p_r_mean[None, :]
    mc = m16 - m16.mean(axis=0, keepdims=True)
    sigma_rm = (uc.T @ mc) / n_cand
    delta_m = (q16 - p_m_a) * qk16

    b1 = _safe_unit((p_r_p90 - p_r_a) * (1.0 + w_tidf), act)
    raw_b2 = (p_r_a - p_r_not_a) * (w_tidf ** 2)
    b2 = _safe_unit(raw_b2 - float(np.dot(raw_b2, a_vec)) * a_vec, act)
    b3 = _safe_unit(sigma_rm @ delta_m, act)
    b4 = _safe_unit((p_r_nbr - p_r_a) * (1.0 + w_tidf), act)
    std_all = np.sqrt(np.mean(uc ** 2, axis=0))
    std_top = np.sqrt(g_top @ (uc ** 2))
    raw_b5 = (std_top - std_all) * w_tidf
    b5 = _safe_unit(raw_b5 - float(np.dot(raw_b5, a_vec)) * a_vec, act)

    b_bank = np.vstack((b1, b2, b3, b4, b5))
    s_b = u @ b_bank.T
    s_mat = np.column_stack((s_a, s_a[:, None] + 0.5 * s_b))
    aggs = aggregate_multi_direction_scores(s_mat)
    return {
        "b_bank": b_bank,
        "s_b": s_b,
        "s_mat": s_mat,
        "aggs": aggs,
        "sigma_rm": sigma_rm,
        "delta_m": delta_m,
        "p_r_a": p_r_a,
        "p_r_not_a": p_r_not_a,
        "g_top": g_top,
        "g_low": g_low,
    }


def compute_reverse_residuals(
    u: np.ndarray,
    act: np.ndarray,
    s_a: np.ndarray,
    m16: np.ndarray,
    q16: np.ndarray,
    qk16: np.ndarray,
) -> ReverseResidualResult:
    """Compute exact O(ND) Leave-One-Out reverse residuals (-B_i = P_R_A - C_i) and self-leak controls."""
    t0 = perf_counter()
    n_cand = len(u)
    d_dim = u.shape[1]

    mu_r = u.mean(axis=0)
    s0_z = _zscore(s_a)
    g_top = _softmax(2.0 * s0_z)
    g_low = _softmax(-2.0 * s0_z)
    p_r_a = g_top @ u
    p_r_not_a = g_low @ u

    # Reverse residual centers stay strictly in active evaluation space R^D
    r_ctr = u - mu_r[None, :]
    r_foc = u - p_r_a[None, :]

    norms = np.linalg.norm(r_foc, axis=1)
    safe_norms = np.where(norms > 1e-12, norms, 1.0)
    r_hat = np.where((norms > 1e-12)[:, None], r_foc / safe_norms[:, None], 0.0)
    hat_sq = np.sum(r_hat * r_hat, axis=1)  # 1.0 for active nonzero residuals, 0.0 otherwise

    # Exact O(ND) Leave-One-Out inner products without N x N matrix construction
    v_top = g_top @ r_hat
    v_low = g_low @ r_hat
    v_unif = r_hat.mean(axis=0)

    dot_top = r_hat @ v_top
    dot_low = r_hat @ v_low
    dot_unif = r_hat @ v_unif

    loo_top = (dot_top - g_top * hat_sq) / np.maximum(1e-9, 1.0 - g_top)
    loo_low = (dot_low - g_low * hat_sq) / np.maximum(1e-9, 1.0 - g_low)
    inv_n = 1.0 / max(1, n_cand)
    loo_unif = (dot_unif - inv_n * hat_sq) / np.maximum(1e-9, 1.0 - inv_n)
    loo_diff = loo_top - loo_low

    # Map shared property gap Q_M - P_{M,A} cleanly into R^D via Sigma_{R,M}
    mc = m16 - m16.mean(axis=0, keepdims=True)
    sigma_rm = (r_ctr.T @ mc) / max(1, n_cand)
    p_m_a = g_top @ m16
    delta_m = (q16 - p_m_a) * qk16
    q_dir = _safe_unit(sigma_rm @ delta_m, act)
    q_ray_align = r_hat @ q_dir

    # Smooth bounded residual salience saturates extreme isolated noise norms
    med_norm = max(1e-6, float(np.median(norms))) if n_cand else 1.0
    sal_gate = np.tanh(norms / med_norm)

    # Pure reverse score uses ONLY reverse LOO resonance and Q->M reverse ray (no s_a added)
    pure_reverse = sal_gate * (loo_diff + 0.5 * q_ray_align)

    bytes_used = int(
        r_ctr.nbytes + r_foc.nbytes + r_hat.nbytes + v_top.nbytes * 4 + d_dim * 16 * 8
    )
    return ReverseResidualResult(
        mu_r=mu_r,
        p_r_a=p_r_a,
        p_r_not_a=p_r_not_a,
        g_top=g_top,
        g_low=g_low,
        r_ctr=r_ctr,
        r_foc=r_foc,
        r_hat=r_hat,
        q_dir=q_dir,
        loo_top=loo_top,
        loo_low=loo_low,
        loo_unif=loo_unif,
        loo_diff=loo_diff,
        q_ray_align=q_ray_align,
        sal_gate=sal_gate,
        pure_reverse_score=pure_reverse,
        ctrl_rev_self_leak=dot_top,
        ctrl_rev_raw_norm=norms,
        ctrl_rev_raw_density=dot_unif,
        elapsed_ms=(perf_counter() - t0) * 1000.0,
        bytes_used=bytes_used,
    )


def reverse_spectral_directions(
    u: np.ndarray,
    r_foc: np.ndarray,
    g_top: np.ndarray,
    act: np.ndarray,
    w_tidf: np.ndarray,
    forward_basis: np.ndarray | None = None,
) -> dict:
    """Extract data-driven PR spectral reverse modes, LOO spectral pool score, and novelty vs forward A+B."""
    t0 = perf_counter()
    n_cand, d_dim = u.shape
    if n_cand < 2 or not np.any(act):
        return {
            "r_eff": 0,
            "pr_rev": 0.0,
            "energy_captured": 0.0,
            "novelty_vs_forward": 0.0,
            "b_rev": np.zeros((0, d_dim), dtype=np.float64),
            "lam": np.zeros(0, dtype=np.float64),
            "s_rev_svd_pool": np.zeros(n_cand, dtype=np.float64),
            "elapsed_ms": (perf_counter() - t0) * 1000.0,
        }

    w_sqrt = np.sqrt(np.maximum(1e-9, g_top))[:, None]
    rc_w = w_sqrt * r_foc
    _, s_svd, vt_svd = np.linalg.svd(rc_w, full_matrices=False)
    e = s_svd ** 2
    tot_e = float(e.sum())
    if tot_e <= 1e-15:
        return {
            "r_eff": 0,
            "pr_rev": 0.0,
            "energy_captured": 0.0,
            "novelty_vs_forward": 0.0,
            "b_rev": np.zeros((0, d_dim), dtype=np.float64),
            "lam": np.zeros(0, dtype=np.float64),
            "s_rev_svd_pool": np.zeros(n_cand, dtype=np.float64),
            "elapsed_ms": (perf_counter() - t0) * 1000.0,
        }

    pr_rev = float((tot_e ** 2) / max(1e-15, float(np.sum(e ** 2))))
    r_eff = int(np.clip(np.ceil(pr_rev), 2, min(8, len(s_svd))))
    lam = e[:r_eff] / max(1e-15, float(e[:r_eff].sum()))
    energy_captured = float(e[:r_eff].sum() / tot_e)

    # Align mode polarity with rarity vector so signs are deterministic and never arbitrary
    b_list = []
    for k in range(r_eff):
        vk = vt_svd[k] * act
        if float(np.dot(vk, w_tidf)) < 0.0:
            vk = -vk
        b_list.append(_safe_unit(vk * (1.0 + 0.5 * w_tidf), act))
    b_rev = np.vstack(b_list)

    # Exact O(N r D) LOO spectral pool coherence across r_eff reverse modes
    p_rev = r_foc @ b_rev.T  # (N, r_eff)
    p_norms = np.maximum(1e-6, np.linalg.norm(p_rev, axis=1, keepdims=True))
    p_unit = p_rev / p_norms
    m_pool = g_top @ p_unit  # (r_eff,)
    m_loo = (m_pool[None, :] - g_top[:, None] * p_unit) / np.maximum(1e-9, (1.0 - g_top)[:, None])
    s_rev_svd_pool = np.sum((p_unit * m_loo) * lam[None, :], axis=1) + 0.25 * (p_rev @ lam)

    novelty = 0.0
    if forward_basis is not None and len(forward_basis) > 0:
        # Compute orthonormal basis of forward_basis [A, B1..B5] safely via SVD
        _, sf, vtf = np.linalg.svd(forward_basis, full_matrices=False)
        keep = sf > (sf[0] * 1e-8 if len(sf) and sf[0] > 0 else 1e-12)
        if np.any(keep):
            q_fwd = vtf[keep]  # (r_fwd, D) orthonormal rows
            proj_on_fwd = (b_rev @ q_fwd.T) @ q_fwd
            resid = b_rev - proj_on_fwd
            b_fro = float(np.linalg.norm(b_rev))
            novelty = float(np.linalg.norm(resid) / b_fro) if b_fro > 1e-12 else 0.0

    return {
        "r_eff": r_eff,
        "pr_rev": pr_rev,
        "energy_captured": energy_captured,
        "novelty_vs_forward": novelty,
        "b_rev": b_rev,
        "lam": lam,
        "s_rev_svd_pool": s_rev_svd_pool,
        "elapsed_ms": (perf_counter() - t0) * 1000.0,
    }


def build_bidir_subspace_basis(a_vec: np.ndarray, b_fwd: np.ndarray, b_rev: np.ndarray, max_dim: int = 10) -> np.ndarray:
    """Orthonormal basis Q_sub (r x D) spanning A + forward B + reverse SVD modes for Omega_i^(K)."""
    rows = [a_vec[None, :]]
    if len(b_fwd) > 0:
        rows.append(b_fwd[: min(5, len(b_fwd))])
    if len(b_rev) > 0:
        rows.append(b_rev[: min(4, len(b_rev))])
    stacked = np.vstack(rows)
    _, s, vt = np.linalg.svd(stacked, full_matrices=False)
    if len(s) == 0 or s[0] <= 1e-12:
        return np.zeros((0, a_vec.shape[0]), dtype=np.float64)
    keep = s > s[0] * 1e-6
    basis = vt[keep][:max_dim]
    return np.ascontiguousarray(basis, dtype=np.float64)


def analytic_omega_brightness(
    u: np.ndarray,
    w0_full: np.ndarray,
    sub_basis: np.ndarray,
    k_top: int = 20,
    sigma_w: float = 0.65,
) -> dict:
    """Closed-form Gaussian light-cone estimate Phi((mu_i - tau_K) / sqrt(sigma_i^2 + eps^2)) in O(N r D)."""
    t0 = perf_counter()
    n_cand = len(u)
    if n_cand == 0 or len(sub_basis) == 0:
        return {
            "brightness": np.zeros(n_cand, dtype=np.float64),
            "z_sub": np.zeros((n_cand, 0), dtype=np.float64),
            "w0_sub": np.zeros(0, dtype=np.float64),
            "mu": np.zeros(n_cand, dtype=np.float64),
            "sigma": np.zeros(n_cand, dtype=np.float64),
            "tau_k": 0.0,
            "elapsed_ms": (perf_counter() - t0) * 1000.0,
        }

    uc = u - u.mean(axis=0, keepdims=True)
    z_sub = uc @ sub_basis.T  # (N, r)
    w0_sub = sub_basis @ w0_full
    w0_norm = float(np.linalg.norm(w0_sub))
    w0_unit = w0_sub / w0_norm if w0_norm > 1e-12 else np.eye(1, len(sub_basis)).ravel()

    mu = z_sub @ w0_unit
    z_norms = np.linalg.norm(z_sub, axis=1)
    sigma = sigma_w * z_norms
    med_sig = max(1e-6, float(np.median(sigma)))
    eps0 = 0.35 * med_sig

    k_eff = min(k_top, n_cand)
    rank_idx = max(0, n_cand - k_eff)
    tau_k = float(np.partition(mu, rank_idx)[rank_idx])

    denom = np.sqrt(sigma ** 2 + eps0 ** 2)
    brightness = ndtr((mu - tau_k) / denom)
    return {
        "brightness": brightness,
        "z_sub": z_sub,
        "w0_sub": w0_unit,
        "mu": mu,
        "sigma": sigma,
        "tau_k": tau_k,
        "elapsed_ms": (perf_counter() - t0) * 1000.0,
    }


def _row_normalize_sparse_no_diag(mat) -> sparse.csr_matrix:
    """Return sparse CSR row-stochastic neighbor matrix with exact zero diagonal."""
    if not sparse.issparse(mat):
        csr = sparse.csr_matrix(mat, dtype=np.float64)
    else:
        csr = mat.tocsr().astype(np.float64, copy=True)
    csr.setdiag(0.0)
    csr.eliminate_zeros()
    row_sums = np.asarray(csr.sum(axis=1)).ravel()
    inv_sums = np.where(row_sums > 1e-12, 1.0 / np.maximum(1e-12, row_sums), 0.0)
    return sparse.diags(inv_sums) @ csr


def sparse_addr_propagation(
    base_score: np.ndarray,
    relations_row: dict,
    s_a: np.ndarray,
) -> dict:
    """Damped, tanh-saturated sparse addressing propagation over turn/time/session edges in O(nnz)."""
    t0 = perf_counter()
    n_cand = len(base_score)
    if n_cand == 0:
        return {"prop": np.zeros(0), "maxAbs": 0.0, "elapsed_ms": 0.0}

    z_seed = np.clip(_zscore(base_score), -3.0, 3.0)
    seed = np.tanh(z_seed)

    # Combine available sparse addressing edges with deterministic fixed structural weights
    weights = (("turn", 0.60), ("time", 0.25), ("session", 0.15))
    accum = np.zeros(n_cand, dtype=np.float64)
    w_used = 0.0
    for key, wt in weights:
        rel_m = relations_row.get(key)
        if rel_m is None:
            continue
        p_norm = _row_normalize_sparse_no_diag(rel_m)
        accum += wt * np.asarray(p_norm @ seed).ravel()
        w_used += wt

    if w_used > 1e-12:
        accum /= w_used
    sat_prop = np.tanh(accum)  # Strictly bounded in [-1, 1], prevents hub runaway

    # Quality gate prevents ungrounded low-A noise from getting amplified solely by busy neighbors
    gate = 0.5 * (1.0 + np.tanh(_zscore(s_a) + 0.5))
    damped_prop = gate * sat_prop
    return {
        "prop": damped_prop,
        "maxAbs": float(np.max(np.abs(sat_prop))) if len(sat_prop) else 0.0,
        "elapsed_ms": (perf_counter() - t0) * 1000.0,
    }


def _fast_shortlist_jaccard(bin_terms, pool: np.ndarray) -> np.ndarray:
    """Compute Jaccard matrix strictly on small shortlist pool (e.g. |pool| <= 160), avoiding N x N work."""
    sub = bin_terms[pool]
    lens = np.asarray(sub.sum(axis=1), dtype=np.float64).ravel()
    inter = (sub @ sub.T).toarray().astype(np.float64)
    denom = np.maximum(1.0, lens[:, None] + lens[None, :] - inter)
    jac = inter / denom
    np.fill_diagonal(jac, 0.0)
    return jac


class _SparseJaccardView:
    """Lazy shortlist Jaccard view supporting `jac[np.ix_(pool, pool)]` without N x N allocation."""

    def __init__(self, bin_terms) -> None:
        self.bin_terms = bin_terms

    def __getitem__(self, key):
        pool = np.asarray(key[0]).ravel()
        return _fast_shortlist_jaccard(self.bin_terms, pool)


def score_bidirectional_bundle(
    raw_mat: np.ndarray,
    relations_row: dict,
    m16: np.ndarray,
    q16: np.ndarray,
    qk16: np.ndarray,
    sizes: np.ndarray | None = None,
    cov: np.ndarray | None = None,
    q_w: np.ndarray | None = None,
    bin_terms=None,
) -> dict:
    """Run unified bidirectional ray computation graph on any active space R^{N x D} in O(ND)."""
    t_total0 = perf_counter()
    base = build_space_common_base(raw_mat)
    u = base["u"]
    act = base["act"]
    w_tidf = base["w_tidf"]
    a_vec = base["a_vec"]
    s_a = base["s_a"]
    s_p90 = base["s_p90"]

    fwd = compute_forward_ab_bank(u, act, w_tidf, a_vec, s_a, relations_row["turn"], m16, q16, qk16)
    rev = compute_reverse_residuals(u, act, s_a, m16, q16, qk16)
    fwd_basis = np.vstack((a_vec[None, :], fwd["b_bank"]))
    rev_spec = reverse_spectral_directions(u, rev.r_foc, rev.g_top, act, w_tidf, forward_basis=fwd_basis)

    sub_basis = build_bidir_subspace_basis(a_vec, fwd["b_bank"], rev_spec["b_rev"], max_dim=10)
    omega = analytic_omega_brightness(u, a_vec, sub_basis, k_top=20, sigma_w=0.65)

    # Joint bidirectional ray score before addressing propagation (Arm 7)
    s_bidir_joint = (
        _zscore(s_a)
        + 0.40 * _zscore(rev.pure_reverse_score)
        + 0.30 * _zscore(rev_spec["s_rev_svd_pool"])
        + 0.35 * _zscore(omega["brightness"])
        + 0.25 * _zscore(fwd["s_b"][:, 2])
    )

    # Bidirectional + damped/saturated sparse addressing propagation (Arm 8)
    addr = sparse_addr_propagation(s_bidir_joint, relations_row, s_a)
    s_bidir_addr_prop = s_bidir_joint + 0.28 * addr["prop"]

    scores = {
        "2_simple_addr_pool": s_p90,
        "3_common_A": s_a,
        "4_forward_AB": fwd["aggs"]["multi_mean"],
        "4b_forward_AB_rr": fwd["aggs"]["multi_round_robin"],
        "5_pure_reverse_loo": rev.pure_reverse_score,
        "6_reverse_svd_pool": rev_spec["s_rev_svd_pool"],
        "7_bidir_joint": s_bidir_joint,
        "8_bidir_addr_prop": s_bidir_addr_prop,
        "ctrl_rev_self_leak": rev.ctrl_rev_self_leak,
        "ctrl_rev_raw_norm": rev.ctrl_rev_raw_norm,
        "ctrl_rev_raw_density": rev.ctrl_rev_raw_density,
    }

    multi_rb_order_100 = None
    multi_rb_pick_4k = None
    multi_rb_pick_16k = None
    t_rb = 0.0
    if sizes is not None and cov is not None and q_w is not None and bin_terms is not None:
        t_rb0 = perf_counter()
        n_cand = len(u)
        bidir_mat = np.column_stack(
            (
                s_a,
                s_bidir_addr_prop,
                rev.pure_reverse_score,
                rev_spec["s_rev_svd_pool"],
                fwd["s_b"][:, 2],
                omega["brightness"],
            )
        )
        jac_view = _SparseJaccardView(bin_terms)
        multi_rb_order_100 = select_multi_direction_dynamic(
            bidir_mat, cov, q_w, jac_view, sizes=sizes, budget=None, limit=100
        )
        multi_rb_pick_4k = select_multi_direction_dynamic(
            bidir_mat, cov, q_w, jac_view, sizes=sizes, budget=4096, limit=100
        )
        multi_rb_pick_16k = select_multi_direction_dynamic(
            bidir_mat, cov, q_w, jac_view, sizes=sizes, budget=16000, limit=100
        )
        t_rb = (perf_counter() - t_rb0) * 1000.0

    timings_ms = {
        "reverse_loo_ms": rev.elapsed_ms,
        "reverse_svd_ms": rev_spec["elapsed_ms"],
        "omega_brightness_ms": omega["elapsed_ms"],
        "addr_prop_ms": addr["elapsed_ms"],
        "multi_rb_ms": t_rb,
        "total_bidir_ms": (perf_counter() - t_total0) * 1000.0,
    }

    return {
        "base": base,
        "fwd": fwd,
        "rev": rev,
        "rev_spec": rev_spec,
        "sub_basis": sub_basis,
        "omega": omega,
        "addr": addr,
        "scores": scores,
        "multi_rb_order_100": multi_rb_order_100,
        "multi_rb_pick_4k": multi_rb_pick_4k,
        "multi_rb_pick_16k": multi_rb_pick_16k,
        "timings_ms": timings_ms,
        "bytes_used": int(rev.bytes_used + sub_basis.nbytes + omega["z_sub"].nbytes),
    }
