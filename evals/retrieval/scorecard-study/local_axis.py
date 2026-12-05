"""Enumerate exact chronology-score transitions on the #221 dominance cohort."""
import argparse
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from fractions import Fraction
import json
from math import lcm
from pathlib import Path

import numpy as np

from geometry import COMPONENTS, assert_capture_row, component_spaces, covered, digest, read_json
from prefix_lp import decide, prefix_region
from reachability import exact_order
from scorecards import CUTOFF, evidence_matrix, profile_prefixes
from widening import BOXES, MODES

SPACE = "splitFineTurnSession"
COORDINATE = COMPONENTS[2:].index("chronology")


def scaled_integers(values):
    """Use one exact common dyadic denominator for all captured binary64 entries."""
    ratios = [float(value).as_integer_ratio() for value in values.flat]
    scale = max(denominator for _, denominator in ratios)
    return np.array([n * (scale // d) for n, d in ratios], dtype=object).reshape(values.shape)


def affine_scores(a, curves, coordinate):
    """Return intercept and slope integers with the same implicit positive scale."""
    coefficients = scaled_integers(a)
    weights = scaled_integers(curves)
    source = coordinate + 1  # Column zero is the fixed base.
    slopes = weights[:, source, None] * coefficients[None, :, source]
    intercepts = weights @ coefficients.T - slopes
    return intercepts.tolist(), slopes.tolist()


def rank_affine(intercepts, slopes, x, right=False):
    """At a boundary, break exact ties by input index; just to its right, by slope first."""
    remaining = list(range(len(intercepts[0])))
    prefix = []
    for a, b in zip(intercepts, slopes):
        if not remaining:
            break
        winner = max(remaining, key=lambda i: (a[i] * x.denominator + b[i] * x.numerator,
                                               b[i] if right else 0))
        prefix.append(winner)
        remaining.remove(winner)
    return prefix


def next_boundary(intercepts, slopes, prefix, x, end):
    """Find the first future crossing with a winner under the current prefix."""
    remaining = set(range(len(intercepts[0])))
    n, d = end.numerator, end.denominator
    crossing = None
    for k, i in enumerate(prefix):
        remaining.remove(i)
        a, b = intercepts[k], slopes[k]
        for j in sorted(remaining):
            denominator = b[j] - b[i]
            if denominator <= 0:
                continue
            numerator = a[i] - a[j]
            assert numerator * x.denominator > x.numerator * denominator
            if numerator * d < n * denominator or (crossing is None and numerator * d == n * denominator):
                n, d = numerator, denominator
                crossing = [k + 1, i, j]
    return Fraction(n, d), crossing


@dataclass
class Atom:
    lower: Fraction
    upper: Fraction
    prefix: list[int]
    entering_tie: list[int] | None

    @property
    def point(self):
        return self.lower == self.upper


def sweep(intercepts, slopes, start, end):
    """Visit each open greedy-prefix cell and each boundary point on the axis."""
    tie = None
    while True:
        yield Atom(start, start, rank_affine(intercepts, slopes, start), tie)
        if start == end:
            return
        prefix = rank_affine(intercepts, slopes, start, right=True)
        stop, next_tie = next_boundary(intercepts, slopes, prefix, start, end)
        yield Atom(start, stop, prefix, tie)
        start, tie = stop, next_tie


def sweepable_labels(intercepts, slopes, gold, upper):
    """At both endpoint weights, at least k guaranteed rivals exclude a slot k."""
    targets = np.flatnonzero(gold.any(axis=1))
    valid = np.zeros(len(targets), dtype=bool)
    base, slope = np.asarray(intercepts, dtype=object), np.asarray(slopes, dtype=object)
    end = base + upper * slope
    for k, (at_zero, at_max) in enumerate(zip(base, end)):
        guaranteed = (at_zero[:, None] > at_zero[None, targets]) & (at_max[:, None] > at_max[None, targets])
        valid |= guaranteed.sum(axis=0) <= k
    return gold[targets[valid]].any(axis=0)


def bounded_axis_cohort(a, b, values, gold, labels, baseline, expected, upper):
    """Exact cohort reachability when adding one position-independent score to the default."""
    evidence = gold[:, labels]
    matrix = np.column_stack((a, values))
    curves = np.column_stack((b, np.ones(len(b))))
    intercepts, slopes = affine_scores(matrix, curves, coordinate=a.shape[1] - 1)
    admissible = sweepable_labels(intercepts, slopes, evidence, upper)
    if not admissible.any():
        return admissible, {}
    assert rank_affine(intercepts, slopes, Fraction(0)) == expected
    results = {}
    for atom in sweep(intercepts, slopes, Fraction(0), Fraction(upper)):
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


def append_range(ranges, lower, upper, point, **details):
    if ranges and ranges[-1]["upper"] == str(lower) and (ranges[-1]["upperClosed"] or point):
        ranges[-1]["upper"] = str(upper)
        ranges[-1]["upperClosed"] = point
        return
    ranges.append({
        "lower": str(lower), "upper": str(upper), "lowerClosed": point, "upperClosed": point, **details,
    })


def analyse_axis(a, curves, gold, labels, lower, upper, expected_order):
    intercepts, slopes = affine_scores(a, curves, COORDINATE)
    baseline_prefix = rank_affine(intercepts, slopes, Fraction(1))
    assert baseline_prefix == expected_order
    baseline = covered(gold, baseline_prefix)
    results = {label: {"ranges": [], "losslessRanges": []} for label in labels}
    cells = 0
    for atom in sweep(intercepts, slopes, lower, upper):
        cells += not atom.point
        hits = covered(gold, atom.prefix)
        lossless = not np.any(baseline & ~hits)
        for label in labels:
            if hits[label]:
                rank = next(k for k, i in enumerate(atom.prefix, 1) if gold[i, label])
                details = {"entryTransition": atom.entering_tie, "entryRank": rank,
                           "entryPrefix": atom.prefix[:rank]}
                append_range(results[label]["ranges"], atom.lower, atom.upper, atom.point, **details)
                if lossless:
                    append_range(results[label]["losslessRanges"], atom.lower, atom.upper, atom.point, **details)
    return results, cells


def contains(span, x):
    lower, upper = Fraction(span["lower"]), Fraction(span["upper"])
    return (lower < x or (lower == x and span["lowerClosed"])) and (
        x < upper or (x == upper and span["upperClosed"]))


def intersects(span, box):
    lower = max(Fraction(span["lower"]), Fraction(box[0]))
    upper = min(Fraction(span["upper"]), Fraction(box[1]))
    return lower < upper or (lower == upper and contains(span, lower))


def best_shared_multiplier(results, box, key):
    """Evaluate coverage on the common refinement of all annotation hit intervals."""
    lo, hi = map(Fraction, box)
    boundaries = {lo, hi}
    for case in results:
        for span in case[key]:
            boundaries.update(x for x in (Fraction(span["lower"]), Fraction(span["upper"])) if lo < x < hi)
    ordered = sorted(boundaries)
    best = {"hits": -1, "witness": str(lo), "ranges": []}
    pieces = [(x, x) for x in ordered] + list(zip(ordered, ordered[1:]))
    for lower, upper in sorted(pieces):
        x = (lower + upper) / 2
        hits = sum(any(contains(span, x) for span in case[key]) for case in results)
        if hits > best["hits"]:
            best = {"hits": hits, "witness": str(x), "ranges": []}
        if hits == best["hits"]:
            append_range(best["ranges"], lower, upper, lower == upper)
    return best


def witness_ranks(matrix, curves, weights, target):
    factors = [Fraction(1), *map(Fraction, weights)]
    scale = lcm(*(weight.denominator for weight in factors))
    integers = np.array([w.numerator * (scale // w.denominator) for w in factors], dtype=object)
    scores = scaled_integers(curves) @ (scaled_integers(matrix) * integers).T
    zero = np.zeros_like(scores)
    exact = rank_affine(scores.tolist(), zero.tolist(), Fraction(0))
    profile = np.array([[float(w) for w in factors[1:]]])
    rounded = profile_prefixes(matrix, curves, profile, groups=MODES[SPACE])[0]
    return {key: next((k for k, i in enumerate(prefix, 1) if target[i]), None)
            for key, prefix in (("greedyRank", exact), ("roundedRank", rounded))}


def check_prefix(matrix, curves, target, source, prefix):
    result = decide(prefix_region(matrix, curves, prefix, box=BOXES[2]))
    output = {"from": source, "prefix": prefix, **result}
    if result["status"] == "feasible":
        output.update(witness_ranks(matrix, curves, result["weights"], target))
        assert output["greedyRank"] is not None
        return output
    last = decide(prefix_region(matrix, curves, prefix, last_only=True, box=BOXES[2]))
    if last["status"] == "feasible":
        last.update(witness_ranks(matrix, curves, last["weights"], target))
    output["slotOnly"] = last
    return output


def fixed_prefix_probes(matrix, curves, gold, case, result, reference):
    label = case["gold"]
    known = case["bySpace"][SPACE]
    if not known[2][0] or known[2][1] is not None or any(intersects(s, BOXES[2]) for s in result["ranges"]):
        return []
    prefixes = [("axis", result["ranges"][0]["entryPrefix"])]
    weights = np.asarray(reference["witnessProfiles"][SPACE][str(known[-1][1])])
    sampled = exact_order(matrix, curves, weights)
    rank = next(k for k, i in enumerate(sampled, 1) if gold[i, label])
    if sampled[:rank] != prefixes[0][1]:
        prefixes.append(("sample", sampled[:rank]))
    return [check_prefix(matrix, curves, gold[:, label], source, prefix) for source, prefix in prefixes]


def measure_dataset(source, observed, cases, folds, reference):
    eligible = defaultdict(list)
    for case in cases:
        if case["bySpace"][SPACE][-1][0]:
            eligible[case["query"]].append(case)
    output = []
    cells = {}
    for before, after in zip(source, observed, strict=True):
        if before["id"] not in eligible:
            continue
        user, fold = folds[before["id"]]
        assert user == before["userId"] and 0 <= fold <= 4
        a, components = assert_capture_row(before, after)
        matrix = component_spaces(a, components)[SPACE]
        curves = np.asarray(before["curves"], dtype=np.float64)[:CUTOFF, MODES[SPACE]]
        gold = evidence_matrix(before)
        queries = eligible.pop(before["id"])
        labels = [case["gold"] for case in queries]
        results, cells[before["id"]] = analyse_axis(
            matrix, curves, gold, labels, *map(Fraction, BOXES[-1]), before["order"][:CUTOFF],
        )
        for case in queries:
            result = results[case["gold"]]
            assert result["ranges"], "Prior chronology witness must survive exact sweep"
            fixed = fixed_prefix_probes(matrix, curves, gold, case, result, reference)
            output.append({
                "query": before["id"], "gold": case["gold"], "fold": fold,
                **result, "fixedPrefixProbes16": fixed,
            })
    assert not eligible
    return {"axisCellsByQuery": cells, "cases": output}


def summarize(by_dataset, reference):
    cases = [case for d in by_dataset.values() for case in d["cases"]]
    all_cases = [case for d in reference["byDataset"].values() for case in d["cohortCases"]]
    assert len(cases) == sum(case["bySpace"][SPACE][-1][0] for case in all_cases)
    levels = []
    for i, box in enumerate(BOXES):
        exact_axis = sum(any(intersects(span, box) for span in c["ranges"]) for c in cases)
        lossless_axis = sum(any(intersects(span, box) for span in c["losslessRanges"]) for c in cases)
        new = {(name, c["query"], c["gold"]) for name, sample in by_dataset.items() for c in sample["cases"]
               if any(intersects(span, box) for span in c["ranges"]) or
               (i >= 2 and any(p.get("greedyRank") or p.get("slotOnly", {}).get("greedyRank")
                               for p in c["fixedPrefixProbes16"]))}
        old = {(name, c["query"], c["gold"]) for name, sample in reference["byDataset"].items()
               for c in sample["cohortCases"] if c["bySpace"][SPACE][i][1] is not None}
        upper = sum(c["bySpace"][SPACE][i][0] for c in all_cases)
        assert len(new | old) <= upper
        levels.append({"box": box, "axisReachable": exact_axis, "losslessAxisReachable": lossless_axis,
                       "oneCommonMultiplier": best_shared_multiplier(cases, box, "ranges"),
                       "oneCommonLosslessMultiplier": best_shared_multiplier(cases, box, "losslessRanges"),
                       "modelLower": len(new | old), "modelUpper": upper})
    return levels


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
    result = {}
    for original, observed in zip(before["datasets"], after["datasets"], strict=True):
        name = original["dataset"]
        assert name == observed["dataset"] and original["sha256"] == observed["sha256"]
        cases = reference["byDataset"][name]["cohortCases"]
        result[name] = measure_dataset(original["rows"], observed["rows"], cases, folds[name], reference)
    assert len(result) == before["completedDatasets"] == after["completedDatasets"] == 5
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": before["revision"],
        "captureSha256": before_sha, "componentCaptureSha256": after_sha,
        "referenceSha256": digest(args.reference), "coordinate": "chronology",
        "levels": summarize(result, reference), "byDataset": result,
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["levels"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--capture", "--components", "--folds", "--reference", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--verify-original-captures", action="store_true")
    main(parser.parse_args())
