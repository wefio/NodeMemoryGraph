"""Matched #222 replay of order-derived and query-derived innovation readouts."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
from functools import lru_cache
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from common import (EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator, evaluate_order,
                    iter_english_stores, iter_zh_stores, rank_descending)
from adaptive_qkv import Rules, readout
from adaptive_qkv_replay import qkv_context
from brightness_graph_replay import store_parts
from geometry import digest
from inherited_qkv import inherited_observation, local_expand, projected_correction
from query_innovation import evidence_turnover, property_fit
from residual_budget_selection import build_query_coverage


K = 20
SCALES = (-2., -1., -.5, -.25, 0., .25, .5, 1., 2.)
DIRECT = ("queryCoverage", "propertyFit")
PROJECTIONS = ("oldTop20", *DIRECT)


def scale_hits(old, correction, ids, gold0):
    """Generate the entire fixed coefficient menu before grading any outcome."""
    scores = old[:, None] + correction[:, None] * np.array(SCALES)
    order = ids[np.argsort(-scores[ids], axis=0, kind="stable")[:K]]
    return gold0[order].any(axis=0).sum(axis=1)


def evaluate_item(item, store, c, parts):
    raw, row, ids, inv, gold, sizes = (item[k] for k in ("values", "row", "ids", "inv", "gold", "sizes_row"))
    props, all_terms, idf = parts
    terms = all_terms[inv]
    start = perf_counter()
    coverage, q_w = build_query_coverage(terms, row["id"], c, idf)
    program, executor, observe = qkv_context(store, item, c, props)
    executor.shared = lru_cache(maxsize=1)(executor.shared)
    rules = Rules(program)
    t0 = perf_counter()
    directions = observe(raw)
    u, _, _ = readout(raw)
    utility = np.maximum(0., u - np.percentile(u, 90, axis=0)).mean(axis=1)
    state = inherited_observation(raw, directions, ids, utility)
    observer_ms = (perf_counter() - t0) * 1000
    _, _, innovation, _, info = local_expand(raw, rules, executor, directions, observer_ms, "innovation",
                                              skip_known_span=True)
    old = state.scores[:, state.selected]
    signals = {"oldTop20": state.hits[:, state.selected].astype(float),
               "queryCoverage": coverage @ q_w, "propertyFit": property_fit(executor.shared())}
    corrections, costs = {}, {}
    for name in PROJECTIONS:
        t0 = perf_counter()
        corrections[name] = projected_correction(old[:, None], signals[name][:, None], innovation)[:, 0]
        costs[name] = (perf_counter() - t0) * 1000
    scores = {"inherit": old, **{k + "/direct": signals[k] for k in DIRECT},
              **{k + "/projected": old + v for k, v in corrections.items()}}
    ranks = {name: rank_descending(score, np.argsort(ids)) for name, score in scores.items()}
    rank_ms = (perf_counter() - start) * 1000
    ranks["production"] = np.asarray(row["order"])
    # Ranking, allocation and correction take no evidence labels as input.
    grades = {name: evaluate_order(order, gold, sizes, terms) for name, order in ranks.items()}
    transitions = {name: evidence_turnover(ranks["inherit"], order, gold, K) for name, order in ranks.items()}
    grids = {name: scale_hits(old, delta, ids, gold).tolist() for name, delta in corrections.items()}
    info.update(rankSuiteMs=rank_ms, observerMs=observer_ms, matrixBytes=innovation.nbytes)
    before = np.linalg.norm(old)
    diagnostics = {}
    for name, delta in corrections.items():
        size = np.linalg.norm(delta)
        z = signals[name] - signals[name].mean()
        diagnostics[name] = {
            "correctionRatio": float(size / max(1e-12, before)),
            "targetEnergyFraction": float(np.linalg.norm(innovation.T @ z) ** 2 / max(1e-12, np.dot(z, z))),
            "oldScoreCosine": float(np.dot(old, delta) / max(1e-12, before * size)),
            "projectionMs": costs[name],
        }
    return grades, transitions, grids, diagnostics, info


def average_by_corpus(groups):
    all_caps = [(gold, hits) for rows in groups.values() for gold, hits in rows]
    results = {}
    for k, scale in enumerate(SCALES):
        results[str(scale)] = float(np.mean([sum(h[k] for _, h in rows) / sum(g for g, _ in rows)
                                             for rows in groups.values()]))
    best = float(np.mean([sum(max(h) for _, h in rows) / sum(g for g, _ in rows) for rows in groups.values()]))
    return {"fixedR20": results, "perQueryBestR20": best,
            "improvedQuestions": sum(max(h) > h[SCALES.index(0.)] for _, h in all_caps)}


def turnover_summary(rows):
    summed = {k: sum(row[k] for row in rows) for k in rows[0]}
    return {**summed, "changedQueries": sum(r["enteredCandidates"] > 0 for r in rows),
            "improvedQueries": sum(r["netLabels"] > 0 for r in rows),
            "degradedQueries": sum(r["netLabels"] < 0 for r in rows)}


def run(stores, limit):
    acc = defaultdict(MetricAccumulator)
    moves = defaultdict(list)
    grids = defaultdict(lambda: defaultdict(list))
    measured = defaultdict(list)
    work = []
    n = 0
    for store in stores:
        c = store["content"]
        if c is not None:
            parts = store_parts(store["snapshot"], c, store["items"][0]["row"])
        for item in store["items"]:
            if c is None:
                contents = item["content"]
                p = store_parts(item["snapshot"], contents, item["row"])
            else:
                contents, p = c, parts
            corpus = store["corpus"]
            scores, changes, grid, condition, info = evaluate_item(item, store, contents, p)
            for k, result in scores.items():
                acc[k].add(corpus, result)
                moves[k].append(changes[k])
            for k, observed in grid.items():
                grids[k][corpus].append((item["gold"].shape[1], observed))
                measured[k].append(condition[k])
            work.append(info)
            n += 1
            if n % 300 == 0:
                print(n, flush=True)
            if n == limit:
                break
        if n == limit:
            break
    assert n
    return {"queries": n, "arms": {k: v.summarize() for k, v in acc.items()},
            "turnover": {name: turnover_summary(rows) for name, rows in moves.items()},
            "scaleAudit": {name: average_by_corpus(groups) for name, groups in grids.items()},
            "projectionP50P95": {name: {k: np.percentile([r[k] for r in rows], [50, 95]).tolist()
                                        for k in rows[0]} for name, rows in measured.items()},
            "orthogonalityMax": {name: max(abs(row["oldScoreCosine"]) for row in rows)
                                 for name, rows in measured.items()},
            "workP50P95": {k: np.percentile([r[k] for r in work], [50, 95]).tolist()
                           for k in ("rankSuiteMs", "observerMs", "expansionMs", "retained", "matrixBytes")},
            "familyRoots": {k: sum(r["familyRoots"].get(k, 0) for r in work)
                            for k in set().union(*(r["familyRoots"] for r in work))}}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    for k, v in (("en-trace", EN_TRACE), ("en-frozen", EN_FROZEN), ("en-content", EN_CONTENT), ("zh-trace", ZH_TRACE)):
        ap.add_argument("--" + k, type=Path, default=v)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--limit", type=int)
    ap.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    a = ap.parse_args()
    data = {"runAt": datetime.now(timezone.utc).isoformat(), "nominalScale": 1., "diagnosticScales": SCALES}
    if a.cohort in ("en", "both"):
        data["english"] = run(iter_english_stores(a.en_trace, a.en_frozen, a.en_content), a.limit)
        data["englishHashes"] = {k: digest(getattr(a, k)) for k in ("en_trace", "en_frozen", "en_content")}
    if a.cohort in ("zh", "both"):
        data["chineseRepeated"] = run(iter_zh_stores(a.zh_trace), a.limit)
        data["chineseHash"] = digest(a.zh_trace)
    a.out.write_text(json.dumps(data, indent=2, allow_nan=False, sort_keys=True) + "\n", encoding="utf-8")
