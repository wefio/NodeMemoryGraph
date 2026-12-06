"""Broadcast neighbor-level BM25 interactions on exact graph-distance shells."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path

import numpy as np

from dynamic_selection import default_scores
from full_corpus import matched_rows
from geometry import assert_frozen_row, cohort_labels, digest, read_json
from neighborhood import SCORE_ARMS, normalized_terms, saturate, score_normalized_neighborhoods, transitions
from reachability import dominance_counts
from scorecards import ADDITIVE_WEIGHTS, CUTOFF, evidence_matrix

MAX_HOP = 4
HOPS = tuple(range(1, MAX_HOP + 1))
RING = ("ringMean", "poolJoint")
TENSOR = ("pairMean", "pairMax", "termMax")
REDUCTIONS = (*RING, *TENSOR)
ARMS = (*SCORE_ARMS, "walk3", "walk4", "walkDecay",
        *(f"{name}{hop}" for name in REDUCTIONS for hop in HOPS),
        *(f"{name}Decay" for name in REDUCTIONS))
CONFIGS = (("default", 0), *((arm, w) for arm in ARMS for w in ADDITIVE_WEIGHTS[1:]))
SHELL_CONTROLS = tuple(name for name in ARMS if name.startswith(RING))
WALK = ("hop1", "hop2", "walk3", "walk4", "walkDecay")
FAMILIES = {
    "previous": SCORE_ARMS,
    "walk": WALK,
    "sameShellControls": SHELL_CONTROLS,
    "allControls": (*SCORE_ARMS, *WALK[2:], *SHELL_CONTROLS),
    "tensor": tuple(name for name in ARMS if name.startswith(TENSOR)),
    **{f"tensorUpTo{h}": tuple(f"{name}{k}" for name in TENSOR for k in HOPS if k <= h) for h in HOPS},
    "all": ARMS,
}


def exact_shells(adjacency, hops=MAX_HOP):
    """One copy of each vertex, assigned to its first reachable hop."""
    layers = [[] for _ in range(hops)]
    for root in range(len(adjacency)):
        seen = {root}
        frontier = {root}
        for layer in layers:
            frontier = {j for i in frontier for j in adjacency[i]} - seen
            layer.append(sorted(frontier))
            seen.update(frontier)
    return layers


def padded_neighbors(layer):
    width = max(map(len, layer), default=0)
    # The extra row at n contains zero term counts. A separate mask excludes
    # padding from counts and from the physical-neighbor diagnostics.
    packed = np.full((len(layer), width), len(layer), dtype=np.intp)
    for i, neighbors in enumerate(layer):
        packed[i, :len(neighbors)] = neighbors
    return packed


def score_shell(terms, indices):
    x = terms.tf
    mask = indices < len(x)
    count = mask.sum(axis=1)
    if not indices.shape[1]:
        direct = terms.score(x)
        return (np.zeros_like(direct), direct, direct, direct, direct), count
    # Gather [candidate, neighbor, term]. The center broadcasts over the
    # neighbor axis and each depth is streamed as a separate slice.
    neighbors = np.pad(x, ((0, 1), (0, 0)))[indices]
    denominator = np.maximum(count, 1)
    center = x[:, None, :]
    direct_terms = saturate(center)
    marginal = saturate(center + neighbors) - direct_terms
    direct = terms.reduce(direct_terms[:, 0])
    pair_score = terms.reduce(marginal)
    ring_mean = terms.score(neighbors).sum(axis=1) / denominator
    pooled = terms.score(x + neighbors.sum(axis=1) / denominator[:, None])
    paired = direct + pair_score.sum(axis=1) / denominator
    best_neighbor = direct + pair_score.max(axis=1)
    best_term = direct + terms.reduce(marginal.max(axis=1))
    assert np.all(pooled >= paired - 1e-12) and np.all(best_term >= best_neighbor - 1e-12)
    return (ring_mean, pooled, paired, best_neighbor, best_term), count


def neighborhood_axes(observed):
    graph = observed["neighbors"]
    terms = normalized_terms(observed)
    matrix, degrees = transitions(graph)
    old, _, _, _ = score_normalized_neighborhoods(terms, matrix, degrees)
    three = matrix @ old["hop2"]
    four = matrix @ three
    walks = np.stack((old["hop1"], old["hop2"], three, four))
    decay = 0.5 ** np.arange(MAX_HOP)
    scores = old | {"walk3": three, "walk4": four, "walkDecay": np.average(walks, axis=0, weights=decay)}
    layers = [score_shell(terms, padded_neighbors(layer)) for layer in exact_shells(graph)]
    counts = np.stack([n for _, n in layers])
    rings = np.stack([s for s, _ in layers])
    scores.update({f"{name}{hop}": rings[hop - 1, j]
                   for j, name in enumerate(REDUCTIONS) for hop in HOPS})
    weighted = decay[:, None] * (counts > 0)
    scale = weighted.sum(axis=0)
    for j, name in enumerate(REDUCTIONS):
        scores[f"{name}Decay"] = np.divide((rings[:, j] * weighted).sum(axis=0), scale,
                                           out=rings[0, j].copy(), where=scale > 0)
    np.testing.assert_allclose(scores["poolJoint1"], old["joint"], rtol=0, atol=1e-12)
    return scores, counts


def replay_prefixes(base, offsets):
    """Batch the same greedy head with constant per-candidate score offsets."""
    limit = min(len(base), base.shape[1])
    used = np.zeros(offsets.shape, dtype=bool)
    order = np.empty((len(offsets), limit), dtype=np.int32)
    indices = np.arange(len(offsets))
    for k, scores in enumerate(base[:limit]):
        values = scores + offsets
        values[used] = -np.inf
        winners = np.argmax(values, axis=1)
        used[indices, winners] = True
        order[:, k] = winners
    return order


def measure(row, observed, fold, count_blocked):
    scores, counts = neighborhood_axes(observed)
    matrix = np.stack([np.zeros_like(scores["single"]), *(scores[arm] * w for arm, w in CONFIGS[1:])])
    gold = evidence_matrix(row)
    order = replay_prefixes(default_scores(row), matrix)
    assert order[0].tolist() == row["order"][:CUTOFF], row["id"]
    hits = gold[order].any(axis=1)
    escape = np.zeros(len(ARMS), dtype=int)
    cohort = np.zeros(gold.shape[1], dtype=bool)
    if count_blocked:
        a = np.asarray(row["features"])
        cohort = cohort_labels(a, gold)
        targets = np.flatnonzero(gold[:, cohort].any(axis=1))
        if len(targets):
            for i, arm in enumerate(ARMS):
                augmented = np.column_stack((a, scores[arm]))
                live = dominance_counts(augmented, targets, 1e-12) < CUTOFF
                escape[i] = gold[targets[live]][:, cohort].any(axis=0).sum()
    gaps = np.asarray([np.ptp(scores[f"poolJoint{h}"] - scores[f"pairMean{h}"]) > 1e-12 for h in HOPS])
    return fold, hits, counts, gaps, cohort, escape


def aggregate(rows, indices):
    hits = [row[1][indices] for row in rows]
    gold = sum(mask.shape[1] for mask in hits)
    counts = [mask.sum(axis=1) for mask in hits]
    return {
        "r20": sum(int(c.max()) for c in counts) / gold,
        "gold": gold,
        "reachableLabels": sum(int(mask.any(axis=0).sum()) for mask in hits),
        "gainedUnreachableByDefault": sum(int((mask.any(axis=0) & ~row[1][0]).sum())
                                         for mask, row in zip(hits, rows, strict=True)),
    }


def family_indices(arms):
    return [0, *(i for i, (arm, _) in enumerate(CONFIGS) if arm in arms)]


def macro_r20(splits, indices):
    return float(np.mean([aggregate(rows, indices)["r20"] for rows in splits.values()]))


def summarize(data, frozen):
    families = {"default": [], **FAMILIES}
    menus = {name: family_indices(items) for name, items in families.items()}
    discovery = {d: [row for row in rows if row[0] < 4] for d, rows in data.items()}
    validation = {d: [row for row in rows if row[0] == 4] for d, rows in data.items()}
    metric = np.mean([sum((row[1].sum(axis=1) for row in rows))
                      / sum(row[1].shape[1] for row in rows) for rows in discovery.values()], axis=0)
    choices = {name: max(indices, key=metric.__getitem__) for name, indices in menus.items()}
    all_rows = [row for rows in data.values() for row in rows]
    result = {}
    for name, indices in menus.items():
        result[name] = {
            "policy": CONFIGS[choices[name]],
            "discoveryR20": float(metric[choices[name]]),
            "heldOutR20": macro_r20(validation, [choices[name]]),
            "oracleR20": macro_r20(data, indices),
            "reachableLabels": aggregate(all_rows, indices)["reachableLabels"],
            "newVsDefaultLabels": aggregate(all_rows, indices)["gainedUnreachableByDefault"],
        }
    by_arm = {}
    for arm in ARMS:
        indices = family_indices((arm,))
        choice = max(indices, key=metric.__getitem__)
        by_arm[arm] = {"chosenWeight": CONFIGS[choice][1], "heldOutR20": macro_r20(validation, [choice]),
                       "oracleR20": macro_r20(data, indices)}
    tensor = menus["tensor"]
    controls = menus["allControls"]
    counts = [row[2] for row in all_rows]
    output = {
        "queries": len(all_rows), "gold": sum(row[1].shape[1] for row in all_rows),
        "queriesWithShell": np.asarray([c.any(axis=1) for c in counts]).sum(axis=0).tolist(),
        "candidatesWithShell": np.asarray([(c > 0).sum(axis=1) for c in counts]).sum(axis=0).tolist(),
        "maxNeighborsPerCandidate": np.asarray([c.max(axis=1) for c in counts]).max(axis=0).tolist(),
        "nonconstantJensenGapQueries": np.asarray([row[3] for row in all_rows]).sum(axis=0).tolist(),
        "tensorOnlyLabelsVsPrevious": unique_labels(all_rows, tensor, menus["previous"]),
        "tensorOnlyLabelsVsAllControls": unique_labels(all_rows, tensor, controls),
        "controlsOnlyLabelsVsTensor": unique_labels(all_rows, controls, tensor),
        "byFamily": result,
        "byArm": by_arm,
    }
    if frozen:
        cohort = sum(int(row[4].sum()) for row in all_rows)
        assert cohort == 243
        escapes = map(int, np.asarray([row[5] for row in all_rows]).sum(axis=0))
        output.update(cohortGold=cohort, dominanceEscapes=dict(zip(ARMS, escapes, strict=True)))
    return output


def unique_labels(rows, include, exclude):
    return sum(int((row[1][include].any(axis=0) & ~row[1][exclude].any(axis=0)).sum()) for row in rows)


def frozen_rows(baseline, neighborhood):
    for a, b in zip(baseline["datasets"], neighborhood["datasets"], strict=True):
        assert a["dataset"] == b["dataset"] and a["sha256"] == b["sha256"]
        for row, observed in zip(a["rows"], b["rows"], strict=True):
            assert_frozen_row(row, observed)
            yield a["dataset"], row, observed["neighborhood"]


def measure_pool(rows, folds, frozen):
    data = defaultdict(list)
    for n, (name, row, observed) in enumerate(rows, 1):
        fold = folds.pop((name, row["userId"], row["id"]))
        data[name].append(measure(row, observed, fold, frozen))
        if n % 500 == 0:
            print(f"{'frozen' if frozen else 'full'} {n} queries", flush=True)
    assert not folds and len(data) == 5
    return summarize(data, frozen)


def main(args):
    baseline = read_json(args.capture)
    neighborhood = read_json(args.neighborhood)
    folds_file = read_json(args.folds)
    assert baseline["revision"] == neighborhood["revision"] == folds_file["revision"]
    folds = {(row["dataset"], row["userId"], row["id"]): row["fold"] for row in folds_file["rows"]}
    result = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": baseline["revision"],
        "captureSha256": digest(args.capture), "neighborhoodSha256": digest(args.neighborhood),
        "foldsSha256": digest(args.folds), "cutoff": CUTOFF, "maxHop": MAX_HOP,
        "weights": ADDITIVE_WEIGHTS, "profiles": len(CONFIGS), "validationFold": 4,
        "frozen": measure_pool(frozen_rows(baseline, neighborhood), folds.copy(), True),
    }
    del baseline, neighborhood
    if args.full:
        result["fullSha256"] = digest(args.full)
        rows = ((name, row, row["neighborhood"]) for name, row, _ in matched_rows(args.full, args.capture))
        result["full"] = measure_pool(rows, folds.copy(), False)
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--capture", "--neighborhood", "--folds", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--full", type=Path)
    main(parser.parse_args())
