"""PR #223 Round 3 Suites R1 (2639 EN) & R2 (628 ZH repeated check): Remove -> Replace -> Add -> Combine -> Simplify."""
from __future__ import annotations

import os

for _env_k in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_env_k, "1")

import argparse
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import prod_anchors  # noqa: E402,F401
from brightness_graph_replay import store_parts
from common import CHAR_BUDGETS, iter_english_stores, iter_zh_stores
from prod_anchors import (
    PairedStatsAccumulator,
    evaluate_order_full,
    precompute_anchor_stats,
    production_scalar_anchor,
)
from replacement_ablation import run_all_replacement_experiments

OUT_DIR = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375\scratch\pr223_study"
)


def _eval_budget_subset(chosen: np.ndarray, gold: np.ndarray, sizes: np.ndarray, anchor_hits: float) -> dict[str, float]:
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
    suite_label: str = "R",
    progress_every: int = 200,
) -> dict:
    t_start = perf_counter()
    arm_recs: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    bud_recs: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    timings: dict[str, list[float]] = defaultdict(list)
    max_err = 0.0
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
            n_queries += 1

            features = np.asarray(row["features"], dtype=np.float64)
            curves = item["curves"]
            order_ref = np.asarray(row["order"], dtype=np.int64)
            components = np.asarray(row["components"], dtype=np.float64)
            coarse = np.asarray(row["coarse"], dtype=np.float64)

            anchor_info = production_scalar_anchor(features, curves, order_ref, components, coarse)
            prod_anc_stats = precompute_anchor_stats(order_ref, gold, sizes)

            res = run_all_replacement_experiments(item, c, p[0], anchor_info, sizes, tie_order)
            max_err = max(max_err, res["decompMaxErr"])
            timings["extractMs"].append(res["extractMs"])
            for tk, tv in res["timingsMs"].items():
                timings[tk].append(tv)

            orders = res["orders"]
            if np.array_equal(orders["P_exec"][: min(25, len(features))], order_ref[: min(25, len(features))]):
                exact_top25_ok += 1
            if np.array_equal(orders["P"], order_ref):
                exact_full_ok += 1

            for aname, aord in orders.items():
                if aname == "P_exec":
                    continue
                arm_recs[aname][corpus].append(
                    (store_idx, item_idx, evaluate_order_full(aord, gold, sizes, terms, anchor_stats=prod_anc_stats))
                )

            for b in CHAR_BUDGETS:
                bt = f"char{b}"
                anc_h = float(int(gold[res["budgets"][f"P_static/{bt}"]].any(axis=0).sum()))
                for bkey, chosen in res["budgets"].items():
                    if bkey.endswith(bt):
                        bud_recs[bkey][corpus].append((store_idx, item_idx, _eval_budget_subset(chosen, gold, sizes, anc_h)))

            if progress_every and (n_queries % progress_every == 0):
                print(f"  [{suite_label}|shard {shard_idx}/{num_shards}] {n_queries} queries in {perf_counter()-t_start:.1f}s", flush=True)

    return {
        "arm_recs": {k: dict(v) for k, v in arm_recs.items()},
        "bud_recs": {k: dict(v) for k, v in bud_recs.items()},
        "timings": dict(timings),
        "max_err": max_err,
        "exact_top25_ok": exact_top25_ok,
        "exact_full_ok": exact_full_ok,
        "n_queries": n_queries,
    }


def _run_en_worker(args: tuple[int, int]) -> dict:
    return _process_stores(
        iter_english_stores(),
        shard_idx=args[0],
        num_shards=args[1],
        suite_label="R1_en_2639",
        progress_every=150,
    )


def merge_and_finalize(shards: list[dict], suite_name: str, protocol_tag: str, elapsed_sec: float) -> dict:
    n_queries = sum(s["n_queries"] for s in shards)
    exact_top25_ok = sum(s["exact_top25_ok"] for s in shards)
    exact_full_ok = sum(s["exact_full_ok"] for s in shards)
    max_err = max(s["max_err"] for s in shards)
    assert exact_top25_ok == n_queries, f"Top25 parity failed: {exact_top25_ok}/{n_queries}"
    assert exact_full_ok == n_queries, f"Zero recovery failed: {exact_full_ok}/{n_queries}"

    arms_acc: dict[str, PairedStatsAccumulator] = defaultdict(PairedStatsAccumulator)
    arm_merged: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    bud_merged: dict[str, dict[str, list[tuple[int, int, dict[str, float]]]]] = defaultdict(lambda: defaultdict(list))
    timings: dict[str, list[float]] = defaultdict(list)

    for sh in shards:
        for ak, cd in sh["arm_recs"].items():
            for corp, rl in cd.items():
                arm_merged[ak][corp].extend(rl)
        for bk, cd in sh["bud_recs"].items():
            for corp, rl in cd.items():
                bud_merged[bk][corp].extend(rl)
        for tk, tl in sh["timings"].items():
            timings[tk].extend(tl)

    for ak, cd in arm_merged.items():
        acc = arms_acc[ak]
        for corp, rl in cd.items():
            for _, _, rec in sorted(rl, key=lambda x: (x[0], x[1])):
                acc.add(corp, rec)

    bud_summary = {}
    for bkey, by_corp in bud_merged.items():
        per_c = {cn: _reduce_budget([x[2] for x in sorted(rs, key=lambda t: (t[0], t[1]))]) for cn, rs in sorted(by_corp.items())}
        all_rs = [x[2] for rs in by_corp.values() for x in sorted(rs, key=lambda t: (t[0], t[1]))]
        micro_b = _reduce_budget(all_rs)
        macro_b = {m: float(np.mean([cv[m] for cv in per_c.values()])) for m, val in per_c[next(iter(per_c))].items() if m != "queries" and not isinstance(val, dict)}
        bud_summary[bkey] = {"macro": macro_b, "micro": micro_b}

    arms_out = {k: v.summarize() for k, v in arms_acc.items()}

    # Build automated diagnosis summary per replacement family
    families = (
        ("R1_Offset_vs_Context", "R1_Offset_vs_Context/Remove", "R1_Offset_vs_Context/Rep_1.00", "R1_Offset_vs_Context/Add"),
        ("R2_StaticCurve_vs_KCurves", "R2_StaticCurve_vs_KCurves/Remove_to_slot0", "R2_StaticCurve_vs_KCurves/Rep_1.00", "R2_StaticCurve_vs_KCurves/Add_LowRank"),
        ("R3_RankNorm_vs_LexFine", "R3_RankNorm_vs_LexFine/Remove", "R3_RankNorm_vs_LexFine/Rep_1.00", "R3_RankNorm_vs_LexFine/Add"),
        ("R4_TIDF_vs_CoarseFixed", "R4_TIDF_vs_CoarseFixed/Remove", "R4_TIDF_vs_CoarseFixed/Rep_1.00", "R4_TIDF_vs_CoarseFixed/Add"),
        ("R5_PoolA_vs_AllRerank", "R5_PoolA_vs_AllRerank/Remove", "R5_PoolA_vs_AllRerank/Rep_1.00", "R5_PoolA_vs_AllRerank/Add"),
        ("R6_Bidir_vs_QueryRerank", "R6_Bidir_vs_QueryRerank/Remove", "R6_Bidir_vs_QueryRerank/Rep_1.00", "R6_Bidir_vs_QueryRerank/Add"),
    )
    p_r20 = arms_out["P"]["macro"]["R@20"]
    diag = {}
    for fname, rem_k, rep_k, add_k in families:
        rem_r = arms_out[rem_k]["macro"]["R@20"]
        rep_r = arms_out[rep_k]["macro"]["R@20"]
        add_r = arms_out[add_k]["macro"]["R@20"]
        tau_curve = {
            k.split("/")[-1]: arms_out[k]["macro"]["R@20"]
            for k in sorted(arms_out)
            if k.startswith(fname + "/Rep_")
        }
        diag[fname] = {
            "P_R@20": p_r20,
            "oldContribution_P_minus_Rem": p_r20 - rem_r,
            "removeR@20": rem_r,
            "replace100R@20": rep_r,
            "replaceDeltaVsP": rep_r - p_r20,
            "addR@20": add_r,
            "addDeltaVsP": add_r - p_r20,
            "continuousTauCurve": tau_curve,
        }

    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": suite_name,
        "protocolTag": protocol_tag,
        "queries": n_queries,
        "verification": {
            "exactTop25Parity": f"{exact_top25_ok}/{n_queries}",
            "zeroRecovery": f"{exact_full_ok}/{n_queries}",
            "internal14to5MaxAbsErr": max_err,
        },
        "familyDiagnostics": diag,
        "arms": arms_out,
        "budgets": bud_summary,
        "timingsMs": {k: _pct(v) for k, v in timings.items()},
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
        res1 = merge_and_finalize(shards, "R1_full_english_2639", "FULL_ENGLISH_EVALUATION", perf_counter() - t0)
        (OUT_DIR / "suite_r1.json").write_bytes((json.dumps(res1, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite R1] {res1['queries']} queries done in {res1['elapsedSec']:.1f}s")

    if args.suite in ("2", "all"):
        t0 = perf_counter()
        sh2 = _process_stores(iter_zh_stores(), shard_idx=0, num_shards=1, suite_label="R2_zh_628", progress_every=150)
        res2 = merge_and_finalize([sh2], "R2_zh_628_repeated_check", "REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST", perf_counter() - t0)
        (OUT_DIR / "suite_r2.json").write_bytes((json.dumps(res2, indent=2) + "\n").encode("utf-8"))
        print(f"[Suite R2] {res2['queries']} queries done in {res2['elapsedSec']:.1f}s")


if __name__ == "__main__":
    main()
