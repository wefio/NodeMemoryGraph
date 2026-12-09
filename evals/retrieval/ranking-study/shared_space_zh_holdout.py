"""One-shot zero-tuning Chinese hold-out evaluation (benchmark-2.2) for PR #222 Round 2."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import (
    CHAR_BUDGETS,
    MetricAccumulator,
    evaluate_order,
    iter_zh_stores,
    rank_descending,
    stage1_ceiling,
)
from pooling_and_tidf import binary_term_matrix
from qkv_factor_replay import character_selection
from residual_budget_selection import (
    budgeted_residual_selection,
    build_query_coverage,
    eval_subset,
    summarize_budget_acc,
)
from shared_property_space import (
    compute_addressing_pool_channels,
    compute_relation_and_interactions,
    extract_store_shared_properties,
    score_nested_ablation,
)

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\shared_space_study\exp_s4_zh_holdout.json"
)


def run_zh_holdout_shared_space() -> dict:
    """Strictly frozen one-shot evaluation on 628 Chinese hold-out queries (zero tuning)."""
    t0 = perf_counter()
    accs: dict[str, MetricAccumulator] = {}
    ceilings: list[dict[str, float]] = []
    timings: dict[str, list[float]] = {
        k: [] for k in ("extract_M_ms", "extract_Q_ms", "relation_R_ms", "cross_ms", "pooling_TIDF_ms", "scoring_ms", "sorting_ms")
    }
    rb_arms = ("A1_67__p90", "A7_family_balanced")
    rb_accs: dict[tuple[int, str], dict[str, list[dict[str, float]]]] = {
        (b, f"{arm}__{mode}"): {}
        for b in CHAR_BUDGETS
        for arm in rb_arms
        for mode in ("greedy_pack", "rubber_band_quad_l05")
    }

    for store in iter_zh_stores(include_qkv=True):
        corpus = store["corpus"]
        for item in store["items"]:
            row = item["row"]
            snap = item["snapshot"]
            content = item["content"]
            inv = item["inv"]
            gold = item["gold"]
            sizes = item["sizes_row"]
            values67 = item["values"]
            curves = item["curves"]
            bin_terms = binary_term_matrix(content, inv)

            sp = extract_store_shared_properties(snap, content, row)
            timings["extract_M_ms"].append(sp.extract_ms)

            rel = compute_relation_and_interactions(row, content, inv, sp)
            addr, rscores, atim = compute_addressing_pool_channels(content, inv, rel, sp)
            scores_map, stim = score_nested_ablation(values67, curves, rel, addr, rscores)

            for k, v in rel["timings_ms"].items():
                timings[k].append(v)
            timings["pooling_TIDF_ms"].append(atim["pooling_TIDF_ms"])
            timings["scoring_ms"].append(stim["scoring_ms"])

            prod_order = np.asarray(row["order"], dtype=np.int64)
            ceilings.append(stage1_ceiling(gold, prod_order, pool_limit=100))
            accs.setdefault("prod_order", MetricAccumulator()).add(corpus, evaluate_order(prod_order, gold, sizes, bin_terms))

            sort_el = []
            for arm_name, sc in scores_map.items():
                ts = perf_counter()
                ord_i = rank_descending(sc)
                sort_el.append((perf_counter() - ts) * 1000.0)
                accs.setdefault(arm_name, MetricAccumulator()).add(corpus, evaluate_order(ord_i, gold, sizes, bin_terms))
            timings["sorting_ms"].append(float(np.mean(sort_el)))

            # Independent rubber-band budget module check (kept strictly separate from ranking)
            cov, q_w = build_query_coverage(bin_terms, row["id"], content, sp.term_idf)
            lengths = np.asarray(bin_terms.sum(axis=1), dtype=np.float64).ravel()
            inter = (bin_terms @ bin_terms.T).toarray()
            jac_mat = inter / np.maximum(1.0, lengths[:, None] + lengths[None, :] - inter)
            np.fill_diagonal(jac_mat, 0.0)

            for arm in rb_arms:
                sc = scores_map[arm]
                ord_arm = rank_descending(sc)
                for b in CHAR_BUDGETS:
                    sel_g = character_selection(ord_arm, sizes, b)
                    rb_accs[b, f"{arm}__greedy_pack"].setdefault(corpus, []).append(eval_subset(sel_g, gold, sizes, bin_terms))
                    sel_rb = budgeted_residual_selection(
                        sc, cov, q_w, sizes, jac_mat, b, potential_kind="quadratic", lam=0.5
                    )
                    rb_accs[b, f"{arm}__rubber_band_quad_l05"].setdefault(corpus, []).append(
                        eval_subset(sel_rb, gold, sizes, bin_terms)
                    )

    total_gold = max(1.0, sum(c["goldCount"] for c in ceilings))
    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "protocol": "strictly_frozen_zero_tuning_one_shot_holdout",
        "ceilings": {
            "queries": len(ceilings),
            "goldTurns": int(total_gold),
            "fullCorpusRecallCeiling": float(sum(c["fullCeilingHits"] for c in ceilings) / total_gold),
            "stage1Pool100RecallCeiling": float(sum(c["poolCeilingHits"] for c in ceilings) / total_gold),
            "stage1Pool100AnyCeiling": float(np.mean([c["poolCeilingAny"] for c in ceilings])),
            "stage1Pool100AllCeiling": float(np.mean([c["poolCeilingAll"] for c in ceilings])),
            "stage1MissRate": float(1.0 - sum(c["poolCeilingHits"] for c in ceilings) / total_gold),
        },
        "arms": {name: acc.summarize() for name, acc in accs.items()},
        "independentRubberBandModule": {
            f"B{b}_{arm}": summarize_budget_acc(by_c)
            for (b, arm), by_c in rb_accs.items()
        },
        "timingsMsMean": {k: float(np.mean(v)) for k, v in timings.items()},
        "elapsedSec": perf_counter() - t0,
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


if __name__ == "__main__":
    out = run_zh_holdout_shared_space()
    print("Chinese hold-out done in", round(out["elapsedSec"], 1), "s")
