"""Compare rank at several cutoffs and isolate the effect of splitting existing scorecards."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
from hashlib import file_digest
import json
from pathlib import Path
from platform import python_version

import numpy as np
import scipy
from scipy.stats import qmc

from reachability import dominance_counts, exact_order, possible_candidates
from scorecards import CUTOFF, PROFILES, evidence_matrix, profile_prefixes

CUTOFFS = (5, 10, 20, 100)
COMPONENTS = (
    "retrieval", "recencyIntercept", "bm25f", "bm25Qtf", "intent", "coverage", "proximity",
    "recencyAmplitude", "turn", "chronology", "concept", "session", "temporal", "lineage",
)
GROUPS = np.array([0, 0, 1, 1, 1, 1, 1, 2, 3, 3, 3, 4, 4, 4])
TOLERANCE = 1e-12
SEED = 222
SOBOL_POWER = 8


def ranks_from_scores(scores):
    """Replay the greedy head and original-input tie break, then sort the common tail."""
    remaining = np.arange(len(scores))
    limit = min(len(scores), scores.shape[1])
    selected = []
    for k in range(min(25, limit)):
        winner = int(np.argmax(scores[remaining, k]))
        selected.append(int(remaining[winner]))
        remaining = np.delete(remaining, winner)
    if limit > 25:
        tail = np.argsort(-scores[remaining, 25], kind="stable")[:limit - 25]
        selected.extend(remaining[tail].tolist())
    return selected


def truncate(matrix, rank):
    left, values, right = np.linalg.svd(matrix, full_matrices=False)
    return (left[:, :rank] * values[:rank]) @ right[:rank]


def covered(gold, prefix):
    return gold[np.asarray(prefix, dtype=np.intp)].any(axis=0)


def margin_check(scores, approx, actual, compressed):
    """Evaluate margins on the remaining set given the previous original picks."""
    remaining = np.ones(len(scores), dtype=bool)
    error = np.abs(scores - approx)
    safe = ties = flips = 0
    for k, winner in enumerate(actual):
        slot = min(k, 25)
        eligible = remaining.copy()
        eligible[winner] = False
        if eligible.any():
            margin = scores[winner, slot] - np.max(scores[eligible, slot])
            gap = 2 * np.max(error[remaining, slot])
            safe += margin > gap + TOLERANCE
            ties += abs(margin) <= TOLERANCE
            rivals = np.flatnonzero(remaining)
            best = rivals[np.argmax(approx[rivals, slot])]
            flips += best != winner
            assert margin <= gap + TOLERANCE or best == winner
        remaining[winner] = False
    return {"safeMarginSlots": int(safe), "nearTieSlots": int(ties), "localWinnerChanges": int(flips),
            "changedPrefix": int(actual != compressed)}


def rank_metrics(row, a, gold, cohort, curves, cutoff, curve_four):
    actual = row["order"][:cutoff]
    before = covered(gold, actual)
    centered = a - a.mean(axis=0)
    scores = centered @ curves
    q, r = np.linalg.qr(centered, mode="reduced")
    approximations = {"curves": centered @ curve_four, "scores": q @ truncate(r @ curves, 4)}
    metrics = {
        "actual": {"golds": row["goldCount"], "hits": int(before.sum()), "slots": len(actual),
                   "cohortHits": int((before & cohort).sum())},
    }
    for mode, approx in approximations.items():
        prefix = ranks_from_scores(approx)
        after = covered(gold, prefix)
        metrics[mode] = {
            "hits": int(after.sum()), "gains": int((after & ~before).sum()),
            "losses": int((before & ~after).sum()), "cohortHits": int((after & cohort).sum()),
            **margin_check(scores, approx, actual, prefix),
        }
    return metrics


def component_spaces(a, components):
    return {
        "grouped": a,
        "splitFineTurnSession": np.column_stack((a[:, 0], components[:, 2:])),
        "splitRecencyIntercept": components,
    }


def profiles_for(groups):
    # Include the old tied profiles, then independently vary each eligible term.
    tied = np.column_stack([PROFILES[:, g - 1] if g else np.ones(len(PROFILES)) for g in groups[1:]])
    free = qmc.Sobol(d=tied.shape[1], scramble=True, seed=SEED).random_base2(SOBOL_POWER) + 0.5
    return np.vstack((tied, free))


def cohort_labels(a, gold):
    targets = np.flatnonzero(gold.any(axis=1))
    blocked = dominance_counts(a, targets) >= CUTOFF
    return gold.any(axis=0) & ~gold[targets[~blocked]].any(axis=0)


def prior_cases(geometry, widening, name, folds):
    """Index the frozen 243-annotation cohort and mark the 94 scale-blocked cases."""
    hits = {(row["query"], row["gold"]): row["bySpace"]["splitFineTurnSession"][-1][0]
            for row in widening["byDataset"][name]["cohortCases"]}
    rows = defaultdict(dict)
    for row in geometry["byDataset"][name]["cohortCases"]:
        key = (row["query"], row["gold"])
        assert row["fold"] == folds[row["query"]][1]
        rows[key[0]][key[1]] = row["spaces"]["splitFineTurnSession"]["minDominators"] < CUTOFF and not hits[key]
    return rows


def geometry_counts(a, curves, profiles, prefixes, gold, cohort):
    evidence = gold[:, cohort]
    targets = np.flatnonzero(evidence.any(axis=1))
    dominates = dominance_counts(a, targets)
    sensitive = dominance_counts(a, targets, TOLERANCE)
    any_positive = evidence[targets[dominates < CUTOFF]].any(axis=0)
    robust = evidence[targets[sensitive < CUTOFF]].any(axis=0)
    box = evidence[targets[possible_candidates(a, curves, targets)]].any(axis=0)
    matches = evidence[prefixes].any(axis=1)
    witness_ids = np.full(evidence.shape[1], -1, dtype=int)
    for profile_id in np.flatnonzero(matches.any(axis=1)):
        missing = witness_ids < 0
        if not np.any(matches[profile_id] & missing):
            continue
        witness = exact_order(a, curves, profiles[profile_id])
        witness_ids[missing & covered(evidence, witness)] = profile_id
    verified = witness_ids >= 0
    assert np.all(~verified | (box & any_positive))
    metrics = {
        "cohort": int(cohort.sum()), "dominanceEscaped": int(any_positive.sum()),
        "stableDominanceEscaped": int(robust.sum()), "boxScreenSurvivors": int(box.sum()),
        "witnessedEvidence": int(verified.sum()),
    }
    cases = {
        int(label): {
            "minDominators": int(dominates[evidence[targets, i]].min()),
            "minDominatorsNearTies": int(sensitive[evidence[targets, i]].min()),
            "passesBoxScreen": bool(box[i]),
            "witnessProfile": int(witness_ids[i]) if verified[i] else None,
        }
        for i, label in enumerate(np.flatnonzero(cohort))
    }
    return metrics, cases


def assert_frozen_row(original, observed):
    for key in ("id", "userId", "features", "curves", "matches", "order", "goldCount", "scored"):
        assert original[key] == observed[key], (key, original["id"])


def assert_capture_row(original, observed):
    assert_frozen_row(original, observed)
    components = np.asarray(observed["components"], dtype=np.float64)
    a = np.asarray(original["features"], dtype=np.float64)
    assert components.shape == (len(a), len(COMPONENTS)) and np.all(np.isfinite(components))
    reconstructed = np.column_stack([components[:, GROUPS == j].sum(axis=1) for j in range(5)])
    assert np.allclose(reconstructed, a, rtol=0, atol=TOLERANCE), original["id"]
    return a, components


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(path):
    with path.open("rb") as handle:
        return file_digest(handle, "sha256").hexdigest()


def prepare_geometry(curves):
    groups = {"grouped": np.arange(5), "splitFineTurnSession": GROUPS[1:],
              "splitRecencyIntercept": GROUPS}
    spaces = {k: (curves[:, g], profiles_for(g)) for k, g in groups.items()}
    slots = {k: np.vstack((curves[:25], np.repeat(curves[25:26], 75, axis=0)))[:k].T
             for k in CUTOFFS}
    return spaces, {k: (slot, truncate(slot, 4)) for k, slot in slots.items()}


def update_rank(totals, row, a, gold, cohort, slots):
    for k, (curves, curve_four) in slots.items():
        results = rank_metrics(row, a, gold, cohort, curves, k, curve_four)
        for mode, metrics in results.items():
            totals[str(k)][mode].update(metrics)


def study_dataset(before, after, folds, prepared, expected_cohort):
    spaces, slots = prepared
    assert before["dataset"] == after["dataset"] and before["sha256"] == after["sha256"]
    assert len(before["rows"]) == len(after["rows"]) > 0
    by_fold = {k: defaultdict(Counter) for k in ("discovery", "heldOut")}
    rank = {k: defaultdict(lambda: defaultdict(Counter)) for k in by_fold}
    rewards = {k: defaultdict(list) for k in by_fold}
    cases = []
    for original, observed in zip(before["rows"], after["rows"], strict=True):
        a, components = assert_capture_row(original, observed)
        user, index = folds[original["id"]]
        assert user == original["userId"] and 0 <= index <= 4
        fold = "heldOut" if index == 4 else "discovery"
        gold = evidence_matrix(original)
        cohort = cohort_labels(a, gold)
        query_cases = {int(i): {} for i in np.flatnonzero(cohort)}
        update_rank(rank[fold], original, a, gold, cohort, slots)
        for space, matrix in component_spaces(a, components).items():
            curves, profiles = spaces[space]
            prefixes = profile_prefixes(matrix, curves, profiles)
            actual = original["order"][:CUTOFF]
            stats, annotations = geometry_counts(matrix, curves, profiles, prefixes, gold, cohort)
            stats["identityPrefixChanges"] = int(prefixes[0].tolist() != actual)
            stats["golds"] = original["goldCount"]
            stats["actualHits"] = int(covered(gold, actual).sum())
            by_fold[fold][space].update(stats)
            hits = gold[prefixes].any(axis=1)
            rewards[fold][space].append(np.column_stack((hits.sum(axis=1), hits[:, cohort].sum(axis=1))))
            for label, annotation in annotations.items():
                query_cases[label][space] = annotation
        cases.extend({"query": original["id"], "fold": index, "gold": label, "spaces": arms}
                     for label, arms in query_cases.items())
    assert sum(v["grouped"]["cohort"] for v in by_fold.values()) == expected_cohort
    return (dict(by_fold), rank,
            {fold: {space: np.stack(items) for space, items in result.items()}
             for fold, result in rewards.items()}, cases)


def select_profile(datasets, space):
    train = [rewards["discovery"][space][:, :, 0].sum(axis=0) / groups["discovery"][space]["golds"]
             for groups, _, rewards, _ in datasets.values()]
    return int(np.argmax(np.mean(train, axis=0)))


def summarize(datasets, spaces):
    chosen = {space: select_profile(datasets, space) for space in spaces}
    results = {}
    for name, (groups, rank, rewards, cases) in datasets.items():
        results[name] = {"split": groups, "rank": rank, "cohortCases": cases}
        for fold, group in groups.items():
            for space, metrics in group.items():
                hits = rewards[fold][space]
                pos = chosen[space]
                metrics["globalReplayHits"] = int(hits[:, pos, 0].sum())
                metrics["globalCohortHits"] = int(hits[:, pos, 1].sum())
                metrics["oracleReplayHits"] = int(hits[:, :, 0].max(axis=1).sum())
    return chosen, results


def main(args):
    reference = read_json(args.reference)
    before, after, ranks = map(read_json, (args.capture, args.components, args.folds))
    capture_digest = digest(args.capture)
    if args.verify_original_capture:
        assert capture_digest == reference["captureSha256"]
    assert before["revision"] == after["revision"] == ranks["revision"] == reference["revision"]
    assert before["indexId"] == after["indexId"] == reference["indexId"]
    assert tuple(after["componentNames"]) == COMPONENTS
    assert before["completedDatasets"] == after["completedDatasets"] == 5
    folds = defaultdict(dict)
    for row in ranks["rows"]:
        folds[row["dataset"]][row["id"]] = (row["userId"], row["fold"])
    curves = before["datasets"][0]["rows"][0]["curves"]
    assert all(row["curves"] == curves for dataset in before["datasets"] for row in dataset["rows"])
    spaces, slots = prepare_geometry(np.asarray(curves))
    datasets = {}
    for original, observed in zip(before["datasets"], after["datasets"], strict=True):
        name = original["dataset"]
        expected = reference["byDataset"][name]["unreachableWithAnyPositiveCurves"]
        datasets[name] = study_dataset(original, observed, folds[name], (spaces, slots), expected)
        print(name, "complete", flush=True)
    chosen, results = summarize(datasets, spaces)
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": before["revision"],
        "captureSha256": capture_digest, "componentCaptureSha256": digest(args.components),
        "runtime": {"python": python_version(), "numpy": np.__version__, "scipy": scipy.__version__},
        "cutoffs": CUTOFFS, "dominanceSensitivity": TOLERANCE, "sobolSeed": SEED,
        "profiles": {k: len(v[1]) for k, v in spaces.items()}, "reservedFold": 4,
        "negativeRank4CurveCoefficients": {k: int((v[1] < 0).sum()) for k, v in slots.items()},
        "chosenProfiles": {k: {"index": i, "weights": spaces[k][1][i].tolist()} for k, i in chosen.items()},
        "byDataset": results,
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--capture", "--components", "--folds", "--reference", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--verify-original-capture", action="store_true")
    main(parser.parse_args())
