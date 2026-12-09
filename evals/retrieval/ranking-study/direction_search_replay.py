"""Paired retrieval, direction-search and feedback-attribution replays for #222."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from common import (EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator, evaluate_order,
                    iter_english_stores, iter_zh_stores, mean_pairwise_jaccard, rank_descending,
                    stratified_sample_ids)
from brightness_graph import K, SIGMA, Transport, prepare, select, trajectory
from brightness_graph_replay import diagnostic, properties, store_parts
from direction_search import BATCH, CAPS, COUNT, MODES, explore, round_robin, select_directions
from geometry import digest
from residual_budget_selection import build_query_coverage


MODALITIES = (f"count{COUNT}", *(f"{cap}ms" for cap in CAPS))


def evidence(hits, gold):
    return (hits.T.astype(np.int32) @ gold.astype(np.int32)) > 0


def quality(hits, gold):
    covered = evidence(hits, gold)
    if not len(covered):
        return covered, 0, 0
    singles = covered.sum(axis=1)
    pair = np.logical_or(covered[:, None], covered[None, :]).sum(axis=2)
    return covered, int(singles.max()), int(pair.max())


def counterfactual(first, last, gold, ids, utility):
    dual = {}
    for name, state, p in (("original", first, first.p), ("reweight", first, last.p),
                           ("move", last, first.p), ("both", last, last.p)):
        covered, best, pair = quality(state.hits, gold)
        light = state.hits @ p
        portfolio = round_robin(state.scores[:, select_directions(state.hits, utility, 4)], ids)
        order = rank_descending(light, np.argsort(ids))
        dual[name] = {"mass": float(light[gold.any(axis=1)].sum() / min(K, len(ids))),
                      "ranks": [int(gold[order[:k]].any(axis=0).sum()) for k in (5, 20, 50)],
                      "portfolio": int(gold[portfolio[:20]].any(axis=0).sum()),
                      "union": covered.any(axis=0), "best": best, "pair": pair,
                      "candidateUnion": int(state.hits.any(axis=1).sum())}
    return dual


def ordered_scores(result, count, ids, anchor_score, utility):
    if count == 0:
        return rank_descending(anchor_score, np.argsort(ids)), anchor_score[:, None]
    directions = select_directions(result.hits[:, :count], utility, 4)
    chosen = result.scores[:, directions]
    return rank_descending(chosen[:, 0], np.argsort(ids)), chosen


def budget_eval(order, scores, gold, sizes, ids, cov, q_w, bins):
    start = perf_counter()
    lo = scores.min(axis=0)
    signal = (scores - lo) / np.maximum(np.ptp(scores, axis=0), 1e-12)
    packed = {c: select(signal, cov, q_w, sizes, ids, c) for c in (4096, 16000)}
    elapsed = (perf_counter() - start) * 1000
    rec = evaluate_order(order, gold, sizes, bins)
    for c, pick in packed.items():
        hits = int(gold[pick].any(axis=0).sum())
        rec.update({f"charHits@{c}": float(hits), f"charAny@{c}": float(hits > 0),
                    f"charAll@{c}": float(hits == gold.shape[1]), f"charCount@{c}": float(len(pick)),
                    f"charUsed@{c}": float(sizes[pick].sum())})
        if c == 4096:
            rec["redundancy@char4096"] = mean_pairwise_jaccard(bins, pick)
    return rec, elapsed


def measure(result, count, raw_evidence, gold, baseline_best):
    covered = raw_evidence[:count]
    best = int(covered.sum(axis=1).max(initial=0))
    if count:
        union = covered.any(axis=0)
        pair = int((covered[:, None] | covered[None, :]).sum(axis=2).max())
        hit_sets = np.unique(np.packbits(result.hits[:, :count].T, axis=1), axis=0).shape[0]
        improved = np.flatnonzero(covered.sum(axis=1) > baseline_best)
        first = int(improved[0]) if len(improved) else None
    else:
        union = np.zeros(gold.shape[1], dtype=bool)
        pair = hit_sets = 0
        first = None
    return {"best": best, "pair": pair, "union": union, "distinct": hit_sets, "count": count,
            "elapsed": float(result.milliseconds[count - 1]) if count else 0,
            "firstIndex": first + 1 if first is not None else None,
            "firstMs": float(result.milliseconds[first]) if first is not None else None}


def row_search(acc, run_info, corpus, z, a, centers, utility, ids, gold, sizes, cov, q_w, bins, index):
    rng = np.random.default_rng(222 + index)
    noise = rng.normal(0, SIGMA, size=(COUNT // BATCH, BATCH, z.shape[1]))
    results = {mode: explore(z, a, centers, utility, ids, noise, mode)
               for mode in np.roll(MODES, index % len(MODES))}
    assert all(np.allclose(r.scores[:, :BATCH], results["random"].scores[:, :BATCH])
               for r in results.values())
    anchor_score = z @ a
    anchor_order = rank_descending(anchor_score, np.argsort(ids))
    anchor_best = int(gold[anchor_order[:K]].any(axis=0).sum())
    measured = {}
    for mode in MODES:
        result = results[mode]
        computed = evidence(result.hits, gold)
        cache = {}
        for name, count in zip(MODALITIES, (COUNT, *(result.count(b) for b in CAPS)), strict=True):
            if count not in cache:
                start = perf_counter()
                order, selected = ordered_scores(result, count, ids, anchor_score, utility)
                readout_ms = (perf_counter() - start) * 1000
                rec = evaluate_order(order, gold, sizes, bins)
                rec["ms"] = (result.milliseconds[count - 1] if count else 0) + readout_ms
                cache[count] = order, selected, rec, measure(result, count, computed, gold, anchor_best)
            order, selected, rec, report = cache[count]
            acc[mode, name].add(corpus, rec)
            measured[mode, name] = report.copy()
            if name == MODALITIES[0]:
                start = perf_counter()
                portfolio = round_robin(selected, ids)
                portfolio_ms = (perf_counter() - start) * 1000
                p_rec = evaluate_order(portfolio, gold, sizes, bins)
                p_rec["ms"] = rec["ms"] + portfolio_ms
                acc[mode, "portfolio"].add(corpus, p_rec)
                b_rec, pack_ms = budget_eval(order, selected, gold, sizes, ids, cov, q_w, bins)
                b_rec["ms"] = rec["ms"] + pack_ms
                acc[mode, "elastic"].add(corpus, b_rec)
    random_unions = {m: measured["random", m]["union"] for m in MODALITIES}
    for key, report in measured.items():
        union = random_unions[key[1]]
        report["new"] = int((report["union"] & ~union).sum())
        report["lost"] = int((union & ~report["union"]).sum())
        report["reachable"] = int(report.pop("union").sum())
        run_info[key].append((corpus, gold.shape[1], report))
    return results, measured


def summarize_search(records):
    groups = defaultdict(list)
    for corpus, count, rec in records:
        groups[corpus].append((count, rec))
    def macro(key):
        return float(np.mean([sum(r[key] for _, r in rows) / sum(n for n, _ in rows)
                              for rows in groups.values()]))
    all_rec = [r for _, _, r in records]
    first = [r for r in all_rec if r["firstIndex"] is not None]
    return {"oracle": macro("best"), "oraclePair": macro("pair"),
            "reachable": sum(r["reachable"] for r in all_rec),
            "newVsRandom": sum(r["new"] for r in all_rec), "lostVsRandom": sum(r["lost"] for r in all_rec),
            "distinctMedian": float(np.median([r["distinct"] for r in all_rec])),
            "countMedian": float(np.median([r["count"] for r in all_rec])),
            "searchMsP50P95": np.percentile([r["elapsed"] for r in all_rec], [50, 95]).tolist(),
            "improvedQueries": len(first),
            "firstImprovementDrawP50": float(np.median([r["firstIndex"] for r in first])) if first else None,
            "firstImprovementMsP50": float(np.median([r["firstMs"] for r in first])) if first else None}


def run(stores, sample, limit):
    acc, info = defaultdict(MetricAccumulator), defaultdict(list)
    attribution = defaultdict(list)
    timing, state, diagnostics = [], [], []
    index = 0
    for store in stores:
        shared = store["content"]
        if shared is not None:
            parts = store_parts(store["snapshot"], shared, store["items"][0]["row"])
        corpus = store["corpus"]
        for item in store["items"]:
            row, ids, inv, gold, sizes = (item[k] for k in ("row", "ids", "inv", "gold", "sizes_row"))
            c = item["content"] if shared is None else shared
            props, terms, idf = store_parts(item["snapshot"], c, row) if shared is None else parts
            m, q, mask = properties(row, c, inv, props)
            bins = terms[inv]
            cov, q_w = build_query_coverage(bins, row["id"], c, idf)
            rels = {k: c.relations[k][inv][:, inv] for k in ("turn", "time", "session")}
            base, _, _, legacy, basis, noise, centers, _, both, times = prepare(item["values"], rels, m, q, mask, ids)
            timing.append(times["joint0"])
            z, a = legacy["z_sub"], legacy["w0_sub"]
            utility = base["s_p90"]
            results, measured = row_search(acc, info, corpus, z, a, centers, utility,
                                           ids, gold, sizes, cov, q_w, bins, index)
            states, _ = trajectory(z, a, basis, noise, centers, ids, Transport(rels), .5, "multi", start=both)
            counter = counterfactual(both, states[8], gold, ids, utility)
            old = counter["original"]["union"]
            for name, entry in counter.items():
                union = entry.pop("union")
                attribution[name].append((corpus, gold.shape[1], {**entry, "union": int(union.sum()),
                    "gain": int((union & ~old).sum()), "lost": int((old & ~union).sum())}))
            b = results["bidir"]
            state.append((b.fallback_batches, b.refined_batches, b.weight_counts[1],
                          b.hits.nbytes + b.scores.nbytes + b.offsets.nbytes + z.nbytes))
            acc["production", "reference"].add(corpus, evaluate_order(np.asarray(row["order"]), gold, sizes, bins))
            if (corpus, row["userId"], row["id"]) in sample:
                diag = diagnostic(base, both, states[8], gold, ids)
                searches = {m: measured[m, MODALITIES[0]]["best"] for m in MODES}
                diagnostics.append({"query": index, "corpus": corpus, "searchBest": searches, **diag})
            index += 1
            if index % 300 == 0:
                print(index, flush=True)
            if index == limit:
                break
        if index == limit:
            break
    assert index and (limit is not None or len(diagnostics) == len(sample))
    return {"queries": index, "readout": {"/".join(k): a.summarize() for k, a in acc.items()},
            "search": {"/".join(k): summarize_search(v) for k, v in info.items()},
            "counterfactual": summarize_counterfactual(attribution),
            "commonSetupMsP50P95": np.percentile(timing, [50, 95]).tolist(),
            "bidirTelemetryMean": np.mean(state, axis=0).tolist(),
            "bidirTelemetryLabels": ["fallbackBatches", "refinedBatches", "targetRows", "retainedArrayBytes"],
            "mip": diagnostics}


def summarize_counterfactual(attribution):
    out = {}
    for name, records in attribution.items():
        groups = defaultdict(list)
        for c, n, row in records:
            groups[c].append((n, row))
        out[name] = {key: sum(r[key] for _, _, r in records) for key in ("union", "gain", "lost")}
        out[name]["mass"] = float(np.mean([r["mass"] for _, _, r in records]))
        for key in ("portfolio", "best", "pair"):
            out[name][key] = float(np.mean([sum(r[key] for _, r in group) / sum(n for n, _ in group)
                                            for group in groups.values()]))
        out[name]["brightnessR"] = [float(np.mean([sum(r["ranks"][i] for _, r in group) / sum(n for n, _ in group)
                                                   for group in groups.values()])) for i in range(3)]
        out[name]["candidateUnionMean"] = float(np.mean([r["candidateUnion"] for _, _, r in records]))
    return out


def bandwidth_ablation(trace, frozen, content):
    """Change the refinement bandwidth only on 20 frozen questions per corpus."""
    sample = stratified_sample_ids(trace, frozen, per_corpus=20)
    results = defaultdict(list)
    widths = (.5, 1.)
    n = 0
    for store in iter_english_stores(trace, frozen, content, sample_ids=sample):
        c = store["content"]
        props, _, _ = store_parts(store["snapshot"], c, store["items"][0]["row"])
        for item in store["items"]:
            row, inv, ids, gold = (item[k] for k in ("row", "inv", "ids", "gold"))
            m, q, mask = properties(row, c, inv, props)
            rels = {k: c.relations[k][inv][:, inv] for k in ("turn", "time", "session")}
            base, _, _, legacy, _, _, centers, *_ = prepare(item["values"], rels, m, q, mask, ids)
            z, a = legacy["z_sub"], legacy["w0_sub"]
            rng = np.random.default_rng(222 + n)
            noise = rng.normal(0, SIGMA, size=(COUNT // BATCH, BATCH, z.shape[1]))
            anchor_order = rank_descending(z @ a, np.argsort(ids))
            pivot = int(gold[anchor_order[:K]].any(axis=0).sum())
            observed = {}
            for width in widths[::(-1 if n % 2 else 1)]:
                found = explore(z, a, centers, base["s_p90"], ids, noise, "bidir", refinement_width=width)
                observed[width] = measure(found, COUNT, evidence(found.hits, gold), gold, pivot)
            prior = observed[.5]["union"]
            for width, rec in observed.items():
                u = rec.pop("union")
                rec.update(new=int((u & ~prior).sum()), lost=int((prior & ~u).sum()), reachable=int(u.sum()))
                results[width].append((store["corpus"], gold.shape[1], rec))
            n += 1
    assert n == len(sample)
    summaries = {}
    for width, rows in results.items():
        summary = summarize_search(rows)
        summary["newVsHalf"] = summary.pop("newVsRandom")
        summary["lostVsHalf"] = summary.pop("lostVsRandom")
        summaries[str(width)] = summary
    return {"queries": n, "profiles": COUNT, "fixedParameters": "bidir with shared seed and cutoff",
            "widths": summaries}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for k, default in (("en-trace", EN_TRACE), ("en-content", EN_CONTENT), ("en-frozen", EN_FROZEN), ("zh-trace", ZH_TRACE)):
        p.add_argument("--" + k, default=default, type=Path)
    p.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    p.add_argument("--limit", type=int)
    p.add_argument("--bandwidth-ablation", action="store_true")
    p.add_argument("--out", required=True, type=Path)
    args = p.parse_args()
    data = {"runAt": datetime.now(timezone.utc).isoformat(), "profiles": COUNT, "batch": BATCH, "capsMs": CAPS}
    if args.bandwidth_ablation:
        data["bandwidthAblation"] = bandwidth_ablation(args.en_trace, args.en_frozen, args.en_content)
        data["englishHashes"] = {k: digest(getattr(args, k)) for k in ("en_trace", "en_frozen", "en_content")}
    if not args.bandwidth_ablation and args.cohort in ("en", "both"):
        sample = stratified_sample_ids(args.en_trace, args.en_frozen, per_corpus=3)
        data["english"] = run(iter_english_stores(args.en_trace, args.en_frozen, args.en_content), sample, args.limit)
        data["englishHashes"] = {k: digest(getattr(args, k)) for k in ("en_trace", "en_frozen", "en_content")}
    if not args.bandwidth_ablation and args.cohort in ("zh", "both"):
        data["chineseRepeated"] = run(iter_zh_stores(args.zh_trace), set(), args.limit)
        data["chineseHash"] = digest(args.zh_trace)
    args.out.write_text(json.dumps(data, indent=2, allow_nan=False) + "\n", encoding="utf-8")
