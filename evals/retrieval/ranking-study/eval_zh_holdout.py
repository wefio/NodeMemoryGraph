"""Zero-tuning one-shot Chinese hold-out verification on chat-memory-benchmark-2.2."""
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

from common import CHAR_BUDGETS, MetricAccumulator, evaluate_order, iter_zh_stores, rank_descending
from pooling_and_tidf import binary_term_matrix, score_variants
from property_factorization import extract_store_memory_matrix
from qkv_factor_replay import character_selection
from residual_budget_selection import (
    batch_tensor_budget_selection,
    budgeted_residual_selection,
    build_query_coverage,
    dynamic_residual_order,
    eval_subset,
    summarize_budget_acc,
)

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\ranking_study\exp7_zh_holdout.json"
)


def zh_query_vector(row: dict, content, term_idf: np.ndarray, rare_thresh: float) -> np.ndarray:
    """Build Q_q from query temporal & term-IDF fields available in bench22_full.jsonl (zero tuning)."""
    tq = row["temporal"]["query"]
    has_temp = 1.0 if tq is not None else 0.0
    kind = tq.get("kind", "") if tq is not None else ""
    bounded = 1.0 if kind == "bounded" else 0.0
    open_before = 1.0 if kind in ("before", "until") else 0.0
    open_after = 1.0 if kind in ("after", "since") else 0.0
    span_log = 0.0
    if tq is not None and "interval" in tq and len(tq["interval"]) == 2:
        a, b = tq["interval"]
        if a is not None and b is not None:
            span_log = float(np.log1p(max(0, b - a)))

    raw_ids = np.asarray(content.queries[row["id"]], dtype=np.int64)
    present = raw_ids[raw_ids >= 0]
    oov = int(np.sum(raw_ids < 0))
    if len(present) > 0:
        q_idfs = term_idf[present]
        mean_idf = float(q_idfs.mean())
        max_idf = float(q_idfs.max())
        rare_frac = float(np.mean(q_idfs >= rare_thresh))
    else:
        mean_idf = max_idf = rare_frac = 0.0

    return np.array(
        [
            0.0,
            0.0,
            0.0,
            has_temp,
            0.0,
            0.0,
            0.0,
            has_temp,
            bounded,
            open_before,
            open_after,
            span_log,
            np.log1p(len(present)),
            np.log1p(oov),
            mean_idf,
            max_idf,
            rare_frac,
        ],
        dtype=np.float64,
    )


def run_zh_holdout() -> dict:
    """Evaluate strictly frozen English-selected operators on 628 Chinese hold-out queries."""
    started = perf_counter()
    accs: dict[str, MetricAccumulator] = {}
    budget_accs: dict[tuple[int, str], dict[str, list[dict[str, float]]]] = {}
    for b in CHAR_BUDGETS:
        for arm in (
            "static_prod_pack",
            "static_p90_pack",
            "p90_band_quad_l05",
            "p90_band_log_l05",
            "p90_band_pwl_l05",
            "p90_batch_fast_l05",
            "prod_band_quad_l05",
            "prod_band_log_l05",
        ):
            budget_accs[b, arm] = {}

    for store in iter_zh_stores(include_qkv=True):
        corpus = store["corpus"]
        for item in store["items"]:
            row = item["row"]
            snap = item["snapshot"]
            content = item["content"]
            inv = item["inv"]
            sizes = item["sizes_row"]
            gold = item["gold"]
            values67 = item["values"]
            curves = item["curves"]

            n_mem = len(snap["ordinal"])
            term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
            rare_thresh = float(np.median(term_idf[content.df > 0])) if np.any(content.df > 0) else 0.0
            m_mat = extract_store_memory_matrix(snap, content, term_idf, rare_thresh, row)
            m_row = m_mat[inv]

            turn_store = content.relations["turn"].toarray()
            np.fill_diagonal(turn_store, 0.0)
            turn_adj = (turn_store > 0).astype(np.float64)[np.ix_(inv, inv)]

            bin_terms = binary_term_matrix(content, inv)
            lengths = np.asarray(bin_terms.sum(axis=1), dtype=np.float64).ravel()
            inter = (bin_terms @ bin_terms.T).toarray()
            denom = np.maximum(1.0, lengths[:, None] + lengths[None, :] - inter)
            jac_mat = inter / denom
            np.fill_diagonal(jac_mat, 0.0)

            prod_order = np.asarray(row["order"], dtype=np.int64)
            prod_score = np.empty(len(prod_order), dtype=np.float64)
            prod_score[prod_order] = np.arange(len(prod_order), 0, -1, dtype=np.float64)

            q_vec = zh_query_vector(row, content, term_idf, rare_thresh)
            turn_row = content.relations["turn"][np.ix_(inv, inv)]
            scores_v, timings = score_variants(values67, curves, q_vec, m_row, turn_row, pool_idx=None)

            # Strictly frozen English-selected operators + diagnostic arms
            p90_sc = scores_v["pool_p90_excess_58"]
            sa_norm = (scores_v["route_a_only"] - scores_v["route_a_only"].mean()) / max(1e-6, scores_v["route_a_only"].std())
            p90_norm = (p90_sc - p90_sc.mean()) / max(1e-6, p90_sc.std())

            eval_map = {
                "prod_order": (prod_order, 0.0),
                "static_default_58": (rank_descending(scores_v["static_default_58"]), timings["pool_and_tidf_58_ms"]),
                "route_a_only": (rank_descending(scores_v["route_a_only"]), timings["routeA_ms"]),
                "pool_max_u_58": (rank_descending(scores_v["pool_max_u_58"]), timings["pool_and_tidf_58_ms"]),
                "pool_max_u_67": (rank_descending(scores_v["pool_max_u_67"]), timings["pool_and_tidf_67_ms"]),
                "pool_p90_excess_58": (rank_descending(p90_sc), timings["pool_and_tidf_58_ms"]),
                "pool_p90_excess_67": (rank_descending(scores_v["pool_p90_excess_67"]), timings["pool_and_tidf_67_ms"]),
                "pool_effcount_58": (rank_descending(scores_v["pool_effcount_58"]), timings["pool_and_tidf_58_ms"]),
                "tidf_cont_58": (rank_descending(scores_v["tidf_cont_58"]), timings["pool_and_tidf_58_ms"]),
                "tidf_dedup_58": (rank_descending(scores_v["tidf_dedup_58"]), timings["pool_and_tidf_58_ms"]),
                "route_a_plus_p90_58": (rank_descending(p90_norm + 0.15 * sa_norm), timings["pool_and_tidf_58_ms"] + timings["routeA_ms"]),
            }

            cov, q_w = build_query_coverage(bin_terms, row["id"], content, term_idf)

            t_r = perf_counter()
            ord_res_p90 = dynamic_residual_order(p90_sc, cov, q_w, turn_adj, jac_mat, limit=50)
            dt_res_p90 = (perf_counter() - t_r) * 1000.0
            eval_map["res_red_cont_p90_58"] = (ord_res_p90, timings["pool_and_tidf_58_ms"] + dt_res_p90)

            t_rp = perf_counter()
            ord_res_prod = dynamic_residual_order(prod_score, cov, q_w, turn_adj, jac_mat, limit=50)
            dt_res_prod = (perf_counter() - t_rp) * 1000.0
            eval_map["res_red_cont_prod"] = (ord_res_prod, dt_res_prod)

            for name, (ord_s, ms) in eval_map.items():
                if name not in accs:
                    accs[name] = MetricAccumulator()
                rec = evaluate_order(ord_s, gold, sizes, bin_terms)
                rec["ms"] = ms
                accs[name].add(corpus, rec)

            ord_p90 = eval_map["pool_p90_excess_58"][0]
            for b in CHAR_BUDGETS:
                for label, ch, ms in (
                    ("static_prod_pack", character_selection(prod_order, sizes, b), 0.0),
                    ("static_p90_pack", character_selection(ord_p90, sizes, b), 0.0),
                ):
                    rb = eval_subset(ch, gold, sizes, bin_terms)
                    rb["ms"] = ms
                    budget_accs[b, label].setdefault(corpus, []).append(rb)
                for prefix, base_sc in (("p90", p90_sc), ("prod", prod_score)):
                    kinds = (("quad", "quadratic"), ("log", "log_barrier"), ("pwl", "piecewise_linear")) if prefix == "p90" else (("quad", "quadratic"), ("log", "log_barrier"))
                    for tag, kind in kinds:
                        tb = perf_counter()
                        ch = budgeted_residual_selection(base_sc, cov, q_w, sizes, jac_mat, b, potential_kind=kind, lam=0.5)
                        ms = (perf_counter() - tb) * 1000.0
                        rb = eval_subset(ch, gold, sizes, bin_terms)
                        rb["ms"] = ms
                        budget_accs[b, f"{prefix}_band_{tag}_l05"].setdefault(corpus, []).append(rb)
                tf = perf_counter()
                ch_f = batch_tensor_budget_selection(p90_sc, cov, q_w, sizes, b, lam=0.5)
                rb_f = eval_subset(ch_f, gold, sizes, bin_terms)
                rb_f["ms"] = (perf_counter() - tf) * 1000.0
                budget_accs[b, "p90_batch_fast_l05"].setdefault(corpus, []).append(rb_f)

    out = {
        "runAt": datetime.now(timezone.utc).isoformat(),
        "elapsedSeconds": perf_counter() - started,
        "holdoutVariants": {k: acc.summarize() for k, acc in accs.items()},
        "holdoutBudgets": {
            f"B{b}": {arm: summarize_budget_acc(by_c) for (bb, arm), by_c in budget_accs.items() if bb == b}
            for b in CHAR_BUDGETS
        },
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return out


if __name__ == "__main__":
    res = run_zh_holdout()
    print(f"ZH holdout done in {res['elapsedSeconds']:.1f}s")
    for k, s in res["holdoutVariants"].items():
        m = s["macro"]
        mi = s["micro"]
        print(f"  {k:24s} macroR@5/20={m['R@5']:.4f}/{m['R@20']:.4f} microR@20={mi['R@20']:.4f} char4k/16k={m['char4096']:.4f}/{m['char16000']:.4f} All@20={m['All@20']:.4f} red20={m.get('redundancy@20',0):.4f}")
    for bk, arms in res["holdoutBudgets"].items():
        print(f"=== ZH Budget {bk} ===")
        for arm, s in arms.items():
            m = s["macro"]
            print(f"  {arm:20s} recall={m['recall']:.4f} all={m['allHit']:.4f} cnt={m['meanCount']:.2f} used={m['meanUsed']:.0f} red={m['redundancy']:.4f} p50={m['msP50']:.2f}ms")
