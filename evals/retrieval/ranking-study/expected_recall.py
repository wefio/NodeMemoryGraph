"""PR #222 Round 7: Expected Recall (Noisy-OR probabilistic coverage) retrieval & need builders."""
from __future__ import annotations

from time import perf_counter
import tracemalloc

import numpy as np
from scipy.special import expit, softmax

from query_region_replay import read_region
from residual_budget_selection import potential_value


def exact_expected_recall(
    a_mat: np.ndarray, p_vec: np.ndarray, indices: list[int] | np.ndarray, alpha: float = 1.0
) -> float:
    """Direct evaluation of F(S) = sum_h p_h [1 - prod_{i in S} (1 - alpha * a_{ih})]."""
    idx = np.asarray(indices, dtype=np.int64)
    if len(idx) == 0 or a_mat.shape[1] == 0:
        return 0.0
    a_eff = np.clip(alpha * a_mat[idx], 0.0, 1.0)
    surv = np.prod(1.0 - a_eff, axis=0)
    return float(np.sum(p_vec * (1.0 - surv)))


def select_expected_recall(
    a_mat: np.ndarray,
    p_vec: np.ndarray,
    k_limit: int,
    *,
    alpha: float = 1.0,
    fallback_order: np.ndarray | None = None,
    track_memory: bool = False,
) -> dict:
    """Greedy maximization of Expected Recall in O(KNM) via running unmet demand u_S = p * prod (1 - alpha a_j)."""
    if track_memory:
        tracemalloc.start()
    t0 = perf_counter()
    n, m = a_mat.shape
    k_eff = min(k_limit, n)
    if m == 0 or k_eff == 0 or alpha <= 0.0:
        order = (
            np.asarray(fallback_order, dtype=np.int64)
            if fallback_order is not None
            else np.arange(n, dtype=np.int64)
        )
        return {"selected": order[:k_eff], "gains": np.zeros(k_eff), "order": order, "ms": 0.0, "peakBytes": 0}

    a_eff = np.clip(alpha * np.asarray(a_mat, dtype=np.float64), 0.0, 1.0)
    unmet = np.maximum(0.0, np.asarray(p_vec, dtype=np.float64)).copy()
    used = np.zeros(n, dtype=bool)
    selected = np.empty(k_eff, dtype=np.int64)
    gains = np.empty(k_eff, dtype=np.float64)

    for step in range(k_eff):
        marginal = a_eff @ unmet
        marginal[used] = -np.inf
        pick = int(np.argmax(marginal))
        selected[step] = pick
        gains[step] = float(marginal[pick])
        used[pick] = True
        unmet *= 1.0 - a_eff[pick]

    rem = np.flatnonzero(~used)
    if len(rem):
        if fallback_order is not None:
            rem_set = set(rem.tolist())
            tail = np.array([int(i) for i in fallback_order if int(i) in rem_set], dtype=np.int64)
        else:
            base_val = a_eff @ np.maximum(0.0, np.asarray(p_vec, dtype=np.float64))
            tail = rem[np.argsort(-base_val[rem], kind="stable")]
        full_order = np.concatenate((selected, tail))
    else:
        full_order = selected

    ms = (perf_counter() - t0) * 1000.0
    peak = 0
    if track_memory:
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
    return {"selected": selected, "gains": gains, "order": full_order, "ms": ms, "peakBytes": int(peak)}


def select_expected_recall_budgeted(
    a_mat: np.ndarray,
    p_vec: np.ndarray,
    r_fallback: np.ndarray,
    sizes: np.ndarray,
    budget: int,
    *,
    alpha: float = 1.0,
    mode: str = "rubber_band",
    lam: float = 0.5,
    backfill: bool = False,
    limit: int = 100,
) -> dict:
    """Budgeted Expected Recall supporting hard_greedy, per_char, and rubber_band stop vs backfill."""
    t0 = perf_counter()
    n, m = a_mat.shape
    a_eff = np.clip(alpha * np.asarray(a_mat, dtype=np.float64), 0.0, 1.0)
    unmet = np.maximum(0.0, np.asarray(p_vec, dtype=np.float64)).copy()
    used = np.zeros(n, dtype=bool)
    chosen: list[int] = []
    consumed = 0.0
    stopped_early = False

    first_gains = (a_eff @ unmet) if (m > 0 and alpha > 0.0) else r_fallback.copy()
    gain_scale = max(1e-9, float(np.max(first_gains))) if n else 1.0

    for _ in range(min(limit, n)):
        fit = (~used) & (consumed + sizes <= budget)
        if not np.any(fit):
            break
        raw_df = (a_eff @ unmet) if (m > 0 and alpha > 0.0) else r_fallback.copy()
        df_norm = raw_df / gain_scale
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
            order_rem = rem_fit[np.argsort(-(r_fallback[rem_fit] / np.maximum(1.0, sizes[rem_fit])), kind="stable")]
            for idx in order_rem:
                if consumed + sizes[idx] <= budget:
                    chosen.append(int(idx))
                    used[idx] = True
                    consumed += float(sizes[idx])
            break

        used[pick] = True
        chosen.append(pick)
        consumed += float(sizes[pick])
        if m > 0 and alpha > 0.0:
            unmet *= 1.0 - a_eff[pick]

    return {
        "chosen": np.array(chosen, dtype=np.int64),
        "usedChars": float(consumed),
        "stoppedEarly": stopped_early,
        "ms": (perf_counter() - t0) * 1000.0,
    }


def _region_evidence_needs(regions, qr_view, n):
    # 3. Query-region coordinate needs (from expanded projection)
    _, attained, _ = read_region(regions, qr_view)
    qr_a_cols, qr_p_vals = [], []
    time_a_cols, time_p_vals = [], []
    for rname in ("terms", "time"):
        att = attained.get(rname)
        reg = regions.get(rname)
        if att is None or reg is None or len(reg.query) == 0:
            continue
        hit, w_norm = att
        pos_q = reg.query > 1e-12
        if not np.any(pos_q):
            continue
        frac = np.clip(hit[:, pos_q] / reg.query[None, pos_q], 0.0, 1.0)
        wt = np.maximum(0.0, reg.query[pos_q] * reg.weights[pos_q])
        qr_a_cols.append(frac)
        qr_p_vals.append(wt)
        if rname == "time":
            time_a_cols.append(frac)
            time_p_vals.append(wt)

    if qr_a_cols:
        a_qr = np.hstack(qr_a_cols)
        p_qr = np.concatenate(qr_p_vals)
        p_qr = p_qr / max(1e-12, float(p_qr.sum()))
    else:
        a_qr = np.zeros((n, 0), dtype=np.float64)
        p_qr = np.zeros(0, dtype=np.float64)

    if time_a_cols:
        a_time = np.hstack(time_a_cols)
        p_time = np.concatenate(time_p_vals)
        p_time = p_time / max(1e-12, float(p_time.sum()))
    else:
        a_time = np.zeros((n, 0), dtype=np.float64)
        p_time = np.zeros(0, dtype=np.float64)
    return a_qr, p_qr, a_time, p_time


def _ray_evidence_needs(state, utility, n, beta):
    # 2. Bidirectional illumination-ray needs (probabilities via sigmoid over z-scored ray scores)
    scores_mat = np.asarray(state.scores, dtype=np.float64)
    hits_mat = np.asarray(state.hits, dtype=np.float64)
    if scores_mat.shape[1] > 0:
        quals = []
        probs = []
        for h in range(scores_mat.shape[1]):
            sc = scores_mat[:, h]
            sd = max(1e-6, float(np.std(sc)))
            sc_z = np.clip((sc - float(np.mean(sc))) / sd, -6.0, 6.0)
            probs.append(expit(sc_z))
            top_m = hits_mat[:, h] > 0
            quals.append(float(utility[top_m].mean()) if np.any(top_m) else 0.0)
        q_arr = np.asarray(quals, dtype=np.float64)
        q_sd = max(1e-6, float(q_arr.std()))
        p_rays = softmax(beta * (q_arr - float(q_arr.mean())) / q_sd)
        a_rays = np.column_stack(probs)
    else:
        p_rays = np.zeros(0, dtype=np.float64)
        a_rays = np.zeros((n, 0), dtype=np.float64)
    return a_rays, p_rays


def build_evidence_needs(
    cov: np.ndarray,
    qw: np.ndarray,
    state,
    utility: np.ndarray,
    regions: dict,
    qr_view: np.ndarray,
    r_anchor: np.ndarray,
    kind: str = "hybrid",
    beta: float = 2.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Build (a_mat N x M, p_vec M) evidence-need coverage matrices strictly without labels."""
    n = len(r_anchor)
    gate = np.clip(np.asarray(r_anchor, dtype=np.float64), 0.0, 1.0)[:, None]

    # 1. Lexical query-term needs
    if cov.shape[1] > 0 and len(qw) > 0:
        p_terms = np.maximum(0.0, np.asarray(qw, dtype=np.float64))
        p_terms = p_terms / max(1e-12, float(p_terms.sum()))
        a_terms = np.clip(cov, 0.0, 1.0)
    else:
        p_terms = np.zeros(0, dtype=np.float64)
        a_terms = np.zeros((n, 0), dtype=np.float64)

    a_rays, p_rays = _ray_evidence_needs(state, utility, n, beta)

    a_qr, p_qr, a_time, p_time = _region_evidence_needs(regions, qr_view, n)

    if kind == "terms":
        return (a_terms * gate, p_terms) if len(p_terms) else (gate, np.ones(1))
    if kind == "rays":
        return (a_rays * gate, p_rays) if len(p_rays) else (gate, np.ones(1))
    if kind == "query_region":
        return (a_qr * gate, p_qr) if len(p_qr) else (gate, np.ones(1))
    if kind in ("hybrid", "hybrid_pure"):
        blocks_a, blocks_p = [], []
        for mat_b, p_b, share in ((a_terms, p_terms, 0.40), (a_rays, p_rays, 0.45), (a_time, p_time, 0.15)):
            if len(p_b) > 0:
                blocks_a.append(mat_b)
                blocks_p.append(share * p_b)
        if not blocks_p:
            return gate, np.ones(1)
        a_comb = np.hstack(blocks_a)
        p_comb = np.concatenate(blocks_p)
        p_comb = p_comb / max(1e-12, float(p_comb.sum()))
        if kind == "hybrid":
            a_comb = a_comb * gate
        return np.clip(a_comb, 0.0, 1.0), p_comb
    raise ValueError(f"Unknown evidence-need builder kind: {kind}")
