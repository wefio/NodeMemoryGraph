"""Matched retrieval and bounded joint reachability for full signed offset QKV."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from algebraic_basis import STATIC_CURVE_GROUP
from geometry import digest, read_json
from joint_reachability import solve_coverage_mip
from qkv_factor import CHANNELS, generate
from qkv_factor_replay import (CHAR_BUDGETS, MARGIN, SEED, STATIC_NAMES, candidate_rank,
                               centered, character_selection, frames)
from scorecards import evidence_matrix
from unified_tensor import exact_coverage


BASE = len(STATIC_NAMES)
ARMS = ("prior62", "menu203", "radius4", "radius16", "radius32", "radius64", "full")
DOMAINS = ("cone", "real")
CAPS = (5, 20)
BATCH = 8
SHARED = 16
SUPPORT = (1, 4, 8, 16)
SCALE_MIN = 1e-12
METRICS = ("r20", *(f"char{c}" for c in CHAR_BUDGETS))


def normalize(values):
    out = centered(values)
    scale = np.max(np.abs(out), axis=0)
    active = scale > SCALE_MIN
    np.divide(out, np.where(active, scale, 1), out=out)
    out[:, ~active] = 0.
    return out, active


def offsets_at(match, sources, ids, radius):
    mask = (match.offsets != 0) & (abs(match.offsets) <= radius)
    shape = (len(ids), int(mask.sum()) * sources.shape[1])
    # Gather only the requested radius and preserve the production row order.
    taps = np.pad(sources, ((0, 1), (0, 0)))[match.indices[np.ix_(np.argsort(ids), mask)]]
    return taps.reshape(shape), np.repeat(match.offsets[mask], sources.shape[1])


def sampled_weights(active, keys, offset, state, domain, count):
    """Use shared random keys so corresponding coordinates get the same draws."""
    priorities, magnitude, signs = state
    picks = np.full((count, max(SUPPORT)), -1, dtype=int)
    weights = np.zeros_like(picks, dtype=float)
    for i in range(count):
        profile = i + offset
        allowed = np.flatnonzero(active & ((keys < BASE) if profile < SHARED else True))
        support = min(len(allowed), SUPPORT[profile % len(SUPPORT)])
        if not support:
            continue
        rank = priorities[profile, keys[allowed]]
        selected = allowed[np.argpartition(rank, support - 1)[:support]]
        picked_keys = keys[selected]
        idx = np.argsort(picked_keys)
        weight = magnitude[profile, picked_keys[idx]]
        if domain == "real":
            weight = weight * signs[profile, picked_keys[idx]]
        picks[i, :support] = selected[idx]
        weights[i, :support] = weight / (np.max(abs(weight)) or 1)
    return picks, weights


def sparse_scores(x, picks, weights):
    # Same accumulation order for every shared score, including baseline profiles.
    out = np.zeros((len(x), len(picks)))
    for j in range(picks.shape[1]):
        out += x[:, picks[:, j]] * weights[:, j]
    return out


def prefix_witness(scores, orders, gold, *, eps=MARGIN):
    """Best verified separated prefix of at most twenty, including shorter prefixes."""
    k = min(20, len(gold))
    ordered = np.take_along_axis(scores.T, orders[:, :k + 1], axis=1)
    gaps = ordered[:, :-1] - ordered[:, 1:]
    if len(gold) <= k:
        gaps = np.column_stack((gaps, np.full(len(orders), np.inf)))
    if not len(orders):
        return 0
    prefix = np.logical_or.accumulate(gold[orders[:, :k]], axis=1).sum(axis=2)
    return int(np.where(gaps >= eps, prefix, 0).max(initial=0))


def timed_menu(x, active, keys, state, domain, gold, ids, sizes, setup):
    elapsed = np.full(len(METRICS), setup)
    results = {key: [] for key in METRICS}
    finish = []
    union = np.zeros(gold.shape[1], dtype=bool)
    witness = 0
    config = len(state[0])
    for offset in range(0, config, BATCH):
        start = perf_counter()
        p, w = sampled_weights(active, keys, offset, state, domain, min(config - offset, BATCH))
        scores = sparse_scores(x, p, w)
        order = candidate_rank(scores, ids)
        elapsed += perf_counter() - start
        hits = gold[order[:, :20]].any(axis=1)
        results["r20"].extend(hits.sum(axis=1).tolist())
        union |= hits.any(axis=0)
        witness = max(witness, prefix_witness(scores, order, gold, eps=MARGIN + 1e-8))
        for j, char in enumerate(CHAR_BUDGETS, 1):
            start = perf_counter()
            chosen = [character_selection(seq, sizes, char) for seq in order]
            elapsed[j] += perf_counter() - start
            results[f"char{char}"].extend(int(gold[seq].any(axis=0).sum()) for seq in chosen)
        finish.extend([elapsed.copy()] * len(order))
    times = np.asarray(finish)
    metrics = {key: max(outcomes) for key, outcomes in results.items()}
    timed = {str(cap): {key: int(max(np.asarray(results[key])[times[:, i] <= cap / 1000], default=0))
                        for i, key in enumerate(METRICS)} for cap in CAPS}
    counts = {str(cap): (times <= cap / 1000).sum(axis=0).tolist() for cap in CAPS}
    return metrics, timed, counts, union, witness, (1000 * elapsed).tolist()


def get_state(seed, profiles, dimensions):
    rng = np.random.default_rng(seed)
    shape = (profiles, dimensions)
    return (rng.random(shape), rng.exponential(size=shape), rng.choice((-1., 1.), size=shape))


def solver(x, active, gold, ids, domain, time_limit):
    start = perf_counter()
    a = x[:, active]
    lower = 0 if domain == "cone" else -1
    result = solve_coverage_mip(a, gold, 20, lower, time_limit, MARGIN)
    weights = result.pop("w_active")
    replay = 0
    if weights is not None:
        scores = (a @ np.clip(weights, lower, 1))[:, None]
        replay = prefix_witness(scores, candidate_rank(scores, ids), gold, eps=MARGIN - 1e-8)
    return {**result, "replayedLower": replay, "milliseconds": 1000 * (perf_counter() - start),
            "activeColumns": int(active.sum())}


def samples(folds_path, count):
    by_corpus = defaultdict(list)
    for row in read_json(folds_path)["rows"]:
        by_corpus[row["dataset"]].append((row["dataset"], row["userId"], row["id"]))
    return {rows[i] for rows in by_corpus.values()
            for i in ((np.arange(count) + 0.5) * len(rows) / count).astype(int)}


def bounds(rows, pool):
    """Use inclusion only for verified lower bounds of nested dictionaries."""
    for arm in ARMS:
        rec = rows[arm]
        baseline = rows["prior62"]["lowerBound"]
        prev_radius = 0 if arm in ARMS[:2] else max(rows[k]["lowerBound"] for k in ARMS[2:ARMS.index(arm) + 1])
        rec["lowerBound"] = max(baseline, prev_radius, rec["lowerBound"])
        rec["upperBound"] = min(pool, rec["upper_bound_int"])
        assert rec["lowerBound"] <= rec["upperBound"], (arm, rec)
    original = rows["prior62"]
    for arm, rec in rows.items():
        rec["gainLower"] = 0 if arm == "prior62" else max(0, rec["lowerBound"] - original["upperBound"])
        rec["gainUpper"] = 0 if arm == "prior62" else max(0, rec["upperBound"] - original["lowerBound"])


def macro(records, key):
    out = defaultdict(lambda: [0, 0])
    for corpus, gold, metrics in records:
        out[corpus][0] += metrics[key]
        out[corpus][1] += gold
    return float(np.mean([hits / count for hits, count in out.values()]))


def summary(records):
    return {"equalCount": {m: macro([(c, g, r[0]) for c, g, r in records], m) for m in METRICS},
            "timeCaps": {str(cap): {m: macro([(c, g, r[1][str(cap)]) for c, g, r in records], m)
                                    for m in METRICS} for cap in CAPS},
            "medianCompleted": {str(cap): dict(zip(METRICS, np.median(
                [r[2][str(cap)] for _, _, r in records], axis=0).tolist())) for cap in CAPS},
            "medianMilliseconds": dict(zip(METRICS, np.median([r[5] for _, _, r in records], axis=0).tolist())),
            "p95Milliseconds": dict(zip(METRICS, np.percentile([r[5] for _, _, r in records], 95, axis=0).tolist())),
            "reachable": sum(int(r[3].sum()) for _, _, r in records),
            "newReachableVsPrior62": sum(r[6] for _, _, r in records),
            "lostReachableVsPrior62": sum(r[7] for _, _, r in records)}


def summarize_mip(mip):
    result = {}
    for domain in DOMAINS:
        rows = [r for r in mip if r["domain"] == domain]
        if not rows:
            continue
        result[domain] = {"queries": len(rows), "gold": sum(r["gold"] for r in rows),
                          "pool": sum(r["pool"] for r in rows), "arms": {}}
        for arm in ARMS:
            records = [r["arms"][arm] for r in rows]
            result[domain]["arms"][arm] = {
                "lower": sum(r["lowerBound"] for r in records), "upper": sum(r["upperBound"] for r in records),
                "unresolved": sum(r["lowerBound"] != r["upperBound"] for r in records),
                "timeLimits": sum(r["status"] == 1 for r in records),
                "gainLower": sum(r["gainLower"] for r in records), "gainUpper": sum(r["gainUpper"] for r in records),
                "solverMsP50P95": np.percentile([r["milliseconds"] for r in records], [50, 95]).tolist(),
            }
    return result


def _build_arm_matrix(arm, values, curves, curves_index, generated, match, source, ids, lane, radius):
    keys = np.arange(BASE)
    local_values = values[:, :BASE] * curves[25, curves_index[:BASE]]
    if arm == "menu203":
        keys = np.r_[keys, generated]
        local_values = values[:, keys] * curves[25, curves_index[keys]]
    elif arm != "prior62":
        requested = radius if arm == "full" else int(arm[6:])
        taps, offsets = offsets_at(match, source, ids, requested)
        lanes = np.tile(np.arange(len(lane)), len(offsets) // len(lane))
        keys = np.r_[keys, values.shape[1] + (offsets + radius) * len(lane) + lanes]
        local_values = np.column_stack((local_values, taps * curves[25, 0]))
    return local_values, keys


def _solve_query_mip(domain, gold, ids, mip_inputs, cases, mip_seconds):
    solved = {}
    for arm in ARMS:
        x, active = mip_inputs[arm]
        record = solver(x, active, gold, ids, domain, mip_seconds)
        witness = cases[arm, domain][4]
        solved[arm] = {**record, "sampledWitness": witness,
                       "lowerBound": max(record["replayedLower"], witness)}
    bounds(solved, exact_coverage(gold, 20))
    return solved


def _process_query(q, frame, sample, args, generated, curves_index, lane, setups, reports, mip):
    corpus, row, ids, sizes, values, curves, match, _, gen_ms, _, plan_bytes = frame
    gold = evidence_matrix(row)
    query_key = corpus, row["userId"], row["id"]
    selected = query_key in sample
    if selected:
        sample.remove(query_key)
    source = values[np.ix_(ids, lane)]
    radius = int(match.offsets[-1])
    # Each offset/channel gets the same key across radii and queries.
    state = get_state(SEED + q, args.profiles, values.shape[1] + (2 * radius + 1) * len(lane))
    cases = {}
    mip_inputs = {}
    for arm in np.roll(ARMS, q % len(ARMS)):
        start = perf_counter()
        local_values, keys = _build_arm_matrix(
            arm, values, curves, curves_index, generated, match, source, ids, lane, radius
        )
        x, active = normalize(local_values)
        setup = perf_counter() - start + (gen_ms / 1000 if arm == "menu203" else 0)
        setups[arm].append((1000 * setup, x.nbytes, int(active.sum()), plan_bytes if arm == "menu203" else 0))
        if selected:
            mip_inputs[arm] = x, active
        for domain in (DOMAINS if q % 2 else DOMAINS[::-1]):
            cases[arm, domain] = timed_menu(x, active, keys, state, domain, gold, ids, sizes, setup)
    for domain in DOMAINS:
        prior = cases["prior62", domain][3]
        for arm in ARMS:
            rec = cases[arm, domain]
            reports[arm, domain].append((corpus, gold.shape[1], (*rec, int((rec[3] & ~prior).sum()),
                                                                int((prior & ~rec[3]).sum()))))
        if selected:
            mip.append({"query": q, "dataset": corpus, "domain": domain,
                        "gold": gold.shape[1], "pool": exact_coverage(gold, 20),
                        "arms": _solve_query_mip(domain, gold, ids, mip_inputs, cases, args.mip_seconds)})


def _arm_summaries(setups, reports):
    final = {}
    for arm in ARMS:
        stats = np.asarray(setups[arm])
        final[arm] = {
            "setupMsP50P95": np.percentile(stats[:, 0], [50, 95]).tolist(),
            "responseBytesMax": int(stats[:, 1].max()),
            "activeColumnsMedian": float(np.median(stats[:, 2])),
            "menuPlanBytesMax": int(stats[:, 3].max()),
        }
        for domain in DOMAINS:
            final[arm][domain] = summary(reports[arm, domain])
    return final


def fit(args):
    reference = read_json(args.reference)
    inputs = {key: digest(getattr(args, key)) for key in ("trace", "frozen", "content", "folds")}
    if reference["inputSha256"] != inputs:
        raise ValueError("Frozen input checksums must match the 203-dimensional reference")
    generated = np.asarray([i for i in reference["ablationColumns"]["expanded"] if i >= BASE])
    graphs = tuple(dict.fromkeys(generate()))
    curves_index = np.r_[STATIC_CURVE_GROUP, np.zeros(len(STATIC_NAMES) + len(graphs) - 58, dtype=int)]
    lane = [STATIC_NAMES.index(n) for n in CHANNELS]
    sample = samples(args.folds, args.mip_per_corpus)
    reports = defaultdict(list)
    setups = defaultdict(list)
    mip = []
    for q, frame in enumerate(frames(args, graphs, offset_context=True)):
        if args.limit is not None and q >= args.limit:
            break
        _process_query(q, frame, sample, args, generated, curves_index, lane, setups, reports, mip)
        if q % 300 == 299:
            print(q + 1, flush=True)
    assert reports and (args.limit is not None or not sample)
    final = _arm_summaries(setups, reports)
    baseline = reports["prior62", "cone"]
    return {"queries": len(baseline), "gold": sum(g for _, g, _ in baseline), "inputSha256": inputs,
            "referenceSha256": digest(args.reference), "channels": CHANNELS, "metrics": METRICS,
            "profiles": args.profiles, "sharedProfiles": SHARED, "support": SUPPORT,
            "timeCapsMs": CAPS, "batch": BATCH, "arms": final, "mip": mip, "mipSummary": summarize_mip(mip),
            "mipSettings": {"perCorpus": args.mip_per_corpus, "timeLimitSeconds": args.mip_seconds,
                            "gap": MARGIN, "bounds": {"real": [-1, 1], "cone": [0, 1]}, "slot": 26}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("reference", "content", "trace", "frozen", "folds", "out"):
        parser.add_argument(f"--{arg}", type=Path, required=True)
    parser.add_argument("--profiles", type=int, default=64)
    parser.add_argument("--mip-per-corpus", type=int, default=3)
    parser.add_argument("--mip-seconds", type=float, default=0.35)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    assert args.profiles >= SHARED and args.mip_per_corpus > 0 and args.mip_seconds > 0
    start = perf_counter()
    final = fit(args)
    final["runAt"] = datetime.now(timezone.utc).isoformat()
    final["wallSeconds"] = perf_counter() - start
    args.out.write_text(json.dumps(final, indent=2) + "\n", encoding="utf-8")
