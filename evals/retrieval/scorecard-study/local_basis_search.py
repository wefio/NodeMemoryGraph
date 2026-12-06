"""Compare weight-search efficiency in original 58-D coordinates vs. local orthonormal bases."""
from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
from itertools import groupby
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
import scipy.optimize

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from algebraic_basis import STATIC_CURVE_GROUP, STATIC_NAMES, factor_block, local_rank_and_loo
from effective_rank import OLD, STATIC
from full_corpus import DEFAULT_PROFILE, catalogues, matched_rows
from tensor_budget import KS, Kernel, build_kernel, encode, extract
from tensor_operators import Content
from unified_tensor import content_capture, exact_coverage

BUDGETS = (100, 300, 1000, 3000, 10000)
ARMS = ("orig_58_pos", "orig_58_log", "local_ortho_cone", "local_ortho_unconstrained")
SEED = 2210606
COARSE_COUNT = 3
STATIC_DIM = len(STATIC_NAMES)
assert STATIC_DIM == 58 and DEFAULT_PROFILE == 2

_worker_state = None


def default_static_weights() -> np.ndarray:
    """Return the exact 58-D default profile weights (13 fine + 3 coarse = 1, rest = 0)."""
    weights = np.zeros(STATIC_DIM, dtype=np.float64)
    weights[:OLD] = 1.0
    weights[STATIC : STATIC + COARSE_COUNT] = 1.0
    return weights


def static_planes(weights_58: np.ndarray, matrix: np.ndarray, additive: np.ndarray) -> np.ndarray:
    """Project (B, 58) weights into (B, 5, N) curve-group planes matching budget_head_tail.cpp."""
    size = len(matrix)
    planes = np.empty((len(weights_58), 5, size), dtype=np.float64)
    fine_groups = STATIC_CURVE_GROUP[:STATIC]
    for group in range(5):
        columns = fine_groups == group
        planes[:, group] = weights_58[:, :STATIC][:, columns] @ matrix[:, columns].T
    planes[:, 0] += weights_58[:, STATIC:] @ additive.T
    return np.ascontiguousarray(planes)


def build_local_basis(
    matrix: np.ndarray, additive: np.ndarray, curves: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, int]:
    """Factor centered static scores S_q = U_q C_q and return (C_q, sigma, vt_full, active, rank)."""
    x_mat = np.column_stack((matrix, additive))
    assert x_mat.shape[1] == STATIC_DIM
    xc = x_mat - x_mat.mean(axis=0, keepdims=True)
    _, rx = np.linalg.qr(xc, mode="reduced")
    _, m_factor = factor_block(rx, curves.T)
    active, _, r_unit_10, _, _, _ = local_rank_and_loo(m_factor)
    if r_unit_10 == 0 or not np.any(active):
        empty = np.zeros((0, STATIC_DIM), dtype=np.float64)
        return empty, np.zeros(0, dtype=np.float64), empty, active, 0

    m_act = m_factor[:, active]
    _, s_raw, vt_act = np.linalg.svd(m_act, full_matrices=False)
    r_raw_12 = int(np.sum(s_raw > 1e-12 * s_raw[0])) if s_raw.size and s_raw[0] > 0 else 0
    rank = min(r_unit_10, r_raw_12)
    if rank == 0:
        empty = np.zeros((0, STATIC_DIM), dtype=np.float64)
        return empty, np.zeros(0, dtype=np.float64), empty, active, 0

    sigma = s_raw[:rank]
    vt_full = np.zeros((rank, STATIC_DIM), dtype=np.float64)
    vt_full[:, active] = vt_act[:rank]
    c_q = sigma[:, None] * vt_full
    return c_q, sigma, vt_full, active, rank


def map_cone_weights(c_q: np.ndarray, active: np.ndarray, z_batch: np.ndarray) -> np.ndarray:
    """Project z ~ N(0, I_r) onto the exact non-negative image cone {C_q w : w >= 0} via NNLS."""
    out = np.zeros((len(z_batch), STATIC_DIM), dtype=np.float64)
    if c_q.shape[0] == 0 or not np.any(active):
        return out
    c_act = c_q[:, active]
    act_idx = np.flatnonzero(active)
    for i in range(len(z_batch)):
        w_act, _ = scipy.optimize.nnls(c_act, z_batch[i])
        out[i, act_idx] = w_act
    return out


def map_unconstrained_weights(sigma: np.ndarray, vt_full: np.ndarray, z_batch: np.ndarray) -> np.ndarray:
    """Map z in R^r to w = C_q^+ z = V_q Sigma_q^{-1} z in R^58."""
    if len(sigma) == 0:
        return np.zeros((len(z_batch), STATIC_DIM), dtype=np.float64)
    return (z_batch / sigma[None, :]) @ vt_full


def evaluate_weight_batch(
    kernel: Kernel,
    matrix: np.ndarray,
    additive: np.ndarray,
    curves: np.ndarray,
    links: np.ndarray,
    overlap: np.ndarray,
    g_bits: np.ndarray,
    weights_58: np.ndarray,
) -> np.ndarray:
    """Replay a batch of 58-D static weight vectors through the C++ top-K kernel."""
    count = len(weights_58)
    n_cand = len(matrix)
    hits_out = np.zeros((count, len(KS)), dtype=np.uint64)
    if not count or not np.any(g_bits):
        return hits_out
    chunk = max(64, 4_000_000 // max(1, n_cand * 5))
    for offset in range(0, count, chunk):
        end = min(offset + chunk, count)
        w_chunk = weights_58[offset:end]
        planes = static_planes(w_chunk, matrix, additive)
        dynamic = np.zeros((end - offset, 2), dtype=np.float64)
        hits_out[offset:end] = kernel.replay_masks(planes, curves, dynamic, links, overlap, g_bits)
    return hits_out


def verify_baseline_query(
    kernel: Kernel,
    matrix: np.ndarray,
    additive: np.ndarray,
    curves: np.ndarray,
    links: np.ndarray,
    overlap: np.ndarray,
    g_bits: np.ndarray,
    c_q: np.ndarray,
    sigma: np.ndarray,
    vt_full: np.ndarray,
    active: np.ndarray,
) -> np.ndarray:
    """Evaluate default baseline both directly and reconstructed via C_q; shape (3, len(KS))."""
    w_def = default_static_weights()
    if c_q.shape[0] > 0:
        z_def = (c_q @ w_def)[None, :]
        w_cone = map_cone_weights(c_q, active, z_def)[0]
        w_unc = map_unconstrained_weights(sigma, vt_full, z_def)[0]
    else:
        w_cone = np.zeros(STATIC_DIM, dtype=np.float64)
        w_unc = np.zeros(STATIC_DIM, dtype=np.float64)
    stack = np.vstack((w_def, w_cone, w_unc))
    hits = evaluate_weight_batch(kernel, matrix, additive, curves, links, overlap, g_bits, stack)
    return np.bitwise_count(hits).astype(np.uint8)


def evaluate_query(
    kernel: Kernel,
    extracted: tuple,
    rng: np.random.Generator,
    budgets: tuple[int, ...] = BUDGETS,
) -> dict:
    """Run all 4 weight-search arms for one query across nested budgets."""
    matrix, additive, links, overlap, curves, gold, _ = extracted
    g_bits = encode(gold)
    ceiling = np.asarray([exact_coverage(gold, k) for k in KS], dtype=np.uint8)
    c_q, sigma, vt_full, active, rank = build_local_basis(matrix, additive, curves)

    baseline_counts = verify_baseline_query(
        kernel, matrix, additive, curves, links, overlap, g_bits, c_q, sigma, vt_full, active
    )

    b_max = budgets[-1]
    n_arms = len(ARMS)
    n_ks = len(KS)
    n_budgets = len(budgets)

    best_by_budget = np.zeros((n_arms, n_budgets, n_ks), dtype=np.uint8)
    reach_by_budget = np.zeros((n_arms, n_budgets, n_ks), dtype=np.uint64)
    mean_sum = np.zeros((n_arms, n_ks), dtype=np.float64)

    g_pos = np.abs(rng.standard_normal((b_max, STATIC_DIM)))
    u_log = rng.random((b_max, STATIC_DIM))
    g_log = np.exp2(7.0 * u_log - 5.0)
    z_local = rng.standard_normal((b_max, rank)) if rank > 0 else np.zeros((b_max, 0), dtype=np.float64)

    w_cone_all = map_cone_weights(c_q, active, z_local)
    w_unc_all = map_unconstrained_weights(sigma, vt_full, z_local)

    row_norms = np.linalg.norm(w_cone_all, axis=1)
    zero_cone_count = int(np.sum(row_norms <= 1e-12))
    cone_nnz_sum = int(np.sum(w_cone_all > 1e-12))

    arm_weights = (g_pos, g_log, w_cone_all, w_unc_all)
    for arm_idx, weights_all in enumerate(arm_weights):
        running_best = np.zeros(n_ks, dtype=np.uint8)
        running_reach = np.zeros(n_ks, dtype=np.uint64)
        start = 0
        for b_idx, b_end in enumerate(budgets):
            hits = evaluate_weight_batch(
                kernel, matrix, additive, curves, links, overlap, g_bits, weights_all[start:b_end]
            )
            counts = np.bitwise_count(hits).astype(np.uint8)
            mean_sum[arm_idx] += counts.sum(axis=0, dtype=np.float64)
            if len(counts):
                running_best = np.maximum(running_best, counts.max(axis=0))
                running_reach = np.bitwise_or(running_reach, np.bitwise_or.reduce(hits, axis=0))
            best_by_budget[arm_idx, b_idx] = running_best
            reach_by_budget[arm_idx, b_idx] = running_reach
            start = b_end

    return {
        "rank": rank,
        "active": int(active.sum()),
        "gold": int(gold.shape[1]),
        "ceiling": ceiling,
        "baseline": baseline_counts,
        "best": best_by_budget,
        "reach": reach_by_budget,
        "mean_single": mean_sum / float(b_max),
        "zero_cone": zero_cone_count,
        "cone_nnz_sum": cone_nnz_sum,
    }


def init_worker(library_path: Path, cats: dict, budgets: tuple[int, ...]) -> None:
    global _worker_state
    _worker_state = (Kernel(library_path), cats, budgets)


def run_store(job: tuple[int, tuple[str, list, list]]) -> dict:
    ordinal, (store_name, snapshot, rows) = job
    kernel, cats, budgets = _worker_state
    content = Content(snapshot)
    cat = cats[store_name]
    records = []
    started = perf_counter()
    for q_idx, row in enumerate(rows):
        extracted = extract(row, content, cat)
        rng = np.random.default_rng((SEED, ordinal, q_idx))
        rec = evaluate_query(kernel, extracted, rng, budgets=budgets)
        rec["corpus"] = store_name
        records.append(rec)
    return {
        "ordinal": ordinal,
        "corpus": store_name,
        "queries": len(records),
        "seconds": perf_counter() - started,
        "records": records,
    }


def aggregate_results(
    store_outputs: list[dict],
    catalogue: list[str],
    budgets: tuple[int, ...] = BUDGETS,
) -> dict:
    """Compute corpus-macro Recall@K, reachable labels, and gain decompositions."""
    records = [rec for out in store_outputs for rec in out["records"]]
    corpora_idx = {name: i for i, name in enumerate(catalogue)}
    corp = np.asarray([corpora_idx[r["corpus"]] for r in records], dtype=np.int32)
    gold = np.asarray([r["gold"] for r in records], dtype=np.float64)
    ranks = np.asarray([r["rank"] for r in records], dtype=np.int32)
    ceiling = np.asarray([r["ceiling"] for r in records], dtype=np.float64)
    baseline = np.asarray([r["baseline"] for r in records], dtype=np.float64)  # (Q, 3, K)
    best = np.asarray([r["best"] for r in records], dtype=np.float64)  # (Q, A, B, K)
    reach = np.asarray([r["reach"] for r in records], dtype=np.uint64)  # (Q, A, B, K)
    mean_single = np.asarray([r["mean_single"] for r in records], dtype=np.float64)  # (Q, A, K)

    b_max = budgets[-1]
    n_queries = len(records)
    zero_cone_total = sum(r["zero_cone"] for r in records)
    cone_nnz_total = sum(r["cone_nnz_sum"] for r in records)

    unique_corpora = np.unique(corp)

    def macro_recall(numerators: np.ndarray) -> np.ndarray:
        per_corp = [
            numerators[corp == c].sum(axis=0) / gold[corp == c].sum()
            for c in unique_corpora
        ]
        return np.mean(per_corp, axis=0)

    def recall_by_corpus(numerators: np.ndarray) -> dict[str, list[float]]:
        return {
            catalogue[int(c)]: (numerators[corp == c].sum(axis=0) / gold[corp == c].sum()).tolist()
            for c in unique_corpora
        }

    pool_ceiling = macro_recall(ceiling)
    baseline_recalls = {
        "defaultDirect": dict(zip(map(str, KS), macro_recall(baseline[:, 0]).tolist(), strict=True)),
        "coneReconstructed": dict(zip(map(str, KS), macro_recall(baseline[:, 1]).tolist(), strict=True)),
        "unconstrainedReconstructed": dict(zip(map(str, KS), macro_recall(baseline[:, 2]).tolist(), strict=True)),
        "maxAbsCountDiffCone": int(np.max(np.abs(baseline[:, 1] - baseline[:, 0]))),
        "maxAbsCountDiffUnconstrained": int(np.max(np.abs(baseline[:, 2] - baseline[:, 0]))),
    }

    arms_summary = {}
    for arm_idx, arm_name in enumerate(ARMS):
        single_macro = macro_recall(mean_single[:, arm_idx])
        budget_map = {}
        for b_idx, b_val in enumerate(budgets):
            oracle_macro = macro_recall(best[:, arm_idx, b_idx])
            reachable = np.bitwise_count(reach[:, arm_idx, b_idx]).sum(axis=0)
            beat_default = np.mean(best[:, arm_idx, b_idx] > baseline[:, 0], axis=0)
            match_or_beat = np.mean(best[:, arm_idx, b_idx] >= baseline[:, 0], axis=0)
            budget_map[str(b_val)] = {
                "oracle": dict(zip(map(str, KS), oracle_macro.tolist(), strict=True)),
                "reachableLabels": dict(zip(map(str, KS), map(int, reachable.tolist()), strict=True)),
                "beatDefaultFraction": dict(zip(map(str, KS), beat_default.tolist(), strict=True)),
                "matchOrBeatDefaultFraction": dict(zip(map(str, KS), match_or_beat.tolist(), strict=True)),
            }
        arms_summary[arm_name] = {
            "meanSingleDraw": dict(zip(map(str, KS), single_macro.tolist(), strict=True)),
            "budgets": budget_map,
        }

    def arm_oracle_pp(arm_name: str, b_val: int, k: int) -> float:
        return 100.0 * arms_summary[arm_name]["budgets"][str(b_val)]["oracle"][str(k)]

    decompositions = {}
    for b_val in budgets:
        decompositions[str(b_val)] = {
            str(k): {
                "coordGainVsPos_pp": arm_oracle_pp("local_ortho_cone", b_val, k) - arm_oracle_pp("orig_58_pos", b_val, k),
                "coordGainVsLog_pp": arm_oracle_pp("local_ortho_cone", b_val, k) - arm_oracle_pp("orig_58_log", b_val, k),
                "coneBoundaryGain_pp": arm_oracle_pp("local_ortho_unconstrained", b_val, k)
                - arm_oracle_pp("local_ortho_cone", b_val, k),
                "totalLocalGainVsPos_pp": arm_oracle_pp("local_ortho_unconstrained", b_val, k)
                - arm_oracle_pp("orig_58_pos", b_val, k),
                "totalLocalGainVsLog_pp": arm_oracle_pp("local_ortho_unconstrained", b_val, k)
                - arm_oracle_pp("orig_58_log", b_val, k),
            }
            for k in KS
        }

    by_corpus = {}
    for arm_idx, arm_name in enumerate(ARMS):
        arm_corp = {}
        for b_idx, b_val in enumerate(budgets):
            raw_corp = recall_by_corpus(best[:, arm_idx, b_idx])
            arm_corp[str(b_val)] = {
                cname: dict(zip(map(str, KS), vals, strict=True)) for cname, vals in raw_corp.items()
            }
        by_corpus[arm_name] = arm_corp

    return {
        "experiment": "local-basis-search",
        "seed": SEED,
        "stores": len(store_outputs),
        "queries": n_queries,
        "totalGoldLabels": int(gold.sum()),
        "corpora": [catalogue[int(c)] for c in unique_corpora],
        "budgets": list(budgets),
        "ks": list(KS),
        "rankStats": {
            "min": int(ranks.min()),
            "p25": float(np.percentile(ranks, 25)),
            "median": float(np.median(ranks)),
            "mean": float(ranks.mean()),
            "p75": float(np.percentile(ranks, 75)),
            "max": int(ranks.max()),
            "meanActiveCols": float(np.mean([r["active"] for r in records])),
            "zeroConeFraction": zero_cone_total / float(n_queries * b_max),
            "meanConeNnz": cone_nnz_total / float(n_queries * b_max),
        },
        "poolCeiling": dict(zip(map(str, KS), pool_ceiling.tolist(), strict=True)),
        "baselineCheck": baseline_recalls,
        "arms": arms_summary,
        "decompositions": decompositions,
        "byCorpus": by_corpus,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trace", type=Path, required=True)
    parser.add_argument("--content", type=Path, required=True)
    parser.add_argument("--frozen", type=Path, required=True)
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
        init_worker(library, cats, BUDGETS)
        for i, job in enumerate(jobs, 1):
            out = run_store(job)
            store_outputs.append(out)
            if i % 10 == 0 or i == len(jobs):
                print(f"{i}/{len(jobs)} stores ({out['corpus']} {out['queries']}q in {out['seconds']:.1f}s)", flush=True)
    else:
        with ProcessPoolExecutor(
            max_workers=args.workers, initializer=init_worker, initargs=(library, cats, BUDGETS)
        ) as pool:
            for i, out in enumerate(pool.map(run_store, jobs, chunksize=1), 1):
                store_outputs.append(out)
                if i % 10 == 0 or i == len(jobs):
                    print(
                        f"{i}/{len(jobs)} stores ({out['corpus']} {out['queries']}q in {out['seconds']:.1f}s)",
                        flush=True,
                    )

    summary = aggregate_results(store_outputs, catalogue_names, BUDGETS)
    summary["elapsedSeconds"] = perf_counter() - started
    args.out.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {args.out} in {summary['elapsedSeconds']:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
