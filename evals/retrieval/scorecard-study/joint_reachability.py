"""Stage 1: Joint-reachability MIP gap attribution. Stage 2: Label-free rank operators & held-out evaluation."""
from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
from itertools import groupby
import json
import math
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
from scipy import sparse
from scipy.optimize import Bounds, LinearConstraint, linprog, milp
from scipy.stats import rankdata

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from algebraic_basis import STATIC_CURVE_GROUP
from full_corpus import catalogues, matched_rows
from geometry import read_json
from local_basis_search import (
    SEED,
    STATIC_DIM,
    default_static_weights,
    evaluate_query as eval_local_basis_query,
    evaluate_weight_batch,
    static_planes,
)
from tensor_budget import KS, Kernel, build_kernel, encode, extract
from tensor_operators import Content
from unified_tensor import content_capture

STAGE1_KS = (5, 20)
STAGE1_MODELS = (
    ("cone", 2, 0.0),
    ("unconstrained", 3, -1.0),
)
MIP_TIME_LIMIT = 30.0
INDIV_TIME_LIMIT = 5.0
STAGE2_BUDGET = 3000

LEXICAL_COLS = (1, 2, 3, 4, 5, 40, 41, 42, 43, 44, 57)
SEMANTIC_COLS = (39, 49, 50, 51, 52)
TEMPORAL_COLS = (0, 6, 11, *range(13, 29), 53, 54, 55, 56)
STRUCTURE_COLS = (7, 8, 9, 10, 12, *range(29, 39), 45, 46, 47, 48)
FAMILIES = (
    ("famLex", LEXICAL_COLS),
    ("famSem", SEMANTIC_COLS),
    ("famTemp", TEMPORAL_COLS),
    ("famStruct", STRUCTURE_COLS),
)
AUX_NAMES = ("rrfAll", "rankMaxAll", "famLex", "famSem", "famTemp", "famStruct", "famMin")
AUX_DIM = len(AUX_NAMES)

assert len(LEXICAL_COLS) + len(SEMANTIC_COLS) + len(TEMPORAL_COLS) + len(STRUCTURE_COLS) == STATIC_DIM
assert set(LEXICAL_COLS) | set(SEMANTIC_COLS) | set(TEMPORAL_COLS) | set(STRUCTURE_COLS) == set(range(STATIC_DIM))

_worker_state = None


def tail_features(
    matrix: np.ndarray, additive: np.ndarray, curves: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Build normalized centered single-score features under the given curve row 25."""
    raw = np.column_stack((matrix, additive)) * curves[25][STATIC_CURVE_GROUP][None, :]
    centered = raw - raw.mean(axis=0, keepdims=True)
    max_abs = np.max(np.abs(centered), axis=0)
    active = max_abs > 1e-12
    scale = max_abs[active]
    xn = np.ascontiguousarray(centered[:, active] / scale[None, :], dtype=np.float64)
    return xn, active, scale


def to_kernel_weights(w_active: np.ndarray, active: np.ndarray, scale: np.ndarray) -> np.ndarray:
    """Map active MIP weights back into 58-D unscaled static kernel weights."""
    w58 = np.zeros(STATIC_DIM, dtype=np.float64)
    if np.any(active):
        w58[active] = w_active / scale
    return w58


def solve_coverage_mip(
    xn: np.ndarray,
    cover: np.ndarray,
    k: int,
    lower: float,
    time_limit: float,
    eps: float = 1e-3,
    label_mask: np.ndarray | None = None,
) -> dict:
    """Solve single-tail-score linear MIP maximizing covered gold labels within top-K."""
    n_cand, d = xn.shape
    cover_bool = np.asarray(cover, dtype=bool)
    n_labels = cover_bool.shape[1]
    if label_mask is not None:
        mask = np.asarray(label_mask, dtype=bool)
        cover_bool = cover_bool[:, mask]
        n_labels = cover_bool.shape[1]
    max_possible = int(np.sum(cover_bool.any(axis=0)))
    if n_labels == 0 or max_possible == 0:
        return {
            "status": 0,
            "optimal": True,
            "coverage_incumbent": 0,
            "upper_bound_int": 0,
            "w_active": np.zeros(d, dtype=np.float64),
        }
    if n_cand <= k:
        return {
            "status": 0,
            "optimal": True,
            "coverage_incumbent": max_possible,
            "upper_bound_int": max_possible,
            "w_active": np.zeros(d, dtype=np.float64),
        }
    if d == 0:
        return {
            "status": 0,
            "optimal": True,
            "coverage_incumbent": 0,
            "upper_bound_int": 0,
            "w_active": np.zeros(0, dtype=np.float64),
        }

    a_i = np.sum(np.abs(xn), axis=1)
    t_bound = max(float(np.max(a_i)) if len(a_i) else 1.0, 1.0)
    big_m = a_i + t_bound + eps
    n_vars = d + 1 + n_cand + n_labels
    t_col = d
    y_start = d + 1
    u_start = y_start + n_cand

    rows: list[np.ndarray] = []
    cols: list[np.ndarray] = []
    vals: list[np.ndarray] = []

    def add_block(r_idx: np.ndarray, c_idx: np.ndarray, data: np.ndarray) -> None:
        rows.append(r_idx.astype(np.int32))
        cols.append(c_idx.astype(np.int32))
        vals.append(data.astype(np.float64))

    cand_rows = np.repeat(np.arange(n_cand), d)
    w_cols = np.tile(np.arange(d), n_cand)
    cand_range = np.arange(n_cand)

    # Row block 1 (0 .. N-1): Xn w - t - M_i y_i >= -M_i
    add_block(cand_rows, w_cols, xn.ravel())
    add_block(cand_range, np.full(n_cand, t_col), np.full(n_cand, -1.0))
    add_block(cand_range, y_start + cand_range, -big_m)

    # Row block 2 (N .. 2N-1): Xn w - t - M_i y_i <= -eps
    add_block(n_cand + cand_rows, w_cols, xn.ravel())
    add_block(n_cand + cand_range, np.full(n_cand, t_col), np.full(n_cand, -1.0))
    add_block(n_cand + cand_range, y_start + cand_range, -big_m)

    # Row 2N: sum(y) <= K
    add_block(np.full(n_cand, 2 * n_cand), y_start + cand_range, np.ones(n_cand))

    # Row block (2N+1 .. 2N+L): u_g - sum_{i covers g} y_i <= 0
    g_rows_nz, i_cols_nz = np.nonzero(cover_bool.T)
    label_offset = 2 * n_cand + 1
    add_block(label_offset + np.arange(n_labels), u_start + np.arange(n_labels), np.ones(n_labels))
    if len(g_rows_nz):
        add_block(label_offset + g_rows_nz, y_start + i_cols_nz, np.full(len(g_rows_nz), -1.0))

    n_cons = label_offset + n_labels
    a_mat = sparse.csc_matrix(
        (np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))),
        shape=(n_cons, n_vars),
    )
    lb = np.r_[-big_m, np.full(n_cand, -np.inf), -np.inf, np.full(n_labels, -np.inf)]
    ub = np.r_[np.full(n_cand, np.inf), np.full(n_cand, -eps), float(k), np.zeros(n_labels)]

    var_lb = np.r_[np.full(d, lower), -t_bound, np.zeros(n_cand + n_labels)]
    var_ub = np.r_[np.ones(d), t_bound, np.ones(n_cand + n_labels)]
    integrality = np.r_[np.zeros(d + 1), np.ones(n_cand), np.zeros(n_labels)]
    cost = np.r_[np.zeros(u_start), -np.ones(n_labels)]

    res = milp(
        c=cost,
        integrality=integrality,
        bounds=Bounds(var_lb, var_ub),
        constraints=LinearConstraint(a_mat, lb, ub),
        options={"time_limit": float(time_limit)},
    )

    incumbent = 0
    w_active = None
    if res.x is not None:
        # Recompute integer label coverage from MIP discrete decisions to avoid LP slack drift.
        y_vals = res.x[y_start:u_start] > 0.5
        if np.sum(y_vals) <= k:
            covered_vec = np.any(cover_bool[y_vals], axis=0)
            incumbent = min(max_possible, int(np.sum(covered_vec)))
        else:
            incumbent = min(max_possible, int(round(-float(res.fun))))
        w_active = np.asarray(res.x[:d], dtype=np.float64)

    optimal = res.status == 0
    if optimal:
        upper_bound = incumbent
    else:
        dual = getattr(res, "mip_dual_bound", None)
        if dual is not None and np.isfinite(dual):
            upper_bound = int(math.floor(-float(dual) + 1e-6))
            upper_bound = max(incumbent, min(max_possible, upper_bound))
        else:
            upper_bound = max_possible

    return {
        "status": int(res.status),
        "optimal": bool(optimal),
        "coverage_incumbent": int(incumbent),
        "upper_bound_int": int(upper_bound),
        "w_active": w_active,
    }


def _lp_top1_feasible(xn: np.ndarray, cand_idx: int, lower: float) -> bool:
    """Quick LP check whether candidate cand_idx can strictly beat all other candidates."""
    n_cand, d = xn.shape
    if n_cand <= 1:
        return True
    if d == 0:
        return False
    mask = np.ones(n_cand, dtype=bool)
    mask[cand_idx] = False
    diff = xn[cand_idx : cand_idx + 1] - xn[mask]  # (N-1, d)
    # Maximize delta <= 1 s.t. (x_i - x_j) w - delta >= 0  ->  -(x_i - x_j) w + delta <= 0
    a_ub = np.hstack((-diff, np.ones((n_cand - 1, 1), dtype=np.float64)))
    b_ub = np.zeros(n_cand - 1, dtype=np.float64)
    c = np.r_[np.zeros(d, dtype=np.float64), -1.0]
    bounds = [(lower, 1.0)] * d + [(0.0, 1.0)]
    res = linprog(c, A_ub=a_ub, b_ub=b_ub, bounds=bounds, method="highs")
    return bool(res.success and res.x is not None and res.x[-1] > 1e-9)


def label_reachable_alone(
    xn: np.ndarray,
    cover_col: np.ndarray,
    k: int,
    lower: float,
    time_limit: float,
) -> bool | None:
    """Check whether a single live label can reach top-K in the tail linear model."""
    cover_idx = np.flatnonzero(cover_col)
    if not len(cover_idx):
        return False
    if len(xn) <= k:
        return True
    for idx in cover_idx:
        if _lp_top1_feasible(xn, int(idx), lower):
            return True
    res = solve_coverage_mip(xn, cover_col[:, None], k, lower, time_limit)
    if res["coverage_incumbent"] >= 1:
        return True
    if res["upper_bound_int"] == 0:
        return False
    return None


def compute_rank_operators(matrix: np.ndarray, additive: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Compute 7 label-free rank-normalized auxiliary features and static algebraic novelty eta."""
    x_raw = np.column_stack((matrix, additive))
    n_cand = x_raw.shape[0]
    col_range = np.ptp(x_raw, axis=0)
    active = col_range > 1e-12

    rr = np.zeros((n_cand, STATIC_DIM), dtype=np.float64)
    for j in np.flatnonzero(active):
        ranks = rankdata(-x_raw[:, j], method="min")
        rr[:, j] = 1.0 / (60.0 + ranks)

    aux = np.zeros((n_cand, AUX_DIM), dtype=np.float64)
    if np.any(active):
        act_rr = rr[:, active]
        aux[:, 0] = act_rr.mean(axis=1)
        aux[:, 1] = act_rr.max(axis=1)

    fam_active_vals = []
    for f_idx, (_, cols) in enumerate(FAMILIES):
        fam_act = [c for c in cols if active[c]]
        if fam_act:
            col_max = rr[:, fam_act].max(axis=1)
            aux[:, 2 + f_idx] = col_max
            fam_active_vals.append(col_max)
    if fam_active_vals:
        aux[:, 6] = np.min(np.vstack(fam_active_vals), axis=0)

    # Algebraic novelty eta relative to centered 58 static columns.
    xc = x_raw - x_raw.mean(axis=0, keepdims=True)
    eta = np.full(AUX_DIM, np.nan, dtype=np.float64)
    xc_act = xc[:, active] if np.any(active) else np.zeros((n_cand, 0), dtype=np.float64)
    for a_idx in range(AUX_DIM):
        ac = aux[:, a_idx] - aux[:, a_idx].mean()
        norm_ac = float(np.linalg.norm(ac))
        if norm_ac <= 1e-12:
            continue
        if xc_act.shape[1] == 0:
            eta[a_idx] = 1.0
            continue
        coeff, _, _, _ = np.linalg.lstsq(xc_act, ac, rcond=None)
        res = float(np.linalg.norm(ac - xc_act @ coeff))
        eta[a_idx] = min(1.0, max(0.0, res / norm_ac))

    return aux, eta


def evaluate_stage2_query(
    kernel: Kernel,
    matrix: np.ndarray,
    additive: np.ndarray,
    aux: np.ndarray,
    curves: np.ndarray,
    links: np.ndarray,
    overlap: np.ndarray,
    g_bits: np.ndarray,
    menu_65: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Replay shared base-58 and aug-65 menus for one query; return uint8 (B, 6) counts each."""
    count = len(menu_65)
    n_cand = len(matrix)
    base_counts = np.zeros((count, len(KS)), dtype=np.uint8)
    aug_counts = np.zeros((count, len(KS)), dtype=np.uint8)
    if not np.any(g_bits):
        return base_counts, aug_counts
    chunk = max(64, 4_000_000 // max(1, n_cand * 5))
    w_static = menu_65[:, :STATIC_DIM]
    w_aux = menu_65[:, STATIC_DIM:]
    for offset in range(0, count, chunk):
        end = min(offset + chunk, count)
        planes_base = static_planes(w_static[offset:end], matrix, additive)
        dynamic = np.zeros((end - offset, 2), dtype=np.float64)
        hits_base = kernel.replay_masks(planes_base, curves, dynamic, links, overlap, g_bits)
        base_counts[offset:end] = np.bitwise_count(hits_base).astype(np.uint8)

        planes_aug = planes_base.copy()
        planes_aug[:, 0] += w_aux[offset:end] @ aux.T
        hits_aug = kernel.replay_masks(planes_aug, curves, dynamic, links, overlap, g_bits)
        aug_counts[offset:end] = np.bitwise_count(hits_aug).astype(np.uint8)
    return base_counts, aug_counts


def build_stage2_menu(budget: int = STAGE2_BUDGET, seed: int = SEED) -> np.ndarray:
    """Build deterministic shared 65-D global weight menu (draw 0 = default profile)."""
    menu = np.zeros((budget, STATIC_DIM + AUX_DIM), dtype=np.float64)
    menu[0, :STATIC_DIM] = default_static_weights()
    rng = np.random.default_rng(seed)
    u = rng.random((budget - 1, STATIC_DIM + AUX_DIM))
    keep = rng.random((budget - 1, STATIC_DIM + AUX_DIM)) < 0.5
    menu[1:] = np.where(keep, np.exp2(7.0 * u - 5.0), 0.0)
    return menu


def analyze_stage1_query(
    kernel: Kernel,
    extracted: tuple,
    sampled_best: np.ndarray,
    ceiling_vec: np.ndarray,
) -> dict:
    """Run Stage 1 MIP attribution for K in {5, 20} and {cone, unconstrained} on gap queries."""
    matrix, additive, links, overlap, curves, gold, _ = extracted
    g_bits = encode(gold)
    live_cols = np.flatnonzero(gold.any(axis=0))
    cover = gold[:, live_cols]
    n_live = int(cover.shape[1])
    xn, active, scale = tail_features(matrix, additive, curves)

    out: dict[tuple[int, str], dict] = {}
    for k in STAGE1_KS:
        k_idx = KS.index(k)
        ceil = int(ceiling_vec[k_idx])
        for model_name, arm_idx, lower in STAGE1_MODELS:
            sampled = int(sampled_best[arm_idx, 0, k_idx])
            if sampled >= ceil:
                out[(k, model_name)] = {
                    "is_gap": False,
                    "sampled": sampled,
                    "ceil": ceil,
                    "solver_aug": sampled,
                    "linear_bound": min(ceil, sampled),
                    "recovered": 0,
                    "indiv": 0,
                    "linear": 0,
                    "unresolved": 0,
                    "mip_status": None,
                    "mip_optimal": None,
                    "proved_full": False,
                    "kernel_mismatch": False,
                    "indiv_unresolved": 0,
                    "mip_sec": 0.0,
                    "indiv_sec": 0.0,
                }
                continue

            t_mip = perf_counter()
            mip_res = solve_coverage_mip(xn, cover, k, lower, MIP_TIME_LIMIT)
            mip_sec = perf_counter() - t_mip

            w_active = mip_res["w_active"]
            kc = 0
            hit_mask = 0
            if w_active is not None:
                w58 = to_kernel_weights(w_active, active, scale)
                hits = evaluate_weight_batch(
                    kernel, matrix, additive, curves, links, overlap, g_bits, w58[None, :]
                )[0]
                hit_mask = int(hits[k_idx])
                kc = int(hit_mask.bit_count())

            recovered = max(0, kc - sampled)
            remaining = ceil - max(kc, sampled)
            ub = int(mip_res["upper_bound_int"])

            indiv_false = 0
            indiv_none = 0
            t_ind = perf_counter()
            if remaining > 0 and ub < ceil and n_live > 0:
                uncovered = [
                    j for j in range(n_live) if not ((hit_mask >> int(live_cols[j])) & 1)
                ]
                if not uncovered and w_active is None:
                    uncovered = list(range(n_live))
                for j in uncovered:
                    verdict = label_reachable_alone(xn, cover[:, j], k, lower, INDIV_TIME_LIMIT)
                    if verdict is False:
                        indiv_false += 1
                    elif verdict is None:
                        indiv_none += 1
            indiv_sec = perf_counter() - t_ind

            indiv = min(remaining, indiv_false)
            linear = min(remaining - indiv, max(0, ceil - ub - indiv))
            unresolved = remaining - indiv - linear
            assert recovered + indiv + linear + unresolved == ceil - sampled

            proved_full = bool(mip_res["optimal"] and mip_res["coverage_incumbent"] >= ceil)
            kernel_mismatch = bool(mip_res["optimal"] and kc != int(mip_res["coverage_incumbent"]))
            out[(k, model_name)] = {
                "is_gap": True,
                "sampled": sampled,
                "ceil": ceil,
                "solver_aug": max(sampled, kc),
                "linear_bound": min(ceil, max(ub, sampled, kc)),
                "recovered": recovered,
                "indiv": indiv,
                "linear": linear,
                "unresolved": unresolved,
                "mip_status": mip_res["status"],
                "mip_optimal": mip_res["optimal"],
                "proved_full": proved_full,
                "kernel_mismatch": kernel_mismatch,
                "indiv_unresolved": indiv_none,
                "mip_sec": mip_sec,
                "indiv_sec": indiv_sec,
            }
    return out


def init_worker(library_path: Path, cats: dict, menu_65: np.ndarray) -> None:
    global _worker_state
    _worker_state = (Kernel(library_path), cats, menu_65)


def run_store(job: tuple[int, tuple[str, list, list]]) -> dict:
    ordinal, (store_name, snapshot, rows) = job
    kernel, cats, menu_65 = _worker_state
    content = Content(snapshot)
    cat = cats[store_name]
    started = perf_counter()
    records = []
    for q_idx, row in enumerate(rows):
        extracted = extract(row, content, cat)
        matrix, additive, links, overlap, curves, gold, active_bits = extracted
        curves_flat = np.ascontiguousarray(np.tile(curves[0], (26, 1)))
        extracted_flat = (matrix, additive, links, overlap, curves_flat, gold, active_bits)
        rng = np.random.default_rng((SEED, ordinal, q_idx))
        lb_rec = eval_local_basis_query(kernel, extracted_flat, rng, budgets=(10000,))
        stage1 = analyze_stage1_query(kernel, extracted_flat, lb_rec["best"], lb_rec["ceiling"])

        aux, eta = compute_rank_operators(matrix, additive)
        g_bits = encode(gold)
        base_counts, aug_counts = evaluate_stage2_query(
            kernel, matrix, additive, aux, curves, links, overlap, g_bits, menu_65
        )
        records.append(
            {
                "id": row["id"],
                "userId": row["userId"],
                "corpus": store_name,
                "gold": int(gold.shape[1]),
                "ceiling": lb_rec["ceiling"],
                "flat_best": lb_rec["best"][:, 0, :],
                "stage1": stage1,
                "eta": eta,
                "base_counts": base_counts,
                "aug_counts": aug_counts,
            }
        )
    return {
        "ordinal": ordinal,
        "corpus": store_name,
        "queries": len(records),
        "seconds": perf_counter() - started,
        "records": records,
    }


def macro_by_corpus(numerators: np.ndarray, gold: np.ndarray, corp: np.ndarray, catalogue: list[str]) -> tuple[float, dict[str, float]]:
    unique_corpora = np.unique(corp)
    by_corp = {}
    vals = []
    for c in unique_corpora:
        mask = corp == c
        val = float(numerators[mask].sum() / gold[mask].sum())
        by_corp[catalogue[int(c)]] = val
        vals.append(val)
    return float(np.mean(vals)), by_corp


def aggregate_all(
    store_outputs: list[dict],
    catalogue: list[str],
    folds_map: dict[tuple[str, str, str], int],
    menu_65: np.ndarray,
) -> dict:
    records = [rec for out in store_outputs for rec in out["records"]]
    corpora_idx = {name: i for i, name in enumerate(catalogue)}
    corp = np.asarray([corpora_idx[r["corpus"]] for r in records], dtype=np.int32)
    gold = np.asarray([r["gold"] for r in records], dtype=np.float64)
    folds = np.asarray([folds_map[(r["corpus"], r["userId"], r["id"])] for r in records], dtype=np.int32)
    unique_corpora = np.unique(corp)

    # Aggregate Stage 1
    stage1_summary = {}
    for k in STAGE1_KS:
        k_str = str(k)
        k_idx = KS.index(k)
        ceil_arr = np.asarray([r["ceiling"][k_idx] for r in records], dtype=np.float64)
        not_in_pool = int(np.sum(gold - ceil_arr))
        ceil_macro, ceil_corp = macro_by_corpus(ceil_arr, gold, corp, catalogue)

        k_map = {"notInPoolOrKLimited": not_in_pool, "poolCeilingMacro": ceil_macro, "poolCeilingByCorpus": ceil_corp, "models": {}}
        for model_name, _, _ in STAGE1_MODELS:
            entries = [r["stage1"][(k, model_name)] for r in records]
            gap_entries = [e for e in entries if e["is_gap"]]
            sampled_arr = np.asarray([e["sampled"] for e in entries], dtype=np.float64)
            aug_arr = np.asarray([e["solver_aug"] for e in entries], dtype=np.float64)
            bound_arr = np.asarray([e["linear_bound"] for e in entries], dtype=np.float64)

            sampled_macro, sampled_corp = macro_by_corpus(sampled_arr, gold, corp, catalogue)
            aug_macro, aug_corp = macro_by_corpus(aug_arr, gold, corp, catalogue)
            bound_macro, bound_corp = macro_by_corpus(bound_arr, gold, corp, catalogue)

            recovered = sum(e["recovered"] for e in gap_entries)
            indiv = sum(e["indiv"] for e in gap_entries)
            linear = sum(e["linear"] for e in gap_entries)
            unresolved = sum(e["unresolved"] for e in gap_entries)
            gap_labels = sum(e["ceil"] - e["sampled"] for e in gap_entries)
            assert recovered + indiv + linear + unresolved == gap_labels

            opt_cnt = sum(1 for e in gap_entries if e["mip_optimal"])
            tl_cnt = len(gap_entries) - opt_cnt
            proved_full = sum(1 for e in gap_entries if e["proved_full"])
            mismatch_cnt = sum(1 for e in gap_entries if e["kernel_mismatch"])

            k_map["models"][model_name] = {
                "gapQueries": len(gap_entries),
                "gapLabels": int(gap_labels),
                "buckets": {
                    "searchShortfallRecovered": int(recovered),
                    "individuallyUnreachable": int(indiv),
                    "linearExpressivityLimited": int(linear),
                    "unresolved": int(unresolved),
                    "notInPoolOrKLimited": not_in_pool,
                },
                "solverStats": {
                    "optimal": opt_cnt,
                    "timeLimitOrOther": tl_cnt,
                    "indivUnresolved": sum(e["indiv_unresolved"] for e in gap_entries),
                    "provedFull": proved_full,
                    "kernelMismatch": mismatch_cnt,
                    "totalMipSeconds": float(sum(e["mip_sec"] for e in gap_entries)),
                    "totalIndivSeconds": float(sum(e["indiv_sec"] for e in gap_entries)),
                },
                "recall": {
                    "sampledMacro": sampled_macro,
                    "solverAugmentedMacro": aug_macro,
                    "linearBoundMacro": bound_macro,
                    "poolCeilingMacro": ceil_macro,
                    "sampledByCorpus": sampled_corp,
                    "solverAugmentedByCorpus": aug_corp,
                    "linearBoundByCorpus": bound_corp,
                },
            }
        stage1_summary[k_str] = k_map

    # Aggregate Stage 2
    eta_mat = np.asarray([r["eta"] for r in records], dtype=np.float64)
    novelty = {}
    for idx, name in enumerate(AUX_NAMES):
        vals = eta_mat[:, idx]
        valid = vals[~np.isnan(vals)]
        novelty[name] = {
            "activeQueries": int(len(valid)),
            "p10": float(np.percentile(valid, 10)) if len(valid) else 0.0,
            "median": float(np.median(valid)) if len(valid) else 0.0,
            "mean": float(np.mean(valid)) if len(valid) else 0.0,
            "p90": float(np.percentile(valid, 90)) if len(valid) else 0.0,
        }

    train_mask = folds < 4
    test_mask = folds == 4
    train_weight = np.zeros(len(records), dtype=np.float64)
    test_weight = np.zeros(len(records), dtype=np.float64)
    for c in unique_corpora:
        inside = corp == c
        for split_mask, slot in ((train_mask, train_weight), (test_mask, test_weight)):
            rows = split_mask & inside
            denom = float(gold[rows].sum())
            if denom > 0:
                slot[rows] = 1.0 / (len(unique_corpora) * denom)

    base_all = np.asarray([r["base_counts"] for r in records], dtype=np.float64)  # (Q, B, 6)
    aug_all = np.asarray([r["aug_counts"] for r in records], dtype=np.float64)  # (Q, B, 6)

    arms_stage2 = {}
    for arm_name, tensor in (("base_58", base_all), ("aug_65", aug_all)):
        by_k = {}
        for k_idx, k in enumerate(KS):
            mat = tensor[:, :, k_idx]  # (Q, B)
            train_scores = train_weight @ mat
            chosen = int(np.argmax(train_scores))
            test_scores = test_weight @ mat
            oracle_all, _ = macro_by_corpus(mat.max(axis=1), gold, corp, catalogue)
            by_k[str(k)] = {
                "chosenDrawIndex": chosen,
                "trainMacro": float(train_scores[chosen]),
                "heldOutMacro": float(test_scores[chosen]),
                "defaultHeldOutMacro": float(test_scores[0]),
                "oracleBestOfB": oracle_all,
                "heldOutOracleBestOfB": float(test_weight @ mat.max(axis=1)),
            }
            if arm_name == "aug_65":
                by_k[str(k)]["chosenAuxWeights"] = dict(
                    zip(AUX_NAMES, menu_65[chosen, STATIC_DIM:].tolist(), strict=True)
                )
        arms_stage2[arm_name] = by_k

    deltas_pp = {
        str(k): {
            "heldOutAugMinusBase_pp": 100.0
            * (arms_stage2["aug_65"][str(k)]["heldOutMacro"] - arms_stage2["base_58"][str(k)]["heldOutMacro"]),
            "trainAugMinusBase_pp": 100.0
            * (arms_stage2["aug_65"][str(k)]["trainMacro"] - arms_stage2["base_58"][str(k)]["trainMacro"]),
            "oracleAugMinusBase_pp": 100.0
            * (arms_stage2["aug_65"][str(k)]["oracleBestOfB"] - arms_stage2["base_58"][str(k)]["oracleBestOfB"]),
        }
        for k in KS
    }

    return {
        "experiment": "joint-reachability-and-rank-operators",
        "stage1Model": "flat slot-1 curve, single linear score (exact MIP)",
        "seed": SEED,
        "stores": len(store_outputs),
        "queries": len(records),
        "trainQueries": int(train_mask.sum()),
        "testQueries": int(test_mask.sum()),
        "totalGoldLabels": int(gold.sum()),
        "corpora": [catalogue[int(c)] for c in unique_corpora],
        "stage1": stage1_summary,
        "stage2": {
            "budget": STAGE2_BUDGET,
            "auxNames": list(AUX_NAMES),
            "noveltyEta": novelty,
            "arms": arms_stage2,
            "deltas_pp": deltas_pp,
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trace", type=Path, required=True)
    parser.add_argument("--content", type=Path, required=True)
    parser.add_argument("--frozen", type=Path, required=True)
    parser.add_argument("--folds", type=Path, required=True)
    parser.add_argument("--build-dir", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--compiler", default="g++")
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--limit-stores", type=int, default=0)
    args = parser.parse_args(argv)

    args.build_dir.mkdir(parents=True, exist_ok=True)
    args.out.parent.mkdir(parents=True, exist_ok=True)

    library = build_kernel(args.build_dir, args.compiler)
    cats = catalogues(args.trace)
    catalogue_names = list(cats)
    content_map = content_capture(args.content)
    folds_map = {(r["dataset"], r["userId"], r["id"]): int(r["fold"]) for r in read_json(args.folds)["rows"]}
    menu_65 = build_stage2_menu(STAGE2_BUDGET, SEED)

    groups = []
    for key, grouped in groupby(matched_rows(args.trace, args.frozen), lambda item: (item[0], item[1]["userId"])):
        snapshot = content_map.pop(key)
        groups.append((key[0], snapshot, [row for _, row, _ in grouped]))
        if args.limit_stores and len(groups) >= args.limit_stores:
            break

    started = perf_counter()
    jobs = list(enumerate(groups))
    store_outputs = []
    if args.workers == 1:
        init_worker(library, cats, menu_65)
        for i, job in enumerate(jobs, 1):
            out = run_store(job)
            store_outputs.append(out)
            if i % 10 == 0 or i == len(jobs):
                print(f"{i}/{len(jobs)} stores ({out['corpus']} {out['queries']}q in {out['seconds']:.1f}s)", flush=True)
    else:
        with ProcessPoolExecutor(
            max_workers=args.workers, initializer=init_worker, initargs=(library, cats, menu_65)
        ) as pool:
            for i, out in enumerate(pool.map(run_store, jobs, chunksize=1), 1):
                store_outputs.append(out)
                if i % 10 == 0 or i == len(jobs):
                    print(
                        f"{i}/{len(jobs)} stores ({out['corpus']} {out['queries']}q in {out['seconds']:.1f}s)",
                        flush=True,
                    )

    summary = aggregate_all(
        store_outputs,
        catalogue_names,
        folds_map,
        menu_65,
    )
    summary["elapsedSeconds"] = perf_counter() - started
    args.out.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {args.out} in {summary['elapsedSeconds']:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
