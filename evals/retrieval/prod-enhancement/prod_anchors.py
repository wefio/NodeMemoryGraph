"""Production ranking anchors, projection residuals, and full IR + geometry metrics."""
from __future__ import annotations

from collections import defaultdict
from pathlib import Path
import sys
from time import perf_counter

import numpy as np

_HERE = Path(__file__).resolve().parent
for _dep in (_HERE, _HERE.parent / "ranking-study", _HERE.parent / "scorecard-study"):
    if str(_dep) not in sys.path:
        sys.path.insert(0, str(_dep))

from common import CHAR_BUDGETS, evaluate_order, mean_pairwise_jaccard, rank_descending
from qkv_factor_replay import character_selection
from set_volume_dpp import map_relevance

KS_FULL = (1, 5, 10, 20, 50, 100)


def replay_production_ksensitive(
    features: np.ndarray,
    curves: np.ndarray,
    order_ref: np.ndarray,
    delta: np.ndarray | None = None,
    tie_order: np.ndarray | None = None,
) -> np.ndarray:
    """Replay the 25-slot k-sensitive production head + additive enhancement delta.

    Guarantees zero-enhancement identity: when ``delta`` is None or all zeros,
    returns ``order_ref`` verbatim for the tail and matches the 25-slot head
    with ``order_ref`` tie breaking.
    """
    n = len(features)
    feats = np.asarray(features, dtype=np.float64)
    crv = np.asarray(curves, dtype=np.float64)
    ref = np.asarray(order_ref, dtype=np.int64)
    has_delta = delta is not None and not np.allclose(delta, 0.0, rtol=0.0, atol=1e-14)
    d_vec = np.zeros(n, dtype=np.float64) if not has_delta else np.asarray(delta, dtype=np.float64)

    if not has_delta:
        return ref.copy()

    tie = np.argsort(ref) if tie_order is None else np.asarray(tie_order, dtype=np.int64)
    head = min(25, n)
    used = np.zeros(n, dtype=bool)
    out = np.empty(n, dtype=np.int64)
    for k in range(head):
        sc = feats @ crv[k] + d_vec
        cand = np.flatnonzero(~used)
        sub_tie = tie[cand]
        best_pos = int(np.lexsort((sub_tie, -sc[cand]))[0])
        pick = int(cand[best_pos])
        used[pick] = True
        out[k] = pick
    if n > head:
        rem = np.flatnonzero(~used)
        tail_sc = feats[rem] @ crv[25] + d_vec[rem]
        tail_ord = np.lexsort((tie[rem], -tail_sc))
        out[head:] = rem[tail_ord]
    return out


def production_scalar_anchor(
    features: np.ndarray,
    curves: np.ndarray,
    order_ref: np.ndarray,
    components: np.ndarray | None = None,
    coarse: np.ndarray | None = None,
) -> dict:
    """Build the 3 production anchor representations without rank inversion.

    Returns:
      - ``s_slot0``: exact slot-0 raw linear score ``features @ curves[0]``.
      - ``s_eff``: realized position-dependent score matching ``order_ref`` strictly.
      - ``s_tail``: fixed tail-curve linear score ``features @ curves[25]``.
      - ``decomp``: internal decomposition metadata (features, components, coarse, curves).
    """
    feats = np.asarray(features, dtype=np.float64)
    crv = np.asarray(curves, dtype=np.float64)
    ref = np.asarray(order_ref, dtype=np.int64)
    n = len(feats)
    s_slot0 = feats @ crv[0]
    s_tail = feats @ crv[25]

    raw_realized = np.empty(n, dtype=np.float64)
    for pos, cand in enumerate(ref):
        slot = min(pos, 25)
        raw_realized[cand] = float(feats[cand] @ crv[slot])

    # Enforce strict order compatibility across slot transitions while keeping real gaps.
    s_eff = np.empty(n, dtype=np.float64)
    if n > 0:
        ordered_vals = raw_realized[ref].copy()
        span = max(1e-6, float(np.ptp(ordered_vals)))
        eps = 1e-7 * span
        for pos in range(n - 2, -1, -1):
            if ordered_vals[pos] <= ordered_vals[pos + 1]:
                ordered_vals[pos] = ordered_vals[pos + 1] + eps
        s_eff[ref] = ordered_vals

    decomp = {
        "features": feats,
        "curves": crv,
        "components": None if components is None else np.asarray(components, dtype=np.float64),
        "coarse": None if coarse is None else np.asarray(coarse, dtype=np.float64),
    }
    return {
        "s_slot0": s_slot0,
        "s_eff": s_eff,
        "s_tail": s_tail,
        "raw_realized": raw_realized,
        "decomp": decomp,
    }


def orthonormal_basis_with_rank(mat: np.ndarray, tol: float = 1e-9) -> tuple[np.ndarray, int, np.ndarray]:
    """Compute orthonormal column basis Q of centered matrix ``mat`` via thin SVD."""
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.shape[0] == 0 or arr.shape[1] == 0:
        return np.zeros((arr.shape[0], 0), dtype=np.float64), 0, np.zeros(0, dtype=np.float64)
    centered = arr - arr.mean(axis=0, keepdims=True)
    u, s, _ = np.linalg.svd(centered, full_matrices=False)
    thresh = float(s[0]) * tol if len(s) else 0.0
    mask = s > thresh
    q = np.ascontiguousarray(u[:, mask], dtype=np.float64)
    return q, int(np.sum(mask)), s


def effective_rank_from_singulars(s: np.ndarray) -> float:
    """Shannon exponential entropy effective rank over squared singular values (energy)."""
    sq = np.maximum(0.0, np.asarray(s, dtype=np.float64) ** 2)
    tot = float(sq.sum())
    if tot <= 1e-18:
        return 0.0
    p = sq / tot
    nz = p[p > 1e-15]
    return float(np.exp(-np.sum(nz * np.log(nz))))


def task_effective_rank(mat: np.ndarray, target_vec: np.ndarray, tol: float = 1e-9, energy_frac: float = 0.95) -> dict:
    """Compute numerical rank, Shannon effective rank, and 95%-energy task-effective rank wrt target."""
    q, num_rank, s = orthonormal_basis_with_rank(mat, tol=tol)
    eff_rank = effective_rank_from_singulars(s)
    if num_rank == 0:
        return {"numRank": 0, "effRank": 0.0, "taskEffRank": 0}
    y = np.asarray(target_vec, dtype=np.float64)
    y_c = y - float(np.mean(y))
    coeffs = q.T @ y_c
    e = np.sort(coeffs * coeffs)[::-1]
    tot = float(e.sum())
    if tot <= 1e-18:
        return {"numRank": num_rank, "effRank": eff_rank, "taskEffRank": 0}
    cum = np.cumsum(e) / tot
    k95 = int(np.searchsorted(cum, energy_frac) + 1)
    return {"numRank": num_rank, "effRank": eff_rank, "taskEffRank": min(num_rank, k95)}


def project_production_onto_space(s_prod: np.ndarray, space_mat: np.ndarray, tol: float = 1e-9) -> dict:
    """Anchor 3: Orthogonal decomposition s_prod = s_proj + r_perp within space_mat."""
    s = np.asarray(s_prod, dtype=np.float64)
    s_mean = float(np.mean(s)) if len(s) else 0.0
    s_c = s - s_mean
    q, rank, _ = orthonormal_basis_with_rank(space_mat, tol=tol)
    if rank == 0:
        s_proj = np.full_like(s, s_mean)
    else:
        s_proj = s_mean + q @ (q.T @ s_c)
    r_perp = s - s_proj
    denom = float(np.linalg.norm(s_c))
    res_norm = float(np.linalg.norm(r_perp))
    res_ratio = res_norm / denom if denom > 1e-12 else 0.0
    r2 = max(0.0, 1.0 - res_ratio * res_ratio)
    return {
        "s_proj": s_proj,
        "r_perp": r_perp,
        "q_basis": q,
        "rank": rank,
        "r2Explained": float(r2),
        "residualRatio": float(res_ratio),
    }


def ndcg_at_k(order: np.ndarray, gold: np.ndarray, k: int = 20) -> float:
    """Compute binary nDCG@K where a candidate is relevant iff it supports >=1 gold evidence turn."""
    rel = np.asarray(gold, dtype=bool).any(axis=1).astype(np.float64)
    n_pos = int(rel.sum())
    if n_pos == 0:
        return 0.0
    k_eff = min(k, len(order))
    discounts = 1.0 / np.log2(np.arange(k_eff, dtype=np.float64) + 2.0)
    dcg = float(np.sum(rel[order[:k_eff]] * discounts))
    ideal_k = min(k_eff, n_pos)
    idcg = float(np.sum(discounts[:ideal_k]))
    return dcg / idcg if idcg > 0.0 else 0.0


def mrr_score(order: np.ndarray, gold: np.ndarray) -> float:
    """Reciprocal rank of the highest-ranked relevant candidate across the full order."""
    rel = np.asarray(gold, dtype=bool).any(axis=1)
    hits = np.flatnonzero(rel[order])
    return 1.0 / float(hits[0] + 1) if len(hits) else 0.0


def precompute_anchor_stats(
    anchor_order: np.ndarray, gold: np.ndarray, sizes: np.ndarray
) -> dict:
    """Cache anchor Top-20 coverage, nDCG@20, and char-budget hits once per query/ranker."""
    anc_cov = gold[anchor_order[:20]].any(axis=0)
    n_gold = max(1, gold.shape[1])
    h_anc = int(anc_cov.sum())
    return {
        "order": anchor_order,
        "anc_cov": anc_cov,
        "h_anc": h_anc,
        "anchorR@20": float(h_anc / n_gold),
        "anchor_nDCG@20": ndcg_at_k(anchor_order, gold, 20),
        "anchor_charHits@4096": float(int(gold[character_selection(anchor_order, sizes, 4096)].any(axis=0).sum())),
        "anchor_charHits@16000": float(int(gold[character_selection(anchor_order, sizes, 16000)].any(axis=0).sum())),
    }


def evaluate_order_full(
    order: np.ndarray,
    gold: np.ndarray,
    sizes: np.ndarray,
    binary_terms=None,
    anchor_order: np.ndarray | None = None,
    anchor_stats: dict | None = None,
) -> dict[str, float]:
    """Unified full-metric evaluation covering R@1..100, Any/All, nDCG@20, MRR, char budgets, and turnover."""
    rec = evaluate_order(order, gold, sizes, binary_terms=binary_terms)
    cov1 = int(gold[order[:1]].any(axis=0).sum())
    n_gold = gold.shape[1]
    rec["hits@1"] = float(cov1)
    rec["any@1"] = float(cov1 >= 1)
    rec["all@1"] = float(cov1 == n_gold)
    rec["nDCG@20"] = ndcg_at_k(order, gold, 20)
    rec["MRR"] = mrr_score(order, gold)
    if anchor_order is not None or anchor_stats is not None:
        ast = anchor_stats if anchor_stats is not None else precompute_anchor_stats(anchor_order, gold, sizes)
        h_arm = int(gold[order[:20]].any(axis=0).sum())
        h_anc = ast["h_anc"]
        arm_cov = gold[order[:20]].any(axis=0)
        anc_cov = ast["anc_cov"]
        rec["gained@20"] = float(np.sum(arm_cov & ~anc_cov))
        rec["lost@20"] = float(np.sum(anc_cov & ~arm_cov))
        rec["deltaR@20"] = float((h_arm - h_anc) / max(1, n_gold))
        rec["hitsDiff@20"] = float(h_arm - h_anc)
        rec["anchorR@20"] = ast["anchorR@20"]
        rec["anchor_nDCG@20"] = ast["anchor_nDCG@20"]
        rec["anchor_charHits@4096"] = ast["anchor_charHits@4096"]
        rec["anchor_charHits@16000"] = ast["anchor_charHits@16000"]
        rec["ciDeltaChar4096"] = (float(gold[character_selection(order, sizes, 4096)].any(axis=0).sum()) - ast["anchor_charHits@4096"]) / max(1.0, n_gold)
        rec["ciDeltaChar16000"] = (float(gold[character_selection(order, sizes, 16000)].any(axis=0).sum()) - ast["anchor_charHits@16000"]) / max(1.0, n_gold)
        rec["winQuery"] = 1.0 if h_arm > h_anc else 0.0
        rec["lossQuery"] = 1.0 if h_arm < h_anc else 0.0
        rec["tieQuery"] = 1.0 if h_arm == h_anc else 0.0
    return rec


def paired_bootstrap_ci(
    hit_diffs: np.ndarray,
    gold_counts: np.ndarray | None = None,
    n_boot: int = 1000,
    seed: int = 223001,
) -> dict[str, float]:
    """Deterministic paired bootstrap CI; ratio metrics resample hits and denominators jointly."""
    hits = np.asarray(hit_diffs, dtype=np.float64)
    if gold_counts is None:
        # Equal-denominator metrics (for example per-query nDCG) use a mean bootstrap.
        denoms = np.ones_like(hits)
    else:
        denoms = np.asarray(gold_counts, dtype=np.float64)
        if denoms.shape != hits.shape:
            raise ValueError("gold_counts must match hit_diffs shape")
        if np.any(denoms < 0):
            raise ValueError("gold_counts must be nonnegative")
    if len(hits) == 0:
        return {"mean": 0.0, "ciLow": 0.0, "ciHigh": 0.0}
    mean = float(hits.sum() / max(1.0, denoms.sum()))
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(hits), size=(n_boot, len(hits)))
    if gold_counts is None:
        estimates = np.mean(hits[idx], axis=1)
    else:
        estimates = hits[idx].sum(axis=1) / np.maximum(1.0, denoms[idx].sum(axis=1))
    return {
        "mean": mean,
        "ciLow": float(np.percentile(estimates, 2.5)),
        "ciHigh": float(np.percentile(estimates, 97.5)),
    }


def _reduce_full(recs: list[dict[str, float]]) -> dict:
    total_gold = max(1.0, sum(r["goldCount"] for r in recs))
    n_q = len(recs)
    res: dict = {"queries": n_q, "goldTurns": int(total_gold)}
    for k in KS_FULL:
        res[f"R@{k}"] = float(sum(r[f"hits@{k}"] for r in recs) / total_gold)
        res[f"Any@{k}"] = float(sum(r[f"any@{k}"] for r in recs) / n_q)
        res[f"All@{k}"] = float(sum(r[f"all@{k}"] for r in recs) / n_q)
    res["nDCG@20"] = float(np.mean([r["nDCG@20"] for r in recs]))
    res["MRR"] = float(np.mean([r["MRR"] for r in recs]))
    for b in CHAR_BUDGETS:
        res[f"char{b}"] = float(sum(r[f"charHits@{b}"] for r in recs) / total_gold)
        res[f"Any@char{b}"] = float(sum(r[f"charAny@{b}"] for r in recs) / n_q)
        res[f"All@char{b}"] = float(sum(r[f"charAll@{b}"] for r in recs) / n_q)
        res[f"meanCount@char{b}"] = float(np.mean([r[f"charCount@{b}"] for r in recs]))
        res[f"meanUsed@char{b}"] = float(np.mean([r[f"charUsed@{b}"] for r in recs]))
    if "redundancy@char4096" in recs[0]:
        res["redundancy@char4096"] = float(np.mean([r["redundancy@char4096"] for r in recs]))
    if "redundancy@20" in recs[0]:
        res["redundancy@20"] = float(np.mean([r["redundancy@20"] for r in recs]))
    if "gained@20" in recs[0]:
        res["gainedEv@20"] = float(sum(r["gained@20"] for r in recs) / total_gold)
        res["lostEv@20"] = float(sum(r["lost@20"] for r in recs) / total_gold)
        res["netEv@20"] = res["gainedEv@20"] - res["lostEv@20"]
        res["winRate"] = float(np.mean([r["winQuery"] for r in recs]))
        res["lossRate"] = float(np.mean([r["lossQuery"] for r in recs]))
        res["unchangedRate"] = float(np.mean([r["tieQuery"] for r in recs]))
        res["ciDeltaR@20"] = paired_bootstrap_ci(
            np.array([r["hitsDiff@20"] for r in recs]),
            np.array([r["goldCount"] for r in recs]),
        )
        res["ciDeltaNDCG@20"] = paired_bootstrap_ci(np.array([r["nDCG@20"] - r["anchor_nDCG@20"] for r in recs]))
        res["ciDeltaChar4096"] = paired_bootstrap_ci(
            np.array([r["charHits@4096"] - r["anchor_charHits@4096"] for r in recs]),
            np.array([r["goldCount"] for r in recs]),
        )
        res["ciDeltaChar16000"] = paired_bootstrap_ci(
            np.array([r["charHits@16000"] - r["anchor_charHits@16000"] for r in recs]),
            np.array([r["goldCount"] for r in recs]),
        )
    return res


class PairedStatsAccumulator:
    """Accumulate per-corpus full metrics, paired win/loss/CIs, and P50/P95/P99 timings."""

    def __init__(self) -> None:
        self.by_corpus: dict[str, list[dict[str, float]]] = defaultdict(list)
        self.timings_ms: list[float] = []

    def add(self, corpus: str, rec: dict[str, float], ms: float = 0.0) -> None:
        self.by_corpus[corpus].append(rec)
        if ms > 0.0:
            self.timings_ms.append(float(ms))

    def summarize(self) -> dict:
        per_corpus = {}
        all_recs = []
        for corpus, recs in sorted(self.by_corpus.items()):
            all_recs.extend(recs)
            per_corpus[corpus] = _reduce_full(recs)
        micro = _reduce_full(all_recs)
        macro = {}
        first = per_corpus[next(iter(per_corpus))]
        for key, val in first.items():
            if key in ("queries", "goldTurns") or isinstance(val, dict):
                continue
            macro[key] = float(np.mean([vals[key] for vals in per_corpus.values()]))
        out = {
            "queries": len(all_recs),
            "goldTurns": int(sum(r["goldCount"] for r in all_recs)),
            "macro": macro,
            "micro": micro,
            "perCorpus": per_corpus,
        }
        if self.timings_ms:
            arr = np.asarray(self.timings_ms, dtype=np.float64)
            out["latencyMs"] = {
                "p50": float(np.percentile(arr, 50)),
                "p95": float(np.percentile(arr, 95)),
                "p99": float(np.percentile(arr, 99)),
            }
        return out


def normalize_delta_to_scale(delta: np.ndarray, s_anchor: np.ndarray, alpha: float = 0.15) -> np.ndarray:
    """Zero-preserving z-scored additive perturbation scaled to ``alpha * std(s_anchor)``."""
    d = np.asarray(delta, dtype=np.float64)
    if len(d) == 0 or np.ptp(d) <= 1e-12:
        return np.zeros_like(d)
    sd_a = max(1e-6, float(np.std(s_anchor)))
    sd_d = max(1e-6, float(np.std(d)))
    return float(alpha) * sd_a * ((d - float(np.mean(d))) / sd_d)
