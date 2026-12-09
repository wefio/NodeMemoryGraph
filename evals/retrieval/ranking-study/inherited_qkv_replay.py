"""One-observation QKV replay with paired allocation and scoring controls."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from common import (EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator, evaluate_order,
                    iter_english_stores, iter_zh_stores, rank_descending, stratified_sample_ids)
from adaptive_qkv import CAP_MS, ROOTS, Rules, expand, readout, scale_columns
from adaptive_qkv_replay import PROFILES, budget, qkv_context, summarize_oracle
from brightness_graph_replay import store_parts
from geometry import digest
from inherited_qkv import inherited_observation, innovated_scores, local_expand
from qkv_offset_retrieval import get_state, normalize, sampled_weights, sparse_scores
from residual_budget_selection import build_query_coverage


MODES = ("correlation", "probes", "innovation")


def oracle(matrix, gold, ids, draws):
    scaled, valid = normalize(matrix)
    indices, weights = sampled_weights(valid, np.arange(scaled.shape[1]), 0, draws, "real", PROFILES)
    values = sparse_scores(scaled, indices, weights)
    order = ids[np.argsort(-values[ids], axis=0, kind="stable")[:20]].T
    hits = gold[order].any(axis=1)
    return hits.any(axis=0), int(hits.sum(axis=1).max())


def summarize_timing(rows):
    totals, locations = Counter(), Counter()
    for row in rows:
        totals.update(row["familyRoots"])
        locations.update(row["familyInnovation"])
    return {"familyRoots": dict(totals),
            "meanMeasuredInnovation": {k: locations[k] / n for k, n in totals.items()},
            **{k: np.percentile([r[k] for r in rows], [50, 95]).tolist()
               for k in ("retained", "generated", "operations", "roots", "timedRoots", "generationMs",
                         "expansionMs", "totalMs", "matrixBytes", "rankMs", "correctionL2Ratio", "paddedError")}}


def inherited_exact(raw, old, selected):
    norm, _ = scale_columns(raw)
    padded = np.pad(selected, (0, raw.shape[1] - len(selected)))
    direct = (norm - norm.mean(axis=0)) @ padded
    return float(abs(old - direct).max())


def eval_query(acc, routes, evidence, corpus, item, executor, rules, reobserve, bins, cov, qw, index):
    base, row, gold, ids, sizes = (item[k] for k in ("values", "row", "gold", "ids", "sizes_row"))
    t0 = perf_counter()
    directions = reobserve(base)
    u, idf, _ = readout(base)
    top = np.maximum(0., u - np.percentile(u, 90, axis=0)).mean(axis=1)
    state = inherited_observation(base, directions, ids, top)
    observer_ms = (perf_counter() - t0) * 1000
    old = state.scores[:, state.selected]
    weight = (directions["A"] + .5 * directions["joint"])[state.selected]
    dims = base.shape[1] + ROOTS + 50
    draws = get_state(67 + index, PROFILES, dims)
    order = rank_descending(old, np.argsort(ids))
    rec = evaluate_order(order, gold, sizes, bins)
    acc["inherited"].add(corpus, rec)
    with_budget = rec.copy()
    budget(with_budget, old, sizes, ids, gold, cov, qw, bins)
    acc["inherited/elastic"].add(corpus, with_budget)
    acc["fixed67/IDF"].add(corpus, evaluate_order(rank_descending(idf, np.argsort(ids)), gold, sizes, bins))
    acc["production"].add(corpus, evaluate_order(np.asarray(row["order"]), gold, sizes, bins))
    initial_union, initial_best = oracle(base, gold, ids, draws)
    evidence["fixed67"].append((corpus, gold.shape[1], initial_best, int(initial_union.sum()), 0, 0))
    first_choices = {}
    for mode in np.roll(MODES, index % len(MODES)):
        matrix, capped, new_q, capped_count, info = local_expand(base, rules, executor, directions, observer_ms, mode)
        padded_error = inherited_exact(matrix, old, weight)
        assert padded_error < 1e-10
        start = perf_counter()
        updated = innovated_scores(state.scores, state.hits, new_q)[:, state.selected]
        rank = rank_descending(updated, np.argsort(ids))
        rank_ms = (perf_counter() - start) * 1000
        rec = evaluate_order(rank, gold, sizes, bins)
        acc[mode + "/inheritedUpdate"].add(corpus, rec)
        _, idf, _ = readout(matrix)
        acc[mode + "/IDF"].add(corpus, evaluate_order(rank_descending(idf, np.argsort(ids)), gold, sizes, bins))
        if capped is matrix:
            timed = rec
        else:
            timed_s = innovated_scores(state.scores, state.hits, new_q[:, :capped_count])[:, state.selected]
            timed = evaluate_order(rank_descending(timed_s, np.argsort(ids)), gold, sizes, bins)
        acc[mode + "/inheritedUpdate20ms"].add(corpus, timed)
        if mode == "innovation":
            with_budget = rec.copy()
            budget(with_budget, updated, sizes, ids, gold, cov, qw, bins)
            acc[mode + "/inheritedUpdateElastic"].add(corpus, with_budget)
        union, best = oracle(matrix, gold, ids, draws)
        evidence[mode].append((corpus, gold.shape[1], best, int(union.sum()),
                               int((union & ~initial_union).sum()), int((initial_union & ~union).sum())))
        info.update(observerMs=observer_ms, totalMs=observer_ms + info["expansionMs"] + rank_ms,
                    rankMs=rank_ms, matrixBytes=matrix.nbytes,
                    correctionL2Ratio=float(np.linalg.norm(updated - old) / max(1e-12, np.linalg.norm(old))),
                    paddedError=padded_error)
        routes[mode].append(info)
        first_choices[mode] = info["selection"]
    # One extra observation is a paired historical control only.
    phased, _, info = expand(base, rules, executor, directions, reobserve, "joint", "phased",
                              np.arange(ROOTS), observer_ms)
    start = perf_counter()
    _, phased_score, _ = readout(phased)
    order = rank_descending(phased_score, np.argsort(ids))
    rt = (perf_counter() - start) * 1000
    acc["reobserve/IDF"].add(corpus, evaluate_order(order, gold, sizes, bins))
    union, best = oracle(phased, gold, ids, draws)
    evidence["reobserve"].append((corpus, gold.shape[1], best, int(union.sum()),
                                  int((union & ~initial_union).sum()), int((initial_union & ~union).sum())))
    return observer_ms, info["observeAgainMs"], observer_ms + info["expansionMs"] + rt, (
        first_choices["probes"] != first_choices["innovation"])


def run(stores, limit):
    acc, routes, evidence = defaultdict(MetricAccumulator), defaultdict(list), defaultdict(list)
    i, telemetry = 0, []
    for store in stores:
        shared = store["content"]
        if shared is not None:
            shared_parts = store_parts(store["snapshot"], shared, store["items"][0]["row"])
        for item in store["items"]:
            row, inv = item["row"], item["inv"]
            c = shared if shared is not None else item["content"]
            props, terms, idf = shared_parts if shared is not None else store_parts(item["snapshot"], c, row)
            bins = terms[inv]
            cov, qw = build_query_coverage(bins, row["id"], c, idf)
            program, executor, reobserve = qkv_context(store, item, c, props)
            telemetry.append(eval_query(acc, routes, evidence, store["corpus"], item, executor, Rules(program),
                                        reobserve, bins, cov, qw, i))
            i += 1
            if i % 250 == 0:
                print(i, flush=True)
            if i == limit:
                break
        if i == limit:
            break
    assert i
    t = np.asarray(telemetry)
    return {"queries": i, "ranking": {k: v.summarize() for k, v in acc.items()},
            "oracle": {k: summarize_oracle(v) for k, v in evidence.items()},
            "routes": {k: summarize_timing(v) for k, v in routes.items()},
            "observerMsP50P95": np.percentile(t[:, 0], [50, 95]).tolist(),
            "extraObserverMsP50P95": np.percentile(t[:, 1], [50, 95]).tolist(),
            "reobserveTotalMsP50P95": np.percentile(t[:, 2], [50, 95]).tolist(),
            "residualChangedOrderQueries": int(t[:, 3].sum()),
            "maxPaddedError": max(r["paddedError"] for v in routes.values() for r in v)}


def span_ablation(trace, frozen, content):
    sample = stratified_sample_ids(trace, frozen, per_corpus=20)
    acc, routes, evidence = defaultdict(MetricAccumulator), defaultdict(list), defaultdict(list)
    index = 0
    for store in iter_english_stores(trace, frozen, content, sample_ids=sample):
        c = store["content"]
        props, bins, _ = store_parts(store["snapshot"], c, store["items"][0]["row"])
        for item in store["items"]:
            base, ids, inv, gold, sizes = (item[k] for k in ("values", "ids", "inv", "gold", "sizes_row"))
            executor_context = qkv_context(store, item, c, props)
            program, executor, observe = executor_context
            rules = Rules(program)
            start = perf_counter()
            directions = observe(base)
            u, _, _ = readout(base)
            utility = np.maximum(0., u - np.percentile(u, 90, axis=0)).mean(axis=1)
            state = inherited_observation(base, directions, ids, utility)
            observer_ms = (perf_counter() - start) * 1000
            draws = get_state(67 + index, PROFILES, base.shape[1] + ROOTS + 50)
            options = (False, True) if index % 2 == 0 else (True, False)
            records = {}
            for skip in options:
                matrix, _, q, _, info = local_expand(base, rules, executor, directions, observer_ms,
                                                      "innovation", skip_known_span=skip)
                t0 = perf_counter()
                score = innovated_scores(state.scores, state.hits, q)[:, state.selected]
                order = rank_descending(score, np.argsort(ids))
                sort_ms = (perf_counter() - t0) * 1000
                acc[skip].add(store["corpus"], evaluate_order(order, gold, sizes, bins[inv]))
                old = state.scores[:, state.selected]
                weight = (directions["A"] + .5 * directions["joint"])[state.selected]
                info.update(totalMs=observer_ms + info["expansionMs"] + sort_ms, matrixBytes=matrix.nbytes,
                            rankMs=sort_ms, correctionL2Ratio=float(np.linalg.norm(score - old)
                                                                  / max(1e-12, np.linalg.norm(old))),
                            paddedError=inherited_exact(matrix, old, weight))
                routes[skip].append(info)
                records[skip] = oracle(matrix, gold, ids, draws)
            initial = records[False][0]
            for skip, (union, best) in records.items():
                evidence[skip].append((store["corpus"], gold.shape[1], best, int(union.sum()),
                                       int((union & ~initial).sum()), int((initial & ~union).sum())))
            index += 1
    assert index == len(sample)
    comparison = {}
    for key, rows in evidence.items():
        summary = summarize_oracle(rows)
        summary["newVsUnfiltered"] = summary.pop("newVs67")
        summary["lostVsUnfiltered"] = summary.pop("lostVs67")
        comparison[str(key)] = summary
    return {"queries": index, "ranking": {str(k): v.summarize() for k, v in acc.items()},
            "routes": {str(k): summarize_timing(v) for k, v in routes.items()},
            "oracleVsUnfiltered": comparison}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    for k, v in (("en-trace", EN_TRACE), ("en-frozen", EN_FROZEN), ("en-content", EN_CONTENT), ("zh-trace", ZH_TRACE)):
        ap.add_argument("--" + k, type=Path, default=v)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--limit", type=int)
    ap.add_argument("--span-ablation", action="store_true")
    ap.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    a = ap.parse_args()
    out = {"runAt": datetime.now(timezone.utc).isoformat(), "roots": ROOTS, "capMs": CAP_MS, "oracleProfiles": PROFILES}
    if a.span_ablation:
        out["spanAblation"] = span_ablation(a.en_trace, a.en_frozen, a.en_content)
        out["englishHashes"] = {k: digest(getattr(a, k)) for k in ("en_trace", "en_frozen", "en_content")}
    if not a.span_ablation and a.cohort in ("en", "both"):
        out["english"] = run(iter_english_stores(a.en_trace, a.en_frozen, a.en_content), a.limit)
        out["englishHashes"] = {k: digest(getattr(a, k)) for k in ("en_trace", "en_frozen", "en_content")}
    if not a.span_ablation and a.cohort in ("zh", "both"):
        out["chineseRepeated"] = run(iter_zh_stores(a.zh_trace), a.limit)
        out["chineseHash"] = digest(a.zh_trace)
    a.out.write_text(json.dumps(out, indent=2, allow_nan=False) + "\n", encoding="utf-8")
