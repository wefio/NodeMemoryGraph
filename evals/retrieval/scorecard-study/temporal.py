"""Frozen-pool temporal interval features, capacity bounds, and discovery-fold selection."""
import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from fractions import Fraction
import json
from math import exp, log1p
from pathlib import Path

import numpy as np

from geometry import cohort_labels, covered, digest, read_json
from local_axis import affine_scores, rank_affine, sweep
from reachability import dominance_counts
from scorecards import CUTOFF, evidence_matrix, profile_prefixes

SOURCES = ("event", "mentions")
BOUNDED = ("exactMatch", "grainMatch", "tbm25", "tbm25Grain", "endpoints", "queryCoverage", "recordCoverage")
ARMS = tuple(f"{source}.{feature}" for source in SOURCES for feature in (*BOUNDED, "cutoff"))
WEIGHTS = (0, 0.125, 0.25, 0.5, 1, 2, 4)
CONFIGS = [("default", 0)] + [(arm, w) for arm in ARMS for w in WEIGHTS[1:]]
DAY_ZERO = date(1970, 1, 1).toordinal()


def bucket(day, grain):
    value = date.fromordinal(day + DAY_ZERO)
    if grain == "year":
        start, end = date(value.year, 1, 1), date(value.year + 1, 1, 1)
    else:
        start = date(value.year, value.month, 1)
        end = date(value.year + (value.month == 12), value.month % 12 + 1, 1)
    return start.toordinal() - DAY_ZERO, end.toordinal() - DAY_ZERO


def query_grain(query):
    for grain in ("month", "year"):
        if bucket(query[0], grain) == query:
            return grain
    return None


def at_grain(interval, grain):
    if grain is None:
        return interval
    start, end = bucket(interval[0], grain)
    return (start, end) if interval[1] <= end else interval


def token_features(query, documents, grain=None):
    """Return interval membership and TBM25, scaled by a pool-size-only ceiling."""
    bag = [Counter(at_grain(interval, grain) for interval in doc) for doc in documents]
    tf = np.asarray([doc.get(query, 0) for doc in bag], dtype=np.float64)
    df = int(np.count_nonzero(tf))
    if not df:
        return tf, tf
    lengths = np.asarray([doc.total() for doc in bag])
    idf = log1p((len(bag) - df + 0.5) / (df + 0.5))
    scores = idf * 2.2 * tf / (tf + 1.2 * (0.25 + 0.75 * lengths / lengths.mean()))
    ceiling = 2.2 * log1p((len(bag) - 0.5) / 1.5)
    return (tf > 0).astype(np.float64), scores / ceiling


def interval_features(q, d):
    qa, qb = q
    da, db = d
    overlap = max(0, min(qb, db) - max(qa, da))
    scale = max(7, qb - qa)
    return exp(-(abs(qa - da) + abs(qb - db)) / (2 * scale)), overlap / (qb - qa), overlap / (db - da)


def cutoff_score(kind, q, d):
    # As-of is only an occurrence cutoff. It does not estimate a fact's validity.
    a, b = d
    if kind == "after":
        return max(0, b - max(a, q[1])) / (b - a)
    boundary = q[0] if kind == "before" else q[1]
    return max(0, min(b, boundary) - a) / (b - a)


def temporal_columns(temporal):
    candidates = temporal["candidates"]
    zeros = np.zeros(len(candidates), dtype=np.float64)
    scope = temporal["query"]
    columns = dict.fromkeys(ARMS, zeros)
    if scope is None:
        return "none", columns
    kind, q = scope["kind"], tuple(scope["interval"])
    assert q[1] > q[0]
    for source in SOURCES:
        documents = [([tuple(c["event"])] if c["event"] else []) if source == "event"
                     else list(map(tuple, c["mentions"])) for c in candidates]
        if kind != "bounded":
            columns[f"{source}.cutoff"] = np.array([
                max((cutoff_score(kind, q, d) for d in doc), default=0) for doc in documents
            ])
            continue
        columns[f"{source}.exactMatch"], columns[f"{source}.tbm25"] = token_features(q, documents)
        columns[f"{source}.grainMatch"], columns[f"{source}.tbm25Grain"] = token_features(
            q, documents, query_grain(q),
        )
        geom = np.asarray([
            np.max([interval_features(q, d) for d in doc], axis=0) if doc else np.zeros(3)
            for doc in documents
        ]).T
        for arm, values in zip(BOUNDED[4:], geom, strict=True):
            columns[f"{source}.{arm}"] = values
    query_type = ("day" if q[1] - q[0] == 1 else "range") if kind == "bounded" else kind
    return query_type, columns


def sweepable_labels(intercepts, slopes, gold):
    """At both endpoint weights, at least k guaranteed rivals exclude a slot k."""
    targets = np.flatnonzero(gold.any(axis=1))
    valid = np.zeros(len(targets), dtype=bool)
    base, slope = np.asarray(intercepts, dtype=object), np.asarray(slopes, dtype=object)
    end = base + WEIGHTS[-1] * slope
    for k, (at_zero, at_max) in enumerate(zip(base, end)):
        guaranteed = (at_zero[:, None] > at_zero[None, targets]) & (at_max[:, None] > at_max[None, targets])
        valid |= guaranteed.sum(axis=0) <= k
    return gold[targets[valid]].any(axis=0)


def exact_temporal_cohort(a, b, values, gold, labels, baseline, expected):
    evidence = gold[:, labels]
    # The same fifth/base curve is reused: the new term is an offset at every slot.
    matrix = np.column_stack((a, values))
    curves = np.column_stack((b, np.ones(len(b))))
    intercepts, slopes = affine_scores(matrix, curves, coordinate=a.shape[1] - 1)
    admissible = sweepable_labels(intercepts, slopes, evidence)
    if not admissible.any():
        return admissible, {}
    assert rank_affine(intercepts, slopes, Fraction(0)) == expected
    results = {}
    for atom in sweep(intercepts, slopes, Fraction(0), Fraction(WEIGHTS[-1])):
        matches = covered(evidence, atom.prefix)
        assert np.all(~matches | admissible)
        lossless = not np.any(baseline & ~covered(gold, atom.prefix))
        for j in np.flatnonzero(matches):
            label = int(labels[j])
            prior = results.get(label)
            if prior and (prior["lossless"] or not lossless):
                continue
            t = (atom.lower + atom.upper) / 2
            rank = next(k for k, i in enumerate(atom.prefix, 1) if gold[i, label])
            results[label] = {"weight": str(t), "rank": rank, "lossless": lossless}
    return admissible, results


def evaluate_row(row, temporal, previous):
    scope, columns = temporal_columns(temporal)
    gold = evidence_matrix(row)
    expected = row["order"][:CUTOFF]
    baseline = covered(gold, expected)
    cohort = cohort_labels(np.asarray(row["features"]), gold)
    labels = np.flatnonzero(cohort)
    assert set(labels) == previous.keys()
    a = np.asarray(row["features"], dtype=np.float64)
    b = np.asarray(row["curves"], dtype=np.float64)[:CUTOFF]
    weights = np.ones((len(WEIGHTS), a.shape[1]))
    weights[:, -1] = WEIGHTS
    curves = np.column_stack((b, np.ones(len(b))))
    hits = [baseline]
    metrics = Counter()
    found = defaultdict(dict)
    cache = {}
    for arm, values in columns.items():
        if not np.ptp(values):
            hits.extend([baseline] * (len(WEIGHTS) - 1))
            continue
        metrics[arm] = 1
        key = values.tobytes()
        if key not in cache:
            prefixes = profile_prefixes(np.column_stack((a, values)), curves, weights)
            assert prefixes[0].tolist() == expected
            masks = gold[prefixes].any(axis=1)
            targets = np.flatnonzero(gold[:, labels].any(axis=1))
            safe = dominance_counts(np.column_stack((a, values)), targets) < CUTOFF
            geometry = gold[targets[safe]][:, labels].any(axis=0)
            bounds, witnesses = exact_temporal_cohort(a, b, values, gold, labels, baseline, expected)
            cache[key] = masks[1:], geometry, bounds, witnesses
        masks, geometry, bounds, witnesses = cache[key]
        hits.extend(masks)
        for j, label in enumerate(labels):
            if geometry[j] or bounds[j]:
                found[int(label)][arm] = {
                    "dominanceEscaped": bool(geometry[j]), "screenSurvived": bool(bounds[j]),
                    "witness": witnesses.get(int(label)),
                }
    values = np.stack(hits)
    case_results = [
        {"query": row["id"], "gold": int(i), "previouslyBlocked94": previous[int(i)], "arms": found[int(i)]}
        for i in labels
    ]
    return scope, values.sum(axis=1), (values & ~baseline).sum(axis=1), (baseline & ~values).sum(axis=1), (
        values[:, labels].sum(axis=1)), metrics, case_results


def prior_cases(geometry, widening, name, folds):
    hits = {(row["query"], row["gold"]): row["bySpace"]["splitFineTurnSession"][-1][0]
            for row in widening["byDataset"][name]["cohortCases"]}
    rows = defaultdict(dict)
    for row in geometry["byDataset"][name]["cohortCases"]:
        key = (row["query"], row["gold"])
        assert row["fold"] == folds[row["query"]][1]
        rows[key[0]][key[1]] = row["spaces"]["splitFineTurnSession"]["minDominators"] < CUTOFF and not hits[key]
    return rows


def measure_dataset(before, after, folds, prior):
    rows = []
    cases = []
    assert before["dataset"] == after["dataset"] and before["sha256"] == after["sha256"]
    for original, observed in zip(before["rows"], after["rows"], strict=True):
        for key in ("id", "userId", "features", "curves", "matches", "order", "goldCount"):
            assert original[key] == observed[key], (before["dataset"], original["id"], key)
        user, fold = folds[original["id"]]
        assert user == original["userId"] and 0 <= fold <= 4
        scope, hits, new, lost, cohort, active, detail = evaluate_row(
            original, observed["temporal"], prior.get(original["id"], {}),
        )
        records = np.stack((hits, new, lost, cohort), axis=1)
        rows.append((fold, scope, original["goldCount"], records, active))
        cases.extend({"fold": fold, "scope": scope, **r} for r in detail)
    return rows, cases


def select_profiles(data, scope=None):
    """Maximize the prior corpus-equal objective on folds 0–3 only."""
    totals = []
    for rows, _ in data.values():
        train = [row for row in rows if row[0] < 4]
        golds = sum(row[2] for row in train)
        gain = np.zeros(len(CONFIGS))
        for _, kind, _, scores, _ in train:
            if scope is None or scope == kind:
                gain += scores[:, 1] - scores[:, 2]
        totals.append(gain / golds)
    return np.mean(totals, axis=0)


def compile_policies(data):
    training = select_profiles(data)
    best_arms = {arm: max((0, *(i for i, config in enumerate(CONFIGS) if config[0] == arm)),
                          key=lambda j: training[j]) for arm in ARMS}
    scopes = sorted({row[1] for rows, _ in data.values() for row in rows})
    scoped = {scope: int(np.argmax(select_profiles(data, scope))) for scope in scopes}
    return best_arms | {"global": int(np.argmax(training)), "byScope": scoped}


def fold_metrics(rows, policies):
    totals = defaultdict(Counter)
    applicable = defaultdict(Counter)
    scopes = defaultdict(Counter)
    for _, scope, golds, scores, active in rows:
        applicable["arms"].update(active)
        scopes[scope].update({"questions": 1, "golds": golds})
        options = {key: value if isinstance(value, int) else value[scope] for key, value in policies.items()}
        options.update({"default": 0, "sampledOracle": int(np.argmax(scores[:, 0]))})
        for arm, index in options.items():
            values = dict(zip(("hits", "gains", "losses", "cohortHits"), map(int, scores[index]), strict=True))
            totals[arm].update(values | {"golds": golds})
            if scope != "none":
                applicable[arm].update(values | {"golds": golds})
    return {"scopeCounts": scopes, "metrics": totals, "applicable": applicable}


def source_support(dataset):
    counts = {"all": Counter(), "explicit": Counter()}
    for row in dataset["rows"]:
        temporal = row["temporal"]
        candidates = temporal["candidates"]
        event = sum(c["event"] is not None for c in candidates)
        mentions = sum(bool(c["mentions"]) for c in candidates)
        values = {"queries": 1, "candidateOccurrences": len(candidates),
                  "withEventDay": event, "withStatementIntervals": mentions,
                  "queriesWithEventDay": int(event > 0), "queriesWithStatementIntervals": int(mentions > 0)}
        counts["all"].update(values)
        if temporal["query"] is not None:
            counts["explicit"].update(values)
    return counts


def main(args):
    baseline, capture, ranks, geometry, widening = map(
        read_json, (args.capture, args.temporal, args.folds, args.geometry, args.widening)
    )
    sha, temporal_sha = digest(args.capture), digest(args.temporal)
    assert baseline["revision"] == capture["revision"] == ranks["revision"] == geometry["revision"]
    assert baseline["indexId"] == capture["indexId"] and capture["temporalSchema"] == 1
    if args.verify_original_capture:
        assert sha == geometry["captureSha256"] == widening["captureSha256"]
    folds = defaultdict(dict)
    for row in ranks["rows"]:
        folds[row["dataset"]][row["id"]] = (row["userId"], row["fold"])
    data = {}
    for before, after in zip(baseline["datasets"], capture["datasets"], strict=True):
        name = before["dataset"]
        prior = prior_cases(geometry, widening, name, folds[name])
        data[name] = measure_dataset(before, after, folds[name], prior)
        print(name, "complete", flush=True)
    assert len(data) == baseline["completedDatasets"] == capture["completedDatasets"] == 5
    assert sum(len(c) for _, c in data.values()) == 243
    assert sum(c["previouslyBlocked94"] for _, cases in data.values() for c in cases) == 94
    policies = compile_policies(data)
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": baseline["revision"],
        "captureSha256": sha, "temporalCaptureSha256": temporal_sha,
        "geometrySha256": digest(args.geometry), "wideningSha256": digest(args.widening),
        "weights": WEIGHTS, "box": [0, WEIGHTS[-1]], "reservedFold": 4,
        "supportByDataset": {dataset["dataset"]: source_support(dataset) for dataset in capture["datasets"]},
        "policies": {key: CONFIGS[value] if isinstance(value, int) else
                     {scope: CONFIGS[index] for scope, index in value.items()}
                     for key, value in policies.items()},
        "byDataset": {name: {
            "discovery": fold_metrics([r for r in rows if r[0] < 4], policies),
            "heldOut": fold_metrics([r for r in rows if r[0] == 4], policies), "cohortCases": cases,
        } for name, (rows, cases) in data.items()},
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--capture", "--temporal", "--folds", "--geometry", "--widening", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--verify-original-capture", action="store_true")
    main(parser.parse_args())
