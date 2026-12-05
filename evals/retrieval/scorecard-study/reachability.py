"""Measure the reachability of frozen #221 scorecards with one continuous weight box."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
from fractions import Fraction
from hashlib import file_digest, sha256
import json
from pathlib import Path
from platform import python_version

import numpy as np
import scipy
import sympy
from scipy.stats import qmc

from prefix_lp import decide, prefix_region
from scorecards import CUTOFF, PROFILES, evidence_matrix, profile_prefixes

SEED = 221
LOG2_SAMPLES = 8
RELATIVE_RANK = 1e-6
CARDS = ["base", "fine", "recency", "turn", "session"]


def exact_order(a, curves, profile):
    """Outward binary64 intervals filter contenders; rationals break overlaps."""
    limit = min(CUTOFF, len(a))
    low = np.repeat(a[None, :, 0], limit, axis=0)
    high = low.copy()
    for j in range(1, a.shape[1]):
        # Weights and curves are nonnegative. Each rounded operation is enclosed.
        product = profile[j - 1] * a[:, j]
        b = curves[:limit, j, None]
        low = np.nextafter(low + np.nextafter(b * np.nextafter(product, -np.inf), -np.inf), -np.inf)
        high = np.nextafter(high + np.nextafter(b * np.nextafter(product, np.inf), np.inf), np.inf)
    used = np.zeros(len(a), dtype=bool)
    order = []
    for k in range(limit):
        contenders = np.flatnonzero((~used) & (high[k] >= np.max(low[k, ~used])))
        if len(contenders) == 1:
            winner = int(contenders[0])
        else:
            multipliers = (Fraction(1), *(Fraction(float(curves[k, j])) * Fraction(float(profile[j - 1]))
                                          for j in range(1, a.shape[1])))
            winner = int(max(contenders, key=lambda i: sum(
                Fraction(float(value)) * weight for value, weight in zip(a[i], multipliers)
            )))
        used[winner] = True
        order.append(winner)
    return order


def possible_candidates(a, curves, targets, box=(0.5, 1.5)):
    """Return candidates surviving the necessary all-weights dominance screen."""
    if not len(targets):
        return np.empty(0, dtype=bool)
    d = np.nextafter(a[:, None, :] - a[None, targets, :], -np.inf)
    possible = np.zeros(len(targets), dtype=bool)
    for k, b in enumerate(curves[:CUTOFF]):
        margin = d[:, :, 0].copy()
        for j in range(1, a.shape[1]):
            term = np.nextafter(d[:, :, j] * b[j], -np.inf)
            term = np.nextafter(term * np.where(term < 0, box[1], box[0]), -np.inf)
            margin = np.nextafter(margin + term, -np.inf)
        outrankers = (margin > 0).sum(axis=0)
        possible |= outrankers <= k
    return possible


def numerical_rank(matrix):
    values = np.linalg.svd(matrix, compute_uv=False)
    return int(np.count_nonzero(values > RELATIVE_RANK * values[0])), values


def dominance_counts(a, targets, tolerance=0):
    """Count strict dominators, optionally admitting near-ties in the weak comparisons."""
    lower = a[None, targets, :]
    upper = a[:, None, :]
    dominates = np.all(upper >= lower - tolerance, axis=2) & np.any(upper > lower, axis=2)
    return dominates.sum(axis=0)


def componentwise_blocked(a, targets):
    """Necessary top-K test even when all positive coefficients vary by slot."""
    return dominance_counts(a, targets) >= CUTOFF


def card_statistics(a, names):
    centered = a - a.mean(axis=0)
    lengths = np.linalg.norm(centered, axis=0)
    stats = {}
    for j, name in enumerate(names):
        stats["zero_" + name] = int(not np.any(a[:, j]))
        for k in range(j):
            key = names[k] + "_" + name
            denominator = lengths[k] * lengths[j]
            valid = denominator > 1e-12
            corr = np.dot(centered[:, k], centered[:, j]) / denominator if valid else 0
            stats["pearsonValid_" + key] = int(valid)
            stats["pearsonAbsGt95_" + key] = int(abs(corr) > 0.95)
    return stats


def measure_question(row, curves, profiles):
    a = np.array(row["features"], dtype=np.float64)
    assert a.ndim == 2 and a.shape[1] == len(CARDS) and np.all(np.isfinite(a))
    gold = evidence_matrix(row)
    pool = gold.any(axis=0)
    assert int(pool.sum()) <= CUTOFF, "Pool coverage needs an explicit capacity solver"
    prefixes = profile_prefixes(a, curves, profiles)
    actual_order = row["order"][:CUTOFF]
    assert prefixes[0].tolist() == actual_order
    numeric_hits = gold[prefixes].any(axis=1).sum(axis=1)
    actual = gold[actual_order].any(axis=0)
    assert int(actual.sum()) == sum(
        rank is not None and rank <= CUTOFF for rank in row["scored"]["goldRanks"]
    )
    best_grid = int(np.argmax(numeric_hits[:len(PROFILES)]))
    best_sobol = int(np.argmax(numeric_hits))
    exact = {
        i: exact_order(a, curves, profiles[i]) for i in {0, best_grid, best_sobol}
    }
    how_many = {i: int(gold[prefix].any(axis=0).sum()) for i, prefix in exact.items()}
    chosen = max([0, best_grid, best_sobol], key=how_many.__getitem__)
    covered = gold[exact[chosen]].any(axis=0)
    missing = pool & ~covered
    targets = np.flatnonzero(gold[:, missing].any(axis=1))
    survivors = possible_candidates(a, curves, targets)
    admissible = covered | gold[targets[survivors]].any(axis=0)
    blocked = pool & ~admissible
    ordered_blocked = componentwise_blocked(a, targets)
    positive_lost = pool & ~(covered | gold[targets[~ordered_blocked]].any(axis=0))
    assert np.all(~positive_lost | blocked)
    confidence = {
        "identityPrefixMismatch": int(exact[0] != actual_order),
        "identityCoverageMismatch": int(not np.array_equal(gold[exact[0]].any(axis=0), actual)),
        "gridCoverageMismatch": int(how_many[best_grid] != numeric_hits[best_grid]),
        "sobolCoverageMismatch": int(how_many[best_sobol] != numeric_hits[best_sobol]),
    }
    metrics = {
        "golds": row["goldCount"], "actual": int(actual.sum()), "pool": int(pool.sum()),
        "gridFloat64": int(numeric_hits[best_grid]),
        "gridWitness": max(how_many[0], how_many[best_grid]),
        "sobolFloat64": int(numeric_hits[best_sobol]),
        "modelLower": how_many[chosen], "modelUpper": int(admissible.sum()),
        "missingInPool": int((~pool).sum()), "capacityLoss": 0,
        "poolGoldCount": int(pool.sum()),
        "provenUnreachable": int(blocked.sum()),
        "unreachableWithAnyPositiveCurves": int(positive_lost.sum()),
        "exactModelOptimum": int(how_many[chosen] == int(admissible.sum())),
        **confidence,
        "rankA": numerical_rank(a)[0],
        "rankS20": numerical_rank(a @ curves[:CUTOFF].T)[0],
    }
    assert metrics["gridWitness"] <= metrics["modelLower"] <= metrics["modelUpper"] <= metrics["pool"]
    return metrics | card_statistics(a, CARDS), gold, missing & ~actual, blocked


def discovery_proposal(row, gold, missed, blocked):
    # Select the production-highest candidate of each type. Gold tags never enter scoring.
    for kind, eligible in [("box-blocked", missed & blocked), ("screen-survivor", missed & ~blocked)]:
        for rank, i in enumerate(row["order"][CUTOFF:], CUTOFF + 1):
            labels = np.flatnonzero(gold[i] & eligible)
            if len(labels):
                yield kind, {"target": i, "productionRank": rank, "gold": int(labels[0])}
                break


def case_result(row, curves, kind, proposal, fold):
    a = np.asarray(row["features"], dtype=np.float64)
    prefix = row["order"][:CUTOFF - 1] + [proposal["target"]]
    base = decide(prefix_region(a, curves, row["order"][:CUTOFF]), identity_first=True)
    at_slot = decide(prefix_region(a, curves, prefix, last_only=True))
    combined = decide(prefix_region(a, curves, prefix))
    evidence = evidence_matrix(row)
    proposed_hits = int(evidence[prefix].any(axis=0).sum())
    actual_hits = int(evidence[row["order"][:CUTOFF]].any(axis=0).sum())
    return {
        "dataset": row["dataset"], "id": row["id"], "category": row["category"], "fold": fold,
        "type": kind, **proposal, "baseline": base["status"], "slotOnly": at_slot,
        "fullPrefix": combined, "coverageDeltaIfReached": proposed_hits - actual_hits,
    }


def aggregate_runs(rows):
    totals = Counter()
    rank_a = Counter()
    rank_s = Counter()
    for row in rows:
        metrics = {k: v for k, v in row.items() if k not in ("rankA", "rankS20", "poolGoldCount")}
        totals.update(metrics)
        rank_a[row["rankA"]] += 1
        rank_s[row["rankS20"]] += 1
    return dict(totals) | {
        "questions": len(rows), "maxPoolGoldsPerQuestion": max(row["poolGoldCount"] for row in rows),
        "rankA": dict(sorted(rank_a.items())), "rankS20": dict(sorted(rank_s.items())),
    }


def main(args):
    reference = json.loads(args.reference.read_text(encoding="utf-8"))
    with args.capture.open("rb") as source:
        capture_digest = file_digest(source, "sha256").hexdigest()
    if args.verify_original_capture:
        assert capture_digest == reference["capture"]["sha256"], "Unexpected frozen capture"
    capture = json.loads(args.capture.read_text(encoding="utf-8"))
    folds = json.loads(args.folds.read_text(encoding="utf-8"))
    assert capture["revision"] == folds["revision"] == reference["revision"]
    assert capture["indexId"] == reference["capture"]["indexId"]
    assert capture["featureNames"] == CARDS
    fold_tags = {(row["dataset"], row["id"]): (row["userId"], row["fold"]) for row in folds["rows"]}
    manifest = {row["dataset"]: row for row in reference["capture"]["datasets"]}
    sobol = qmc.Sobol(d=4, scramble=True, seed=SEED).random_base2(LOG2_SAMPLES) + 0.5
    profiles = np.vstack([PROFILES, sobol])
    all_results = {}
    cases = []
    computed_curves = None
    for dataset in capture["datasets"]:
        name = dataset["dataset"]
        assert dataset["sha256"] == manifest[name]["sha256"]
        assert len(dataset["rows"]) == manifest[name]["questions"]
        queue = defaultdict(list)
        results = []
        for row in dataset["rows"]:
            row = {**row, "dataset": name}
            curves = np.asarray(row["curves"], dtype=np.float64)
            if computed_curves is None:
                computed_curves = curves
                assert curves.shape == (26, len(CARDS)) and np.all(np.isfinite(curves))
                assert np.all(curves >= 0) and np.all(curves[:, 0] == 1)
            assert np.array_equal(curves, computed_curves)
            user, fold = fold_tags[(name, row["id"])]
            assert user == row["userId"]
            metrics, gold, missing, blocked = measure_question(row, curves, profiles)
            results.append(metrics)
            if fold < 4:
                for kind, candidate in discovery_proposal(row, gold, missing, blocked):
                    key = sha256(f"{name}:{row['id']}:{kind}".encode()).digest()
                    queue[kind].append((key, row, candidate, fold))
        summary = aggregate_runs(results)
        # The finite grid check uses the same production arithmetic as #221.
        grid_reference = reference["r20Training"]["oracle"][name]["oracle"]
        assert abs(summary["gridFloat64"] / summary["golds"] - grid_reference) < 1e-12
        assert abs(summary["actual"] / summary["golds"] - dataset["metrics"]["recallAt"]["20"]) < 1e-12
        for kind, proposals in sorted(queue.items()):
            for _, row, candidate, fold in sorted(proposals, key=lambda item: item[0])[:args.cases_per_stratum]:
                cases.append(case_result(row, computed_curves, kind, candidate, fold))
        all_results[name] = summary
        print(name, {k: summary[k] for k in ("actual", "modelLower", "modelUpper", "pool")}, flush=True)
    assert len(all_results) == capture["completedDatasets"] == 5
    head = computed_curves[:CUTOFF]
    full = np.vstack([computed_curves[:25], np.repeat(computed_curves[25:26], 75, axis=0)])
    live_metrics = ["actual", "gridFloat64", "gridWitness", "sobolFloat64", "modelLower",
                    "modelUpper", "pool"]
    macro = {k: sum(row[k] / row["golds"] for row in all_results.values()) / len(all_results)
             for k in live_metrics}
    top20_rank, head_sv = numerical_rank(head)
    full_rank, full_sv = numerical_rank(full)
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": capture["revision"],
        "captureSha256": capture_digest, "indexId": capture["indexId"],
        "cutoff": CUTOFF, "box": [0.5, 1.5],
        "gridSize": len(PROFILES), "sobolSize": len(sobol), "sobolSeed": SEED,
        "caseSelection": {"discoveryFolds": [0, 1, 2, 3], "reservedFold": 4,
                          "perCorpusAndStratum": args.cases_per_stratum},
        "runtime": {"python": python_version(), "numpy": np.__version__,
                    "scipy": scipy.__version__, "sympy": sympy.__version__},
        "numericalRank": {"relativeThreshold": RELATIVE_RANK, "basisRank20": top20_rank,
                          "basisRank100": full_rank, "basisSpectrum20": head_sv.tolist(),
                          "basisSpectrum100": full_sv.tolist()},
        "macro": macro, "byDataset": all_results, "cases": cases,
    }
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"macro": macro, "cases": len(cases)}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", required=True, type=Path)
    parser.add_argument("--folds", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--cases-per-stratum", type=int, default=3)
    parser.add_argument("--verify-original-capture", action="store_true")
    args = parser.parse_args()
    if args.cases_per_stratum < 1:
        parser.error("--cases-per-stratum must be positive")
    main(args)
