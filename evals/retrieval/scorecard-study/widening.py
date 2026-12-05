"""Measure positive weight expansion on the frozen #221 dominance cohort."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from platform import python_version

import numpy as np
import scipy
from scipy.stats import qmc

from geometry import (
    COMPONENTS, GROUPS, assert_capture_row, cohort_labels, component_spaces, covered, digest,
    profiles_for, read_json,
)
from reachability import CARDS, exact_order, possible_candidates
from scorecards import CUTOFF, evidence_matrix, profile_prefixes

BOXES = ((0.5, 1.5), (0.25, 4), (0.0625, 16), (0.015625, 64))
MODES = {"grouped": np.arange(5), "splitFineTurnSession": GROUPS[1:]}
FOLDS = ("discovery", "heldOut")
SEED = 223
SOBOL_POWER = 8


def axes(dimensions, box):
    rows = []
    for j in range(dimensions):
        for endpoint in box:
            row = np.ones(dimensions)
            row[j] = endpoint
            rows.append(row)
    return np.asarray(rows)


def library(groups):
    dimensions = len(groups) - 1
    unit = qmc.Sobol(d=dimensions, scramble=True, seed=SEED).random_base2(SOBOL_POWER)
    batches = [profiles_for(groups)]
    for box in BOXES[1:]:
        # Measure multiplicative changes symmetrically around the default profile.
        power = np.log2(box[1])
        batches.extend((axes(dimensions, box), np.exp2((2 * unit - 1) * power)))
    return np.unique(np.vstack(batches), axis=0)


def profile_sets(curves):
    grouped = library(MODES["grouped"])
    frames = {}
    for name, groups in MODES.items():
        own = library(groups)
        shared = grouped[:, groups[1:] - 1]
        profiles = np.unique(np.vstack((np.ones(len(groups) - 1), own, shared)), axis=0)
        eligible = [np.flatnonzero(np.all((profiles >= lo) & (profiles <= hi), axis=1))
                    for lo, hi in BOXES]
        # Prefer the current profile on ties during discovery selection.
        identity = np.flatnonzero(np.all(profiles == 1, axis=1))[0]
        eligible = [np.r_[identity, ids[ids != identity]] for ids in eligible]
        frames[name] = curves[:, groups], profiles, eligible
    return frames


def exact_hits(matrix, curves, profiles, evidence, cache, profile_id):
    if profile_id not in cache:
        prefix = exact_order(matrix, curves, profiles[profile_id])
        cache[profile_id] = covered(evidence, prefix)
    return cache[profile_id]


def survey_box(matrix, frame, evidence, rounded, targets, cache, level):
    curves, profiles, ranges = frame
    eligible = ranges[level]
    admissible = evidence[targets[possible_candidates(matrix, curves, targets, BOXES[level])]].any(axis=0)
    first = {}
    together = 0
    for index in eligible[np.flatnonzero(rounded[eligible].any(axis=1))]:
        visited = np.array([j in first for j in range(evidence.shape[1])])
        # Verify new items and any profile that might raise the joint witness.
        if not np.any(rounded[index] & ~visited) and rounded[index].sum() <= together:
            continue
        found = exact_hits(matrix, curves, profiles, evidence, cache, index)
        assert np.all(~found | admissible)
        for label in np.flatnonzero(found):
            first.setdefault(int(label), int(index))
        together = max(together, int(found.sum()))
    return admissible, first, together


def measure_cohort(matrix, frame, hits, gold, cohort):
    evidence = gold[:, cohort]
    rounded = hits[:, cohort]
    targets = np.flatnonzero(evidence.any(axis=1))
    cache = {}
    per_box = []
    for level in range(len(BOXES)):
        admissible, first, joint = survey_box(matrix, frame, evidence, rounded, targets, cache, level)
        per_box.append((admissible, first, joint))
    for (before, old, old_joint), (after, new, new_joint) in zip(per_box, per_box[1:]):
        assert np.all(~before | after) and old.keys() <= new.keys() and old_joint <= new_joint
    curves, profiles, _ = frame
    changed = profiles != 1
    one_coordinate = (changed.sum(axis=1) == 1) & rounded.any(axis=1)
    axis_evidence = np.zeros((profiles.shape[1], evidence.shape[1]), dtype=bool)
    for index in np.flatnonzero(one_coordinate):
        coordinate = int(np.flatnonzero(changed[index])[0])
        axis_evidence[coordinate] |= exact_hits(matrix, curves, profiles, evidence, cache, index)
    return per_box, axis_evidence


def measure_dataset(baseline, observed, folds, reference, frames):
    fields = {fold: defaultdict(Counter) for fold in FOLDS}
    totals = {fold: {} for fold in FOLDS}
    axis_totals = {fold: defaultdict(Counter) for fold in FOLDS}
    detail = defaultdict(dict)
    expected = {(c["query"], c["gold"]): c for c in reference["cohortCases"]}
    seen = set()
    for original, raw in zip(baseline, observed, strict=True):
        a, components = assert_capture_row(original, raw)
        user, index = folds[original["id"]]
        assert user == original["userId"] and 0 <= index <= 4
        fold = "heldOut" if index == 4 else "discovery"
        gold = evidence_matrix(original)
        cohort = cohort_labels(a, gold)
        keys = [(original["id"], int(label)) for label in np.flatnonzero(cohort)]
        assert all(expected[key]["fold"] == index and key not in seen for key in keys)
        seen.update(keys)
        matrices = component_spaces(a, components)
        for mode, frame in frames.items():
            matrix = matrices[mode]
            groups = None if mode == "grouped" else MODES[mode]
            prefixes = profile_prefixes(matrix, frame[0], frame[1], groups=groups)
            hits = gold[prefixes].any(axis=1)
            rewards = np.column_stack((hits.sum(axis=1), hits[:, cohort].sum(axis=1)))
            if mode not in totals[fold]:
                totals[fold][mode] = np.zeros_like(rewards)
            totals[fold][mode] += rewards
            found, axis_evidence = measure_cohort(matrix, frame, hits, gold, cohort) if keys else (None, None)
            if axis_evidence is not None:
                axes_for_mode = axis_totals[fold][mode]
                axes_for_mode.update({int(j): int(n) for j, n in enumerate(axis_evidence.sum(axis=1))})
            for level, ids in enumerate(frame[2]):
                metric = fields[fold][(mode, level)]
                metric.update({"golds": original["goldCount"], "cohort": len(keys),
                               "defaultHits": int(rewards[ids[0], 0]),
                               "oracleSampledHits": int(rewards[ids, 0].max())})
                if found is None:
                    continue
                admissible, first, joint = found[level]
                metric.update({"boxUpper": int(admissible.sum()), "witnessed": len(first),
                               "jointWitnesses": joint})
                for label, key in enumerate(keys):
                    if level == 0:
                        assert admissible[label] == expected[key]["spaces"][mode]["passesBoxScreen"]
                    detail[key].setdefault(mode, []).append((bool(admissible[label]), first.get(label)))
    assert seen == expected.keys()
    return fields, totals, detail, axis_totals


def summarize(datasets, frames):
    chosen = {}
    chosen_cohort = {}
    for mode, (_, _, levels) in frames.items():
        for level, ids in enumerate(levels):
            train = [totals["discovery"][mode][ids, 0] / fields["discovery"][(mode, level)]["golds"]
                     for fields, totals, _, _ in datasets.values()]
            macro = np.mean(train, axis=0)
            rescued = np.sum([totals["discovery"][mode][ids, 1]
                              for _, totals, _, _ in datasets.values()], axis=0)
            chosen[mode, level] = int(ids[np.argmax(macro)])
            best = np.flatnonzero(rescued == rescued.max())
            chosen_cohort[mode, level] = int(ids[best[np.argmax(macro[best])]])
    reports = {}
    chronology = COMPONENTS[2:].index("chronology")
    profiles = frames["splitFineTurnSession"][1]
    boosts = np.ones((len(BOXES) - 1, profiles.shape[1]))
    boosts[:, chronology] = [hi for _, hi in BOXES[1:]]
    chronology_indices = [int(np.flatnonzero(np.all(profiles == boost, axis=1))[0]) for boost in boosts]
    for name, (fields, totals, detail, axis_totals) in datasets.items():
        for fold in FOLDS:
            for key, metric in fields[fold].items():
                mode, _ = key
                hits, cohort_hits = totals[fold][mode][chosen[key]]
                targeted_hits, targeted_cohort = totals[fold][mode][chosen_cohort[key]]
                metric.update({
                    "selectedHits": int(hits), "selectedCohortHits": int(cohort_hits),
                    "cohortSelectedHits": int(targeted_hits), "cohortSelectedCohortHits": int(targeted_cohort),
                })
        reports[name] = {
            "metrics": {fold: {mode: [fields[fold][mode, i] for i in range(len(BOXES))]
                               for mode in frames} for fold in FOLDS},
            "axisWitnessCounts": axis_totals,
            "chronologyEndpointReplays": {
                fold: [{"hits": int(hits), "cohort": int(cohort)}
                       for hits, cohort in totals[fold]["splitFineTurnSession"][chronology_indices]]
                for fold in FOLDS
            },
            "cohortCases": [{"query": query, "gold": gold, "bySpace": results}
                            for (query, gold), results in sorted(detail.items())],
        }
    return chosen, chosen_cohort, reports


def main(args):
    reference = read_json(args.reference)
    before, after, ranks = map(read_json, (args.capture, args.components, args.folds))
    before_sha, after_sha = map(digest, (args.capture, args.components))
    if args.verify_original_captures:
        assert before_sha == reference["captureSha256"] and after_sha == reference["componentCaptureSha256"]
    assert before["revision"] == after["revision"] == ranks["revision"] == reference["revision"]
    assert before["indexId"] == after["indexId"] and tuple(after["componentNames"]) == COMPONENTS
    folds = defaultdict(dict)
    for row in ranks["rows"]:
        folds[row["dataset"]][row["id"]] = (row["userId"], row["fold"])
    curves = before["datasets"][0]["rows"][0]["curves"]
    frames = profile_sets(np.asarray(curves))
    datasets = {}
    for original, observed in zip(before["datasets"], after["datasets"], strict=True):
        name = original["dataset"]
        assert name == observed["dataset"] and original["sha256"] == observed["sha256"]
        assert all(row["curves"] == curves for row in original["rows"])
        datasets[name] = measure_dataset(
            original["rows"], observed["rows"], folds[name], reference["byDataset"][name], frames,
        )
        print(name, "complete", flush=True)
    assert len(datasets) == before["completedDatasets"] == after["completedDatasets"] == 5
    chosen, chosen_cohort, reports = summarize(datasets, frames)
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": before["revision"],
        "captureSha256": before_sha, "componentCaptureSha256": after_sha,
        "runtime": {"python": python_version(), "numpy": np.__version__, "scipy": scipy.__version__},
        "boxes": BOXES, "sobolSeed": SEED, "sobolPerExpansion": 2**SOBOL_POWER,
        "reservedFold": 4,
        "columns": {"grouped": CARDS[1:], "splitFineTurnSession": COMPONENTS[2:]},
        "profilesPerBox": {mode: [len(ids) for ids in frame[2]] for mode, frame in frames.items()},
        "globalProfiles": {mode: [frames[mode][1][chosen[mode, i]].tolist() for i in range(len(BOXES))]
                           for mode in frames},
        "cohortProfiles": {mode: [frames[mode][1][chosen_cohort[mode, i]].tolist() for i in range(len(BOXES))]
                           for mode in frames},
        "byDataset": reports,
    }
    # Keep the weights needed to independently replay each cited witness.
    for mode, (_, profiles, _) in frames.items():
        witnessed = {profile for result in reports.values() for label in result["cohortCases"]
                     for _, profile in label["bySpace"][mode] if profile is not None}
        report.setdefault("witnessProfiles", {})[mode] = {i: profiles[i].tolist() for i in sorted(witnessed)}
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--capture", "--components", "--folds", "--reference", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--verify-original-captures", action="store_true")
    main(parser.parse_args())
