"""Common + residual retrieval direction decomposition, second-pass P_A pooling, and multi-direction selection."""
from __future__ import annotations

from dataclasses import dataclass
from time import perf_counter

import numpy as np

from algebraic_basis import STATIC_CURVE_GROUP
from qkv_factor_replay import character_selection
from residual_budget_selection import potential_value

DIM_81 = 81
RESIDUAL_NAMES = (
    "B1_resp_contrast",
    "B2_rare_surprise",
    "B3_prop_cov_gap",
    "B4_addr_nbr_comp",
    "B5_specialist_disagree",
)


@dataclass
class UnifiedSpace:
    """Unified 81-D evaluation tensor alongside strictly separate 16-D shared property matrices."""

    u81: np.ndarray
    z81: np.ndarray
    active: np.ndarray
    ptp: np.ndarray
    lo: np.ndarray
    m16: np.ndarray
    q16: np.ndarray
    qk16: np.ndarray
    m_mask: np.ndarray


def _safe_unit(v: np.ndarray, active: np.ndarray | None = None) -> np.ndarray:
    out = np.asarray(v, dtype=np.float64).copy()
    if active is not None:
        out = out * active
    nrm = float(np.linalg.norm(out))
    return out / nrm if nrm > 1e-12 else np.zeros_like(out)


def _softmax(x: np.ndarray) -> np.ndarray:
    if len(x) == 0:
        return x
    mx = float(np.max(x))
    ex = np.exp(np.clip(x - mx, -30.0, 30.0))
    s = float(ex.sum())
    return ex / s if s > 1e-12 else np.full_like(x, 1.0 / len(x))


def build_unified_81(values58: np.ndarray, rel: dict) -> UnifiedSpace:
    """Build fixed 81-D active unit-scaled evaluation coordinates cleanly separate from Q/M."""
    raw81 = np.column_stack((values58, rel["r_core"]))
    n_cand = len(raw81)
    lo = raw81.min(axis=0)
    hi = raw81.max(axis=0)
    ptp = hi - lo
    active = ptp > 1e-12

    u81 = np.zeros_like(raw81, dtype=np.float64)
    z81 = np.zeros_like(raw81, dtype=np.float64)
    if np.any(active):
        u_act = np.clip((raw81[:, active] - lo[active]) / ptp[active], 0.0, 2.0)
        u81[:, active] = u_act
        mu = u_act.mean(axis=0)
        sd = np.maximum(1e-6, u_act.std(axis=0))
        z81[:, active] = (u_act - mu) / sd

    m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(n_cand, 16)
    q16 = (rel["q_std_4x4"] * rel["q_mask"]).reshape(16)
    qk16 = rel["q_mask"].reshape(16)
    m_mask = rel["m_mask"].reshape(n_cand, 16)
    return UnifiedSpace(
        u81=u81,
        z81=z81,
        active=active,
        ptp=ptp,
        lo=lo,
        m16=m16,
        q16=q16,
        qk16=qk16,
        m_mask=m_mask,
    )


def build_label_free_common_directions(
    us: UnifiedSpace,
    curves: np.ndarray,
) -> dict[str, np.ndarray]:
    """Extract label-free candidate common directions A in R^81."""
    u = us.u81
    act = us.active
    n_cand = len(u)

    # 1. Continuous Tensor IDF direction
    df_cont = u.sum(axis=0)
    w_tidf = np.log((n_cand + 1.0) / (df_cont + 1.0)) * act
    a_tidf = _safe_unit(w_tidf, act)

    # 2. Tail-excess prominence gradient direction (emphasizes channels with sharp top-10% bursts)
    p90 = np.percentile(u, 90, axis=0)
    tail_mass = np.maximum(0.0, u - p90[None, :]).mean(axis=0)
    a_p90_grad = _safe_unit(tail_mass * w_tidf, act)

    # 3. Uniform active consensus direction
    a_uniform = _safe_unit(act.astype(np.float64), act)

    # 4. Exact projection of label-free static_default_16 weights onto active unit axes
    w_stat = np.zeros(DIM_81, dtype=np.float64)
    w_stat[:16] = curves[25, STATIC_CURVE_GROUP[:16]] * us.ptp[:16]
    a_static_proj = _safe_unit(w_stat, act)

    return {
        "A_tidf": a_tidf,
        "A_p90_grad": a_p90_grad,
        "A_uniform": a_uniform,
        "A_static_proj": a_static_proj,
    }


def generate_pooled_directions(
    us: UnifiedSpace,
    turn_rel,
    a_common: np.ndarray,
) -> dict:
    """Generate first-pass direct/residual directions and second-pass P_A residual bank."""
    t0 = perf_counter()
    u = us.u81
    act = us.active
    n_cand = max(1, len(u))

    # First-pass global addressing pools P_R, P_M (strictly independent of A)
    p_r_mean = u.mean(axis=0)
    p_r_p90 = np.percentile(u, 90, axis=0)
    p_r_max = u.max(axis=0)
    w_tidf = np.log((n_cand + 1.0) / (u.sum(axis=0) + 1.0)) * act
    p_m_mean = us.m16.mean(axis=0)

    # Cross-covariance linear map between 16-D property space M and 81-D evaluation space R
    uc = u - p_r_mean[None, :]
    mc = us.m16 - p_m_mean[None, :]
    sigma_rm = (uc.T @ mc) / n_cand  # (81, 16)

    # Direct full-direction generation from first-pass pooling + property projection (Arm 7)
    delta_q_global = (us.q16 - p_m_mean) * us.qk16
    raw_prop_global = sigma_rm @ delta_q_global
    w_direct_full = _safe_unit(
        w_tidf * (p_r_p90 - p_r_mean + 0.25 * p_r_max) + 0.15 * raw_prop_global,
        act,
    )

    # First-pass-only residuals (Arm 8: P -> F_j(Q, P) -> B_j, WITHOUT A-response pooling)
    b_first_1 = _safe_unit((p_r_p90 - p_r_mean) * w_tidf - 0.5 * a_common, act)
    b_first_2 = _safe_unit(raw_prop_global, act)
    r_mask = np.zeros(DIM_81, dtype=np.float64)
    r_mask[58:] = 1.0
    b_first_3 = _safe_unit(w_tidf * r_mask - 0.5 * a_common, act)
    b_first_pass = np.vstack((b_first_1, b_first_2, b_first_3))
    t_first = (perf_counter() - t0) * 1000.0

    # Second-pass pooling conditioned on initial response s^(0) = <R, A>
    t1 = perf_counter()
    s0 = u @ a_common
    s0_sd = max(1e-6, float(s0.std()))
    s0_z = (s0 - float(s0.mean())) / s0_sd
    g_top = _softmax(2.0 * s0_z)
    g_low = _softmax(-2.0 * s0_z)
    g_nbr = np.asarray(turn_rel @ g_top, dtype=np.float64).ravel()
    nbr_sum = float(g_nbr.sum())
    g_nbr = g_nbr / nbr_sum if nbr_sum > 1e-12 else g_top

    p_r_a = g_top @ u
    p_r_not_a = g_low @ u
    p_r_nbr = g_nbr @ u
    p_m_a = g_top @ us.m16

    # Canonical property gap delta_M mapped via Sigma_{R,M} into 81-D evaluation residual space
    delta_m_pa = (us.q16 - p_m_a) * us.qk16
    b3_raw = sigma_rm @ delta_m_pa

    # Five distinct label-free second-pass residual directions B_1 .. B_5
    # 1. Response-excess contrast: channels sharp in tail P90 or low-A vs over-saturated by top-A
    b1 = _safe_unit((p_r_p90 - p_r_a) * (1.0 + w_tidf), act)
    # 2. Rare high-TIDF burst residual: rare tail cues under-weighted by common A
    b2 = _safe_unit((p_r_a - p_r_not_a) * (w_tidf ** 2) - float(np.dot((p_r_a - p_r_not_a) * (w_tidf ** 2), a_common)) * a_common, act)
    # 3. Canonical property-to-weight coverage gap residual mapped via Sigma_{R,M}
    b3 = _safe_unit(b3_raw, act)
    # 4. Addressing-axis neighbor complement: neighbor shifts around top-A focus + relation/QKV axes
    addr_axes = np.zeros(DIM_81, dtype=np.float64)
    addr_axes[[7, 8, 9, 10, 12, *range(29, 39), *range(45, 58)]] = 1.0
    b4 = _safe_unit((p_r_nbr - p_r_a) * (1.0 + addr_axes * w_tidf), act)
    # 5. Specialist disagreement: shared Q-M relational channels R_core (dims 58..81) orthogonalized vs A
    raw_b5 = (p_r_p90 - p_r_mean) * r_mask * (1.0 + w_tidf)
    b5 = _safe_unit(raw_b5 - float(np.dot(raw_b5, a_common)) * a_common, act)

    b_second_pass = np.vstack((b1, b2, b3, b4, b5))
    t_second = (perf_counter() - t1) * 1000.0

    return {
        "s0": s0,
        "w_direct_full": w_direct_full,
        "b_first_pass": b_first_pass,
        "b_second_pass": b_second_pass,
        "sigma_rm": sigma_rm,
        "delta_m_pa": delta_m_pa,
        "timings_ms": {
            "first_pass_pool_ms": t_first,
            "second_pass_PA_pool_ms": t_second,
        },
        "bytes_used": int(b_second_pass.nbytes + sigma_rm.nbytes + p_r_a.nbytes * 4),
    }


def score_multi_directions(
    u81: np.ndarray,
    a_common: np.ndarray,
    b_bank: np.ndarray,
    gamma: float = 0.5,
) -> tuple[np.ndarray, float]:
    """Batch contract U with (A, A + gamma * B_j) to form candidate-by-direction matrix S."""
    t0 = perf_counter()
    c_mat = np.vstack((a_common[None, :], a_common[None, :] + gamma * b_bank))
    s_mat = u81 @ c_mat.T
    return s_mat, (perf_counter() - t0) * 1000.0


def aggregate_multi_direction_scores(s_mat: np.ndarray) -> dict[str, np.ndarray]:
    """Produce scalar collapses + multi-list rank preservation without label tuning."""
    k_dirs = s_mat.shape[1]
    z_mat = (s_mat - s_mat.mean(axis=0, keepdims=True)) / np.maximum(1e-6, s_mat.std(axis=0, keepdims=True))
    p90 = np.percentile(z_mat, 90, axis=0)
    excess = np.maximum(0.0, z_mat - p90[None, :])

    # Multi-list reciprocal rank fusion preserves distinct top picks across directions before final ordering
    n_cand = len(s_mat)
    rrf = np.zeros(n_cand, dtype=np.float64)
    ranks = np.empty((n_cand, k_dirs), dtype=np.int64)
    for j in range(k_dirs):
        ord_j = np.argsort(-s_mat[:, j], kind="stable")
        r_j = np.empty(n_cand, dtype=np.int64)
        r_j[ord_j] = np.arange(n_cand)
        ranks[:, j] = r_j
        rrf += (1.5 if j == 0 else 1.0) / (30.0 + r_j)

    # Round-robin multi-direction list score: -min weighted rank across directions so specialists surface top-K
    best_rank = np.min(ranks, axis=1)
    round_robin_score = -best_rank.astype(np.float64) + 0.05 * rrf

    return {
        "multi_max": np.max(z_mat, axis=1),
        "multi_mean": np.mean(z_mat, axis=1),
        "multi_consensus_p90": z_mat[:, 0] + 0.5 * excess[:, 1:].mean(axis=1),
        "multi_union_rrf": rrf,
        "multi_round_robin": round_robin_score,
    }


def select_multi_direction_dynamic(
    s_mat: np.ndarray,
    cov: np.ndarray,
    q_weights: np.ndarray,
    jaccard_mat: np.ndarray,
    sizes: np.ndarray | None = None,
    budget: int | None = None,
    alpha_sat: float = 0.85,
    beta_dir: float = 0.25,
    beta_cov: float = 0.35,
    beta_red: float = 0.25,
    lam: float = 0.4,
    limit: int = 100,
) -> np.ndarray:
    """Select evidence sequentially while jointly updating term coverage, direction deficit, and optional budget."""
    n_cand, k_dirs = s_mat.shape
    z_mat = (s_mat - s_mat.mean(axis=0, keepdims=True)) / np.maximum(1e-6, s_mat.std(axis=0, keepdims=True))
    z_pos = np.maximum(0.0, z_mat)
    z0 = z_mat[:, 0]

    # Pre-filter candidate shortlist by union of directions so latency stays bounded
    top_union = set(np.argsort(-z0, kind="stable")[: min(n_cand, 120)].tolist())
    for j in range(1, k_dirs):
        top_union.update(np.argsort(-z_mat[:, j], kind="stable")[: min(n_cand, 40)].tolist())
    pool = np.array(sorted(top_union), dtype=np.int64)
    p_len = len(pool)

    cov_p = cov[pool]
    jac_p = jaccard_mat[np.ix_(pool, pool)]
    zp_mat = z_pos[pool]
    z0_p = z0[pool]

    q_rem = q_weights.copy()
    dir_rem = np.ones(k_dirs, dtype=np.float64) / max(1, k_dirs)
    used = np.zeros(p_len, dtype=bool)
    sum_jac = np.zeros(p_len, dtype=np.float64)
    selected_local: list[int] = []
    consumed = 0.0

    steps = p_len if budget is not None else min(limit, p_len)
    for step in range(steps):
        if budget is not None:
            cand_fit = (~used) & (consumed + sizes[pool] <= budget)
            if not np.any(cand_fit):
                break
        else:
            cand_fit = ~used

        cov_gain = (cov_p @ q_rem) if len(q_rem) else np.zeros(p_len, dtype=np.float64)
        dir_gain = zp_mat @ dir_rem
        red_pen = (sum_jac / step) if step > 0 else np.zeros(p_len, dtype=np.float64)

        val = z0_p + beta_dir * dir_gain + beta_cov * cov_gain - beta_red * red_pen
        if budget is not None:
            u_now = consumed / max(1.0, float(budget))
            u_next = (consumed + sizes[pool]) / max(1.0, float(budget))
            delta_e = potential_value("quadratic", u_next) - potential_value("quadratic", u_now)
            val = val - lam * delta_e

        val[~cand_fit] = -np.inf
        pick = int(np.argmax(val))
        if budget is not None and val[pick] <= -0.5 and step >= 3:
            # Soft elastic floor avoids packing irrelevant junk only when margin drops far negative
            pass
        used[pick] = True
        selected_local.append(pick)
        if budget is not None:
            consumed += float(sizes[pool[pick]])
        if len(q_rem):
            q_rem = q_rem * (1.0 - alpha_sat * cov_p[pick])
        # Decay residual direction weights that the selected candidate strongly saturated
        sat_d = np.clip(zp_mat[pick] / 2.0, 0.0, 0.85)
        dir_rem = dir_rem * (1.0 - sat_d)
        dsum = float(dir_rem.sum())
        if dsum > 1e-12:
            dir_rem /= dsum
        sum_jac += jac_p[:, pick]

    if budget is not None:
        return pool[np.array(selected_local, dtype=np.int64)]
    chosen_global = pool[np.array(selected_local, dtype=np.int64)]
    tail = np.setdiff1d(np.arange(n_cand), chosen_global, assume_unique=True)
    tail_ord = tail[np.argsort(-z0[tail], kind="stable")]
    return np.concatenate((chosen_global, tail_ord))


def ablate_rubber_band(
    base_score: np.ndarray,
    cov: np.ndarray,
    q_weights: np.ndarray,
    sizes: np.ndarray,
    jaccard_mat: np.ndarray,
    budget: int,
    lam: float = 0.45,
) -> dict[str, np.ndarray]:
    """Independent 6-step ablation isolating length cost, convex potential, residual cov, redundancy, and elastic stop."""
    n_cand = len(base_score)
    z0 = (base_score - base_score.mean()) / max(1e-6, float(base_score.std()))
    ord_desc = np.argsort(-z0, kind="stable")

    def _run_greedy(
        use_len: bool,
        pot_kind: str | None,
        use_res: bool,
        use_red: bool,
        elastic_stop: bool,
    ) -> np.ndarray:
        pool_k = min(n_cand, 160)
        pool = ord_desc[:pool_k]
        z_p = z0[pool]
        cov_p = cov[pool]
        jac_p = jaccard_mat[np.ix_(pool, pool)]
        q_rem = q_weights.copy()
        used = np.zeros(pool_k, dtype=bool)
        sum_jac = np.zeros(pool_k, dtype=np.float64)
        selected: list[int] = []
        consumed = 0.0

        for step in range(pool_k):
            fit = (~used) & (consumed + sizes[pool] <= budget)
            if not np.any(fit):
                break
            util = z_p.copy()
            if use_res and len(q_rem):
                util = util + 0.35 * (cov_p @ q_rem)
            if use_red and step > 0:
                util = util - 0.25 * (sum_jac / step)

            pen = np.zeros(pool_k, dtype=np.float64)
            if use_len and pot_kind is not None:
                u_now = consumed / max(1.0, float(budget))
                u_next = (consumed + sizes[pool]) / max(1.0, float(budget))
                pen = lam * (potential_value(pot_kind, u_next) - potential_value(pot_kind, u_now))

            net = util - pen
            net[~fit] = -np.inf
            pick = int(np.argmax(net))
            if elastic_stop and step >= 1 and net[pick] <= 0.0:
                break
            used[pick] = True
            selected.append(pick)
            consumed += float(sizes[pool[pick]])
            if use_res and len(q_rem):
                q_rem = q_rem * (1.0 - 0.85 * cov_p[pick])
            if use_red:
                sum_jac += jac_p[:, pick]
        return pool[np.array(selected, dtype=np.int64)]

    return {
        "rb1_base_greedy": character_selection(ord_desc, sizes, budget),
        "rb2_len_linear": _run_greedy(True, "linear", False, False, False),
        "rb3_convex_quad": _run_greedy(True, "quadratic", False, False, False),
        "rb4_plus_res_cov": _run_greedy(True, "quadratic", True, False, False),
        "rb5_plus_redundancy": _run_greedy(True, "quadratic", True, True, False),
        "rb6_plus_elastic_stop": _run_greedy(True, "quadratic", True, True, True),
    }
