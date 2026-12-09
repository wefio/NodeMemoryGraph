"""Full English and repeated Chinese replay of iterative QKV brightness."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np
from scipy.stats import spearmanr

from common import (EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator,
                    evaluate_order, iter_english_stores, iter_zh_stores, mean_pairwise_jaccard,
                    rank_descending, stratified_sample_ids)
from brightness_graph import (DRAWS, K, SIGMA, STEPS, Transport, competitive_brightness, prepare,
                              select, trajectory)
from geometry import digest
from joint_reachability import solve_coverage_mip
from pooling_and_tidf import binary_term_matrix
from qkv_factor_replay import CHAR_BUDGETS
from qkv_offset_retrieval import prefix_witness
from residual_budget_selection import build_query_coverage
from shared_property_space import extract_query_shared_properties, extract_store_shared_properties
from unified_tensor import exact_coverage

MARGIN = .001
MIP_SECONDS = .25
FAMILIES = (
    ("dampedMulti", .5, "multi", True),
    ("unpropagated", .5, "multi", False),
    ("undamped", 1., "multi", True),
    ("residualOnly", .5, "residual", True),
    ("pooled", .5, "pooled", True),
)


def properties(row, content, inv, props):
    _, qmask, qs, _, _ = extract_query_shared_properties(row, content, props)
    # Restrict the shared property lane to defined query AND memory pairs.
    m = (props.m_std_4x4[inv] * props.m_mask[inv]).reshape(len(inv), 16)
    return m, (qs * qmask).reshape(16), qmask.reshape(16)


def store_parts(snap, content, row):
    props = extract_store_shared_properties(snap, content, row)
    bins = binary_term_matrix(content, np.arange(len(snap["ordinal"])))
    idf = np.log1p((bins.shape[0] - content.df + .5) / (content.df + .5))
    return props, bins, idf


def calibration(legacy, improved, exact):
    out = {}
    for name, approximate in (("fixed", legacy), ("competitive", improved)):
        cor = spearmanr(approximate, exact).statistic if np.ptp(approximate) and np.ptp(exact) else None
        out[name] = {"mae": float(np.mean(abs(approximate - exact))),
                     "massError": float(abs(approximate.sum() - exact.sum())),
                     "spearman": None if cor is None else float(cor)}
    return out


def feedback_metrics(scores, gold, ids):
    order = rank_descending(scores, np.argsort(ids))
    return int(gold[order[:K]].any(axis=0).sum()) / max(1, gold.shape[1])


def budget_metrics(state, coverage, q_w, sizes, ids, gold, bins, transport, elastic):
    start = perf_counter()
    top = select(state.beam, coverage, q_w, sizes, ids, None, transport, False, limit=100)
    packed = {c: select(state.beam, coverage, q_w, sizes, ids, c, transport, elastic) for c in CHAR_BUDGETS}
    ms = (perf_counter() - start) * 1000
    rec = evaluate_order(top, gold, sizes, binary_terms=bins)
    for c, pick in packed.items():
        hits = int(gold[pick].any(axis=0).sum())
        rec.update({f"charHits@{c}": float(hits), f"charAny@{c}": float(hits > 0),
                    f"charAll@{c}": float(hits == gold.shape[1]), f"charCount@{c}": float(len(pick)),
                    f"charUsed@{c}": float(sizes[pick].sum())})
        if c == 4096:
            rec["redundancy@char4096"] = mean_pairwise_jaccard(bins, pick)
    return rec, ms


def controls(raw, rels, m, q, mask, ids):
    base, fwd, rev, legacy, basis, noise, centers, pure, both, costs = prepare(raw, rels, m, q, mask, ids)
    t0 = perf_counter()
    competitive = competitive_brightness(legacy["z_sub"], legacy["w0_sub"])
    comp_ms = (perf_counter() - t0) * 1000
    scalars = {"simplePool": base["s_p90"], "A": base["s_a"],
               "forwardAB": fwd["aggs"]["multi_mean"], "reverseLOO": rev.pure_reverse_score,
               "fixedApprox": legacy["brightness"], "competitiveApprox": competitive,
               "pureBrightness": pure.light, "joint0": both.light}
    costs["competitiveApprox"] = costs["fixedApprox"] + comp_ms
    return base, legacy, basis, noise, centers, pure, both, scalars, costs, costs["joint0"]


def diagnostic(base, both, final, gold, ids):
    x = base["u"] - base["u"].mean(axis=0)
    pool = exact_coverage(gold, K)
    result = solve_coverage_mip(x[:, base["act"]], gold, K, -1, MIP_SECONDS, MARGIN)
    w = result.pop("w_active")
    witnesses, best = {}, {}
    for name, state in (("joint0", both), ("dampedMulti8", final)):
        order = ids[np.argsort(-state.scores[ids], axis=0, kind="stable")].T
        scale = np.maximum(np.max(abs(state.weights), axis=1), 1e-12)
        witnesses[name] = prefix_witness(state.scores / scale, order, gold, eps=MARGIN + 1e-8)
        best[name] = int(gold[order[:, :K]].any(axis=1).sum(axis=1).max())
    replay = 0
    if w is not None:
        s = x[:, base["act"]] @ np.clip(w, -1, 1)
        replay = prefix_witness(s[:, None], rank_descending(s, np.argsort(ids))[None], gold, eps=MARGIN - 1e-8)
    lo, hi = max(replay, *witnesses.values()), min(pool, result["upper_bound_int"])
    assert lo <= hi, (lo, hi, result)
    return {"solver": result, "lower": lo, "upper": hi, "pool": pool, "gold": gold.shape[1],
            "sampleBest": best, "strictWitness": witnesses}


def metrics_for_item(acc, corpus, item, content, parts, do_mip):
    inv, ids, row, gold, sizes = (item[k] for k in ("inv", "ids", "row", "gold", "sizes_row"))
    props, all_terms, idf = parts
    m, q, mask = properties(row, content, inv, props)
    bins = all_terms[inv]
    coverage, q_w = build_query_coverage(bins, row["id"], content, idf)
    rels = {k: content.relations[k][inv][:, inv] for k in ("turn", "time", "session")}
    t0 = perf_counter()
    transport = Transport(rels)
    transport_ms = (perf_counter() - t0) * 1000
    raw = item["values"]
    base, legacy, basis, noise, centers, pure, both, scores, times, setup = controls(raw, rels, m, q, mask, ids)
    z, anchor = legacy["z_sub"], legacy["w0_sub"]
    orders = {"production": np.asarray(row["order"])}
    trials = {}
    for name, rate, mode, propagate in FAMILIES:
        states, stats = trajectory(z, anchor, basis, noise, centers, ids,
                                   transport if propagate else None, rate, mode, start=both)
        trials[name] = stats
        for step in (STEPS[1:] if name == "dampedMulti" else (8,)):
            arm = f"{name}{step}"
            scores[arm] = states[step].light
            times[arm] = setup + sum(s["ms"] for s in stats[:step]) + (transport_ms if propagate else 0)
        if name == "dampedMulti":
            final = states[8]
    t0 = perf_counter()
    scores["propagatedReadout"] = transport.apply(both.light[:, None]).ravel()
    times["propagatedReadout"] = setup + transport_ms + (perf_counter() - t0) * 1000
    times["production"] = 0.
    for name, score in scores.items():
        start = perf_counter()
        orders[name] = rank_descending(score, np.argsort(ids))
        times[name] += (perf_counter() - start) * 1000
    for name, order in orders.items():
        rec = evaluate_order(order, gold, sizes, bins)
        rec["ms"] = times[name]
        acc[name].add(corpus, rec)
    for name, elastic, propagate in (("dynamicResidual", False, False), ("elastic", True, False),
                                     ("elasticRepropagate", True, True)):
        rec, ms = budget_metrics(final, coverage, q_w, sizes, ids, gold, bins,
                                 transport if propagate else None, elastic)
        rec["ms"] = times["dampedMulti8"] + ms
        acc[name].add(corpus, rec)
    approx = calibration(legacy["brightness"], scores["competitiveApprox"], pure.light)
    tested = [both.light, *(scores[f"dampedMulti{t}"] for t in STEPS[1:])]
    tagged = gold.any(axis=1)
    # Ground truth is read only after the entire trajectory is fixed.
    approx["progression"] = [{"step": step, "goldMass": float(light[tagged].sum() / min(K, len(light))),
                              "r20": feedback_metrics(light, gold, ids)}
                             for step, light in zip(STEPS, tested, strict=True)]
    retained = (z.nbytes + sum(getattr(final, key).nbytes for key in
                ("light", "beam", "p", "centers", "hits", "scores", "weights", "conditional")))
    return approx, trials, retained, len(basis), diagnostic(base, both, final, gold, ids) if do_mip else None


def summarize_values(data):
    mat = np.asarray(data)
    return np.percentile(mat, (50, 95), axis=0).tolist()


def run(stores, sample, limit):
    acc = defaultdict(MetricAccumulator)
    cal = defaultdict(lambda: defaultdict(list))
    progress, trials = defaultdict(list), defaultdict(list)
    samples, peaks, dims = [], [], []
    trajectory_columns = ("lightL1", "probabilityL1", "directionRms", "effectiveDraws",
                          "litCandidates", "ms", "beamDisagreement", "lag2LightL1")
    n = 0
    for store in stores:
        content = store["content"]
        if content is not None:
            parts = store_parts(store["snapshot"], content, store["items"][0]["row"])
        corpus = store["corpus"]
        for item in store["items"]:
            row = item["row"]
            snap = item["snapshot"] if content is None else store["snapshot"]
            c = item["content"] if content is None else content
            p = store_parts(snap, c, row) if content is None else parts
            key = corpus, row["userId"], row["id"]
            a, trial, mem, dim, mip = metrics_for_item(acc, corpus, item, c, p, key in sample)
            for family in ("fixed", "competitive"):
                for metric, val in a[family].items():
                    if val is not None:
                        cal[family][metric].append(val)
            for entry in a["progression"]:
                progress[entry["step"]].append([entry["goldMass"], entry["r20"]])
            for name, stats in trial.items():
                trials[name].append([[v[k] for k in trajectory_columns] for v in stats])
            if mip is not None:
                samples.append({"corpus": corpus, "index": n, **mip})
            peaks.append(mem)
            dims.append(dim)
            n += 1
            if n % 300 == 0:
                print(n, flush=True)
            if n == limit:
                break
        if n == limit:
            break
    assert n
    reduced = {}
    for name, runs in trials.items():
        # Lag two is undefined for the first update.
        normal = summarize_values([[step[:-1] for step in seq] for seq in runs])
        lag2 = summarize_values([[step[-1] for step in seq[1:]] for seq in runs])
        reduced[name] = [[row + [value] for row, value in zip(band, [None, *lag], strict=True)]
                         for band, lag in zip(normal, lag2, strict=True)]
    return {"queries": n, "arms": {k: v.summarize() for k, v in acc.items()},
            "calibration": {k: {metric: float(np.mean(vals)) for metric, vals in v.items()} for k, v in cal.items()},
            "progression": {k: np.mean(v, axis=0).tolist() for k, v in progress.items()},
            "progressionLabels": ["goldMass", "meanQueryR20"],
            "trajectoryColumns": trajectory_columns, "trajectoryP50P95": reduced,
            "stateBytesP50P95": summarize_values(peaks), "basisSizeP50P95": summarize_values(dims), "mip": samples}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    for k, default in (("en-trace", EN_TRACE), ("en-content", EN_CONTENT), ("en-frozen", EN_FROZEN), ("zh-trace", ZH_TRACE)):
        ap.add_argument("--" + k, type=Path, default=default)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--limit", type=int)
    ap.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    args = ap.parse_args()
    out = {"runAt": datetime.now(timezone.utc).isoformat(), "draws": DRAWS, "sigma": SIGMA,
           "brightnessK": K, "mipLimitSeconds": MIP_SECONDS, "mipMargin": MARGIN}
    if args.cohort in ("en", "both"):
        sample = stratified_sample_ids(args.en_trace, args.en_frozen, per_corpus=3)
        out["english"] = run(iter_english_stores(args.en_trace, args.en_frozen, args.en_content), sample, args.limit)
        out["englishInputsSha256"] = {k: digest(getattr(args, k)) for k in ("en_trace", "en_content", "en_frozen")}
    if args.cohort in ("zh", "both"):
        out["chineseRepeated"] = run(iter_zh_stores(args.zh_trace), set(), args.limit)
        out["chineseInputSha256"] = digest(args.zh_trace)
    args.out.write_text(json.dumps(out, indent=2, allow_nan=False) + "\n", encoding="utf-8")
