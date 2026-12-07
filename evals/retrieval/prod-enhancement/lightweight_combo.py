"""PR #223 Round 2: Lightweight P + {Offset, Bidir, LowRank, RankNorm} + Length-Aware Budget (Zero K/QR/OED)."""
from __future__ import annotations

from itertools import combinations
from time import perf_counter
import tracemalloc

import numpy as np

from bidirectional_ray import (
    analytic_omega_brightness,
    build_space_common_base,
    compute_forward_ab_bank,
    compute_reverse_residuals,
)
from brightness_graph_replay import properties
from enhancement_operators import _safe_z, select_set_budgeted_policy
from joint_reachability import compute_rank_operators
from prod_anchors import replay_production_ksensitive
from qkv_factor_replay import character_selection
from scorecards import PROFILES
from set_volume_dpp import map_relevance

OPS = ("Offset", "Bidir", "LowRank", "RankNorm")
ALL_SUBSETS: tuple[tuple[str, ...], ...] = tuple(
    sub for k in range(len(OPS) + 1) for sub in combinations(OPS, k)
)


def subset_label(subset: tuple[str, ...]) -> str:
    """Human-readable deterministic name for any subset of {Offset, Bidir, LowRank, RankNorm}."""
    if not subset:
        return "P"
    return "P+" + "+".join(subset)


def extract_lightweight_signals(
    item: dict,
    content,
    store_props,
    anchor_info: dict,
    *,
    track_stats: bool = False,
) -> dict:
    """Extract {Offset, Bidir, LowRank, RankNorm} deltas strictly without K-expansion, QR backprojection, or Fisher H_S."""
    if track_stats:
        tracemalloc.start()
    t0 = perf_counter()

    row, inv = item["row"], item["inv"]
    values67 = item["values"]
    features = anchor_info["decomp"]["features"]
    curves = anchor_info["decomp"]["curves"]
    s_eff = anchor_info["s_eff"]
    n = len(inv)
    op_ms: dict[str, float] = {}

    # 1. Offset: positive z-mean across 9 QKV offset channels (cols 58:67)
    t1 = perf_counter()
    off_mat = values67[:, 58:67] if values67.shape[1] >= 67 else np.zeros((n, 0), dtype=np.float64)
    if off_mat.shape[1] > 0:
        off_z = (off_mat - off_mat.mean(axis=0, keepdims=True)) / np.maximum(1e-6, off_mat.std(axis=0, keepdims=True))
        d_offset = _safe_z(np.mean(np.maximum(0.0, off_z), axis=1))
    else:
        d_offset = np.zeros(n, dtype=np.float64)
    op_ms["Offset"] = (perf_counter() - t1) * 1000.0

    # 2. Bidir (no K-expansion): shared 4x4 + turn relation + light-cone reverse brightness on values67
    t1 = perf_counter()
    base = build_space_common_base(values67)
    u, act, w_tidf, a_vec = base["u"], base["act"], base["w_tidf"], base["a_vec"]
    m16, q16, qk16_vec = properties(row, content, inv, store_props)
    turn_adj = content.relations["turn"][inv][:, inv]
    fwd = compute_forward_ab_bank(u, act, w_tidf, a_vec, base["s_a"], turn_adj, m16, q16, qk16_vec)
    fwd_sig = _safe_z(fwd["aggs"]["multi_mean"] - base["s_a"])

    rev = compute_reverse_residuals(u, act, s_eff, m16, q16, qk16_vec)
    uc = values67 - values67.mean(axis=0, keepdims=True)
    _, s67, vt67 = np.linalg.svd(uc, full_matrices=False)
    r_keep = int(np.sum(s67 > (float(s67[0]) * 1e-9 if len(s67) else 0.0)))
    sub_basis_rows = vt67[: min(8, r_keep)]
    if len(sub_basis_rows) > 0:
        w0_full = uc.T @ _safe_z(s_eff)
        bright_out = analytic_omega_brightness(values67, w0_full, sub_basis_rows, k_top=20, sigma_w=0.6)
        rev_sig = _safe_z(0.5 * _safe_z(rev.pure_reverse_score) + 0.5 * _safe_z(bright_out["brightness"]))
    else:
        rev_sig = _safe_z(rev.pure_reverse_score)
    d_bidir = _safe_z(0.5 * fwd_sig + 0.5 * rev_sig)
    op_ms["Bidir"] = (perf_counter() - t1) * 1000.0

    # 3. LowRank: soft profile mix over first 9 scorecard profiles on 5D features minus slot-0
    t1 = perf_counter()
    prof_sub = np.asarray(PROFILES[: min(9, len(PROFILES))], dtype=np.float64)
    f_sub = features[:, 1:5] if features.shape[1] >= 5 else np.zeros((n, 4), dtype=np.float64)
    mix_scores = features[:, 0:1] + (f_sub @ prof_sub.T)
    d_lowrank = _safe_z(np.mean(mix_scores, axis=1) - features @ curves[0])
    op_ms["LowRank"] = (perf_counter() - t1) * 1000.0

    # 4. RankNorm: family reciprocal-rank & max-rank normalization over static58
    t1 = perf_counter()
    aux, _ = compute_rank_operators(values67[:, :39], values67[:, 39:58])
    d_ranknorm = _safe_z(aux[:, 0] + 0.5 * aux[:, 1])
    op_ms["RankNorm"] = (perf_counter() - t1) * 1000.0

    total_ms = (perf_counter() - t0) * 1000.0
    peak_bytes = 0
    if track_stats:
        _, peak_bytes = tracemalloc.get_traced_memory()
        tracemalloc.stop()

    return {
        "signals": {
            "Offset": d_offset,
            "Bidir": d_bidir,
            "LowRank": d_lowrank,
            "RankNorm": d_ranknorm,
        },
        "opMs": op_ms,
        "extractMs": total_ms,
        "peakBytes": int(peak_bytes),
    }


def combine_signals(
    signals: dict[str, np.ndarray],
    subset: tuple[str, ...],
    s_anchor: np.ndarray,
    *,
    alpha: float = 0.15,
    mode: str = "mean_z",
) -> np.ndarray:
    """Combine selected subset deltas with exact zero recovery at subset=() or alpha=0."""
    n = len(s_anchor)
    if not subset or abs(alpha) <= 1e-15 or n == 0:
        return np.zeros(n, dtype=np.float64)

    cols = [np.asarray(signals[name], dtype=np.float64) for name in subset]
    if mode == "mean_z":
        agg = np.mean(cols, axis=0)
    elif mode == "orth_z":
        basis: list[np.ndarray] = []
        orth_cols: list[np.ndarray] = []
        for col in cols:
            v = col - float(np.mean(col))
            for q in basis:
                v = v - float(np.dot(v, q)) * q
            nrm = float(np.linalg.norm(v))
            if nrm > 1e-10:
                q = v / nrm
                basis.append(q)
                orth_cols.append(_safe_z(v))
        agg = np.mean(orth_cols, axis=0) if orth_cols else np.zeros(n, dtype=np.float64)
    else:
        raise ValueError(f"Unknown combination mode: {mode}")

    if np.ptp(agg) <= 1e-12:
        return np.zeros(n, dtype=np.float64)
    sd_a = max(1e-6, float(np.std(s_anchor)))
    return float(alpha) * sd_a * _safe_z(agg)


def score_and_order_subset(
    signals: dict[str, np.ndarray],
    subset: tuple[str, ...],
    anchor_info: dict,
    order_ref: np.ndarray,
    tie_order: np.ndarray,
    *,
    alpha: float = 0.15,
    mode: str = "mean_z",
) -> tuple[np.ndarray, np.ndarray]:
    """Return (s_new_eff, order_new) matching production verbatim when subset is empty or alpha==0."""
    s_eff = anchor_info["s_eff"]
    features = anchor_info["decomp"]["features"]
    curves = anchor_info["decomp"]["curves"]
    delta = combine_signals(signals, subset, s_eff, alpha=alpha, mode=mode)
    if np.allclose(delta, 0.0, rtol=0.0, atol=1e-14):
        return s_eff.copy(), order_ref.copy()
    order_new = replay_production_ksensitive(features, curves, order_ref, delta=delta, tie_order=tie_order)
    # Realized k-sensitive scalar score aligned strictly with order_new for downstream budget selection
    s_new = np.empty(len(s_eff), dtype=np.float64)
    n = len(s_eff)
    raw = np.empty(n, dtype=np.float64)
    for pos, cand in enumerate(order_new):
        slot = min(pos, 25)
        raw[cand] = float(features[cand] @ curves[slot] + delta[cand])
    ord_vals = raw[order_new].copy()
    span = max(1e-6, float(np.ptp(ord_vals)))
    eps = 1e-7 * span
    for pos in range(n - 2, -1, -1):
        if ord_vals[pos] <= ord_vals[pos + 1]:
            ord_vals[pos] = ord_vals[pos + 1] + eps
    s_new[order_new] = ord_vals
    return s_new, order_new


def select_length_aware_budget(
    scores: np.ndarray,
    order: np.ndarray,
    sizes: np.ndarray,
    budget: int,
    *,
    mode: str = "len_power",
    beta: float = 0.5,
    head_protect: int = 0,
    lam: float = 0.5,
    backfill: bool = False,
) -> np.ndarray:
    """Fast length-aware character budget allocation without any Fisher matrix or OED."""
    n = len(order)
    if n == 0 or budget <= 0:
        return np.zeros(0, dtype=np.int64)
    if mode == "static_pack":
        return character_selection(order, sizes, budget)

    r_pos = map_relevance(scores, "exp_temp", temp=1.0)
    if mode in ("scalar_rb_stop", "scalar_rb_backfill"):
        return select_set_budgeted_policy(
            r_pos,
            sizes,
            budget,
            mode="rubber_band",
            lam=lam,
            backfill=(mode == "scalar_rb_backfill" or backfill),
        )

    sz = np.maximum(1.0, np.asarray(sizes, dtype=np.float64))
    pos_rank = np.argsort(order)

    if mode == "len_power":
        density = r_pos / (sz ** float(beta))
        ranked = np.lexsort((pos_rank, -density))
        chosen: list[int] = []
        used_chars = 0
        for idx in ranked:
            c = int(sizes[idx])
            if used_chars + c <= budget:
                chosen.append(int(idx))
                used_chars += c
        return np.asarray(chosen, dtype=np.int64)

    if mode == "head_then_density":
        used = np.zeros(n, dtype=bool)
        chosen = []
        used_chars = 0
        for idx in order[: min(head_protect, n)]:
            c = int(sizes[idx])
            if used_chars + c <= budget:
                chosen.append(int(idx))
                used[idx] = True
                used_chars += c
        rem = np.flatnonzero(~used)
        if len(rem):
            density_rem = r_pos[rem] / (sz[rem] ** float(beta))
            rem_ord = rem[np.lexsort((pos_rank[rem], -density_rem))]
            for idx in rem_ord:
                c = int(sizes[idx])
                if used_chars + c <= budget:
                    chosen.append(int(idx))
                    used_chars += c
        return np.asarray(chosen, dtype=np.int64)

    raise ValueError(f"Unknown length-aware budget mode: {mode}")
