"""PR #223 Round 2 Suites C1 (2639 EN) & C2 (628 ZH repeated check): Lightweight P+O+B+L+R + Length-Aware Budget."""
from __future__ import annotations

import os

for _env_k in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_env_k, "1")

import argparse
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from itertools import combinations
import json
from pathlib import Path
import sys
from time import perf_counter
import tracemalloc

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import prod_anchors  # noqa: E402,F401
from brightness_graph_replay import store_parts
from common import CHAR_BUDGETS, iter_english_stores, iter_zh_stores
from lightweight_combo import (
    ALL_SUBSETS,
    OPS,
    extract_lightweight_signals,
    score_and_order_subset,
    select_length_aware_budget,
    subset_label,
)
from prod_anchors import (
    PairedStatsAccumulator,
    evaluate_order_full,
    precompute_anchor_stats,
    production_scalar_anchor,
)

OUT_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375\scratch\pr223_study"
)

BUDGET_SPECS: tuple[tuple[str, dict], ...] = (
    ("static_pack", {"mode": "static_pack"}),
    ("len_p025", {"mode": "len_power", "beta": 0.25}),
    ("len_p050", {"mode": "len_power", "beta": 0.50}),
    ("len_p075", {"mode": "len_power", "beta": 0.75}),
    ("len_p100", {"mode": "len_power", "beta": 1.00}),
    ("head3_p050", {"mode": "head_then_density", "beta": 0.50, "head_protect": 3}),
    ("head3_p100", {"mode": "head_then_density", "beta": 1.00, "head_protect": 3}),
    ("head5_p050", {"mode": "head_then_density", "beta": 0.50, "head_protect": 5}),
    ("scalar_rb_stop", {"mode": "scalar_rb_stop", "lam": 0.5}),
    ("scalar_rb_backfill", {"mode": "scalar_rb_backfill", "lam": 0.5}),
)


def _eval_budget_subset(chosen: np.ndarray, gold: np.ndarray, sizes: np.ndarray, terms, anchor_hits: float) -> dict[str, float]:
    n_gold = max(1, gold.shape[1])
    cov = int(gold[chosen].any(axis=0).sum()) if len(chosen) else 0
    return {
        "goldCount": float(n_gold),
        "hits": float(cov),
        "any": float(cov >= 1),
        "all": float(cov == n_gold),
        "count": float(len(chosen)),
        "used": float(sizes[chosen].sum()) if len(chosen) else 0.0,
        "deltaRecall": float((cov - anchor_hits) / n_gold),
    }


def _reduce_budget(recs: list[dict[str, float]]) -> dict:
    total_gold = max(1.0, sum(r["goldCount"] for r in recs))
    n_q = len(recs)
    return {
        "queries": n_q,
        "recall": float(sum(r["hits"] for r in recs) / total_gold),
        "anyHit": float(sum(r["any"] for r in recs) / n_q),
        "allHit": float(sum(r["all"] for r in recs) / n_q),
        "meanCount": float(np.mean([r["count"] for r in recs])),
        "meanUsedChars": float(np.mean([r["used"] for r in recs])),
        "ciDeltaVsStatic": prod_anchors.paired_bootstrap_ci(np.array([r["deltaRecall"] for r in recs])),
    }


def _pct(vals: list[float]) -> dict[str, float]:
    if not vals:
        return {"p50": 0.0, "p95": 0.0, "p99": 0.0}
    a = np.asarray(vals, dtype=np.float64)
    return {
        "p50": float(np.percentile(a, 50)),
        "p95": float(np.percentile(a, 95)),
        "p99": float(np.percentile(a, 99)),
    }


def _process_stores(
    stores_iter,
    *,
    shard_idx: int = 0,
    num_shards: int = 1,
    suite_label: str = "C",
    progress_every: int = 200,
) -> dict:
    t_start = perf_counter()
    arm_recs: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    budget_recs: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    op_timings_ms: dict[str, list[float]] = defaultdict(list)
    peak_kib: list[float] = []
    pairwise_rows: dict[str, list[dict[str, float]]] = defaultdict(list)
    loo_rows: dict[str, list[float]] = defaultdict(list)
    exact_top25_ok = 0
    exact_full_ok = 0
    n_queries = 0

    for store_idx, store in enumerate(stores_iter):
        if num_shards > 1 and (store_idx % num_shards) != shard_idx:
            continue
        content, corpus = store["content"], store["corpus"]
        parts = None if content is None else store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item_idx, item in enumerate(store["items"]):
            c = content if parts is not None else item["content"]
            p = parts if parts is not None else store_parts(item["snapshot"], c, item["row"])
            row, inv, ids = item["row"], item["inv"], item["ids"]
            gold, sizes = item["gold"], item["sizes_row"]
            terms = p[1][inv]
            tie_order = np.argsort(ids)
            n = len(inv)
            n_g = max(1, gold.shape[1])
            n_queries += 1

            features = np.asarray(row["features"], dtype=np.float64)
            curves = item["curves"]
            order_ref = np.asarray(row["order"], dtype=np.int64)
            components = np.asarray(row["components"], dtype=np.float64)
            coarse = np.asarray(row["coarse"], dtype=np.float64)

            # Verify literal k-sensitive Top-25 parity
            head_k = min(25, n)
            used_chk = np.zeros(n, dtype=bool)
            head_seq = np.empty(head_k, dtype=np.int64)
            for kk in range(head_k):
                sc_k = features @ curves[kk]
                cand_k = np.flatnonzero(~used_chk)
                w_k = int(cand_k[np.lexsort((np.argsort(order_ref)[cand_k], -sc_k[cand_k]))[0]])
                used_chk[w_k] = True
                head_seq[kk] = w_k
            if np.array_equal(head_seq, order_ref[:head_k]):
                exact_top25_ok += 1

            anchor_info = production_scalar_anchor(features, curves, order_ref, components, coarse)
            prod_anc_stats = precompute_anchor_stats(order_ref, gold, sizes)

            # Extract 4 lightweight signals strictly without K-expansion, projections, or OED
            do_mem = (n_queries % 5 == 1)
            if do_mem:
                tracemalloc.start()
            t_pipe = perf_counter()
            ext = extract_lightweight_signals(item, c, p[0], anchor_info, track_stats=False)
            signals = ext["signals"]
            for op_k, ms_val in ext["opMs"].items():
                op_timings_ms[f"extract/{op_k}"].append(ms_val)
            op_timings_ms["extract/total"].append(ext["extractMs"])

            # 1. All 2^4 = 16 factorial subsets at alpha = 0.15
            subset_r20: dict[tuple[str, ...], float] = {}
            subset_orders: dict[tuple[str, ...], tuple[np.ndarray, np.ndarray]] = {}
            for sub in ALL_SUBSETS:
                lbl = subset_label(sub)
                t_c = perf_counter()
                s_sub, ord_sub = score_and_order_subset(signals, sub, anchor_info, order_ref, tie_order, alpha=0.15, mode="mean_z")
                if sub == OPS:
                    op_timings_ms["combine_order/OBLR"].append((perf_counter() - t_c) * 1000.0)
                if not sub and np.array_equal(ord_sub, order_ref):
                    exact_full_ok += 1
                arm_recs[lbl][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(ord_sub, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )
                subset_orders[sub] = (s_sub, ord_sub)
                subset_r20[sub] = int(gold[ord_sub[:20]].any(axis=0).sum()) / n_g

            # 2. Amplitude & orth_z sensitivity on P+O+B+L+R
            for a_val in (0.05, 0.10, 0.25):
                _, ord_a = score_and_order_subset(signals, OPS, anchor_info, order_ref, tie_order, alpha=a_val, mode="mean_z")
                arm_recs[f"OBLR_alpha={a_val:.2f}"][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(ord_a, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )
            _, ord_orth = score_and_order_subset(signals, OPS, anchor_info, order_ref, tie_order, alpha=0.15, mode="orth_z")
            arm_recs["OBLR_orth_alpha=0.15"][corpus].append(
                (store_idx, item_idx, evaluate_order_full(ord_orth, gold, sizes, terms, anchor_stats=prod_anc_stats))
            )

            # 3. Leave-one-out marginals & all 6 pairwise synergies I(X, Y)
            r_p = subset_r20[()]
            r_all = subset_r20[OPS]
            for op in OPS:
                sub_loo = tuple(x for x in OPS if x != op)
                loo_rows[op].append(r_all - subset_r20[sub_loo])
            for op_x, op_y in combinations(OPS, 2):
                rx = subset_r20[(op_x,)]
                ry = subset_r20[(op_y,)]
                rxy = subset_r20[(op_x, op_y)]
                pairwise_rows[f"{op_x}+{op_y}"].append({"P": r_p, "X": rx, "Y": ry, "XY": rxy, "I": rxy - rx - ry + r_p})

            # 4. Length-aware budget selection on P and P+O+B+L+R (plus top best 2/3-op candidate)
            s_oblr, ord_oblr = subset_orders[OPS]
            s_p, ord_p = subset_orders[()]
            for budget in CHAR_BUDGETS:
                b_tag = f"char{budget}"
                static_p = select_length_aware_budget(s_p, ord_p, sizes, budget, mode="static_pack")
                anchor_hits = float(int(gold[static_p].any(axis=0).sum())) if len(static_p) else 0.0
                for rank_lbl, r_scores, r_order in (("P", s_p, ord_p), ("OBLR", s_oblr, ord_oblr)):
                    for spec_name, kwargs in BUDGET_SPECS:
                        tb = perf_counter()
                        chosen = select_length_aware_budget(r_scores, r_order, sizes, budget, **kwargs)
                        if rank_lbl == "OBLR" and spec_name == "len_p050" and budget == 4096:
                            op_timings_ms["budget/len_p050"].append((perf_counter() - tb) * 1000.0)
                        budget_recs[f"{rank_lbl}_{spec_name}/{b_tag}"][corpus].append(
                            (store_idx, item_idx, _eval_budget_subset(chosen, gold, sizes, terms, anchor_hits))
                        )
            pipe_ms = (perf_counter() - t_pipe) * 1000.0
            op_timings_ms["pipeline/OBLR_plus_len"].append(
                ext["extractMs"] + op_timings_ms["combine_order/OBLR"][-1] + op_timings_ms["budget/len_p050"][-1]
            )
            op_timings_ms["pipeline/all_16_plus_budgets"].append(pipe_ms)
            if do_mem:
                _, pk = tracemalloc.get_traced_memory()
                tracemalloc.stop()
                peak_kib.append(pk / 1024.0)

            if progress_every and (n_queries % progress_every == 0):
                print(f"  [{suite_label}|shard {shard_idx}/{num_shards}] {n_queries} queries in {perf_counter()-t_start:.1f}s", flush=True)

    return {
        "arm_recs": {k: dict(v) for k, v in arm_recs.items()},
        "budget_recs": {k: dict(v) for k, v in budget_recs.items()},
        "op_timings_ms": dict(op_timings_ms),
        "peak_kib": peak_kib,
        "pairwise_rows": dict(pairwise_rows),
        "loo_rows": dict(loo_rows),
        "exact_top25_ok": exact_top25_ok,
        "exact_full_ok": exact_full_ok,
        "n_queries": n_queries,
    }


def _run_en_worker(args: tuple[int, int]) -> dict:
    shard_idx, num_shards = args
    return _process_stores(
        iter_english_stores(),
        shard_idx=shard_idx,
        num_shards=num_shards,
        suite_label="C1_en_2639",
        progress_every=150,
    )


def merge_and_finalize(shards: list[dict], suite_name: str, protocol_tag: str, elapsed_sec: float) -> dict:
    n_queries = sum(s["n_queries"] for s in shards)
    exact_top25_ok = sum(s["exact_top25_ok"] for s in shards)
    exact_full_ok = sum(s["exact_full_ok"] for s in shards)
    assert exact_top25_ok == n_queries, f"Top25 parity failed: {exact_top25_ok}/{n_queries}"
    assert exact_full_ok == n_queries, f"Zero-enhancement recovery failed: {exact_full_ok}/{n_queries}"

    arms_acc: dict[str, PairedStatsAccumulator] = defaultdict(PairedStatsAccumulator)
    arm_merged: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    bud_merged: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    op_timings: dict[str, list[float]] = defaultdict(list)
    peak_kib: list[float] = []
    pairwise: dict[str, list[dict[str, float]]] = defaultdict(list)
    loo: dict[str, list[float]] = defaultdict(list)

    for sh in shards:
        for ak, cd in sh["arm_recs"].items():
            for corp, rl in cd.items():
                arm_merged[ak][corp].extend(rl)
        for bk, cd in sh["budget_recs"].items():
            for corp, rl in cd.items():
                bud_merged[bk][corp].extend(rl)
        for tk, tl in sh["op_timings_ms"].items():
            op_timings[tk].extend(tl)
        peak_kib.extend(sh["peak_kib"])
        for pk, pl in sh["pairwise_rows"].items():
            pairwise[pk].extend(pl)
        for lk, ll in sh["loo_rows"].items():
            loo[lk].extend(ll)

    for ak, cd in arm_merged.items():
        acc = arms_acc[ak]
        for corp, rl in cd.items():
            for _, _, rec in sorted(rl, key=lambda x: (x[0], x[1])):
                acc.add(corp, rec)

    budget_summary = {}
    for bkey, by_corp in bud_merged.items():
        per_c = {cn: _reduce_budget([x[2] for x in sorted(rs, key=lambda t: (t[0], t[1]))]) for cn, rs in sorted(by_corp.items())}
        all_rs = [x[2] for rs in by_corp.values() for x in sorted(rs, key=lambda t: (t[0], t[1]))]
        micro_b = _reduce_budget(all_rs)
        macro_b = {}
        first_c = per_c[next(iter(per_c))]
        for m, val in first_c.items():
            if m == "queries" or isinstance(val, dict):
                continue
            macro_b[m] = float(np.mean([cv[m] for cv in per_c.values()]))
        budget_summary[bkey] = {"macro": macro_b, "micro": micro_b}

    pairwise_summary = {
        pk: {k: float(np.mean([r[k] for r in rs])) for k in ("P", "X", "Y", "XY", "I")}
        for pk, rs in pairwise.items()
    }
    loo_summary = {
        op: {
            "meanDeltaR@20": float(np.mean(vals)),
            "ciDelta": prod_anchors.paired_bootstrap_ci(np.asarray(vals, dtype=np.float64)),
        }
        for op, vals in loo.items()
    }

    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": n_queries,
        "productionAnchorVerification": {
            "exactTop25Parity": f"{exact_top25_ok}/{n_queries}",
            "zeroEnhancementExactRecovery": f"{exact_full_ok}/{n_queries}",
        },
        "arms": {k: v.summarize() for k, v in arms_acc.items()},
        "leaveOneOutOnOBLR": loo_summary,
        "pairwiseInteractions": pairwise_summary,
        "lengthAwareBudgets": budget_summary,
        "timingsMs": {k: _pct(v) for k, v in op_timings.items()},
        "peakMemKiBMean": float(np.mean(peak_kib)) if peak_kib else 0.0,
        "elapsedSec": float(elapsed_sec),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", choices=("1", "2", "all"), required=True)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    if args.suite in ("1", "all"):
        t0 = perf_counter()
        if args.workers > 1:
            with ProcessPoolExecutor(max_workers=args.workers) as pool:
                shards = list(pool.map(_run_en_worker, [(k, args.workers) for k in range(args.workers)]))
        else:
            shards = [_run_en_worker((0, 1))]
        res1 = merge_and_finalize(shards, "C1_full_english_2639", "FULL_ENGLISH_EVALUATION", perf_counter() - t0)
        (OUT_DIR / "suite_c1.json").write_bytes((json.dumps(res1, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite C1] {res1['queries']} queries done in {res1['elapsedSec']:.1f}s")

    if args.suite in ("2", "all"):
        t0 = perf_counter()
        sh2 = _process_stores(iter_zh_stores(), shard_idx=0, num_shards=1, suite_label="C2_zh_628", progress_every=150)
        res2 = merge_and_finalize([sh2], "C2_zh_628_repeated_check", "REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST", perf_counter() - t0)
        (OUT_DIR / "suite_c2.json").write_bytes((json.dumps(res2, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite C2] {res2['queries']} queries done in {res2['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
