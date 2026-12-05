"""Joint direction ablation on matched frozen Top-20 pools."""
import argparse
from fractions import Fraction
from itertools import combinations, product
import json
from pathlib import Path

import numpy as np
from scipy.stats import qmc

from dynamic_selection import jaccard, term_catalogue
from effective_rank_opt import Study
from geometry import COMPONENTS, GROUPS, assert_capture_row, assert_frozen_row, digest, read_json
from neighborhood import SCORE_ARMS, score_neighborhoods
from scorecards import ADDITIVE_WEIGHTS, CUTOFF, PROFILES, evidence_matrix
from temporal import ARMS, temporal_columns

DIRECTIONS = (*COMPONENTS[1:], *ARMS, *("neighbor." + arm for arm in SCORE_ARMS),
              "dynamic.link", "dynamic.redundancy")
OLD = len(COMPONENTS) - 1
STATIC = len(DIRECTIONS) - 2
CURVE_GROUPS = np.r_[GROUPS[1:], np.zeros(STATIC - OLD, dtype=int)]
TOLERANCES_PP = ("0", "0.25", "0.5", "1", "2")
BITS = np.left_shift(np.uint64(1), np.arange(len(DIRECTIONS), dtype=np.uint64))


def profiles():
    """Build nested, deterministic coefficient menus without gold labels."""
    size = len(DIRECTIONS)
    default = (1,) * OLD + (0,) * (size - OLD)
    menu = {}

    def add(columns=(), weights=(), base=None):
        row = list(base if base is not None else (0,) * size)
        for column, weight in zip(columns, weights, strict=True):
            row[column] = weight
        menu.setdefault(tuple(row), None)

    add()
    add(base=default)
    for weights in PROFILES:
        add(range(OLD), (1, *weights[GROUPS[2:] - 1]))
    for j in range(size):
        for weight in (0.5, 1, 2):
            add([j], [weight])
        if j < OLD:
            add([j], [0], default)
        else:
            for weight in ADDITIVE_WEIGHTS[1:]:
                add([j], [weight], default)
    for link, redundancy in product(ADDITIVE_WEIGHTS, repeat=2):
        add(range(STATIC, size), (link, redundancy), default)
    for pair in combinations(range(size), 2):
        add(pair, (1, 1))
    base_size = len(menu)
    draws = qmc.Sobol(2 * size, scramble=True, seed=221).random_base2(8)
    for i, (priority, levels) in enumerate(zip(draws[:, :size], draws[:, size:], strict=True)):
        width = (3, 5, 8, 13, 21, size)[i % 6]
        cols = np.argsort(priority)[:width]
        grid = np.asarray((0.25, 0.5, 1, 2, 4))
        add(cols, grid[(levels[cols] * len(grid)).astype(int)])
    for external in (0.125, 0.5, 1, 2):
        dense = (1,) * OLD + (external,) * (size - OLD)
        add(base=dense)
        for j in range(size):
            add([j], [0], dense)
    return np.asarray(list(menu), dtype=np.float64), base_size


def greedy(bank, state_weights, link, overlap):
    """Replay each profile with its own selected set and input-order tie break."""
    slots, count, size = bank.shape
    rank = np.empty((count, slots), dtype=np.int32)
    selected = np.zeros((count, size), dtype=bool)
    ids = np.arange(count)
    dynamic = np.flatnonzero(state_weights.any(axis=1))
    assoc = np.zeros((len(dynamic), size))
    duplicate = np.zeros_like(assoc)
    for k, values in enumerate(bank):
        values[dynamic] += state_weights[dynamic, 0, None] * assoc
        values[dynamic] -= state_weights[dynamic, 1, None] * duplicate
        values[selected] = -np.inf
        winners = np.argmax(values, axis=1)
        selected[ids, winners] = True
        rank[:, k] = winners
        np.maximum(assoc, link[winners[dynamic]], out=assoc)
        np.maximum(duplicate, overlap[winners[dynamic]], out=duplicate)
    return rank


def measure_row(row, temporal_row, dynamic_row, catalogue, weights):
    _, original = assert_capture_row(temporal_row, row)
    assert_frozen_row(row, dynamic_row)
    _, temporal = temporal_columns(temporal_row["temporal"])
    neighborhood, _, _, _ = score_neighborhoods(dynamic_row["neighborhood"])
    matrix = np.column_stack((original[:, 1:], *temporal.values(), *neighborhood.values()))
    static_weights = weights[:, :STATIC]
    grouped = np.stack([static_weights[:, CURVE_GROUPS == j] @ matrix[:, CURVE_GROUPS == j].T
                        for j in range(5)])
    grouped[0] += original[:, 0]
    curves = np.asarray(row["curves"])[:min(CUTOFF, len(matrix))]
    bank = (curves @ grouped.reshape(5, -1)).reshape(len(curves), len(weights), len(matrix))
    link = np.zeros((len(matrix), len(matrix)), dtype=bool)
    for i, neighbors in enumerate(dynamic_row["neighborhood"]["neighbors"]):
        link[i, neighbors] = True
    overlap = jaccard(catalogue, dynamic_row["statementRows"])
    np.fill_diagonal(overlap, 0)
    order = greedy(bank, weights[:, STATIC:], link, overlap)
    gold = evidence_matrix(row)
    expected = row["order"][:CUTOFF]
    hits = gold[order].any(axis=1)
    actual = gold[expected].any(axis=0)
    assert np.array_equal(hits[1], actual), row["id"]
    # Project every coefficient profile onto the columns active in this query.
    # Zero columns have no effect on any prefix, including future dynamic states.
    active = np.r_[matrix.any(axis=0), link.any(), overlap.any()]
    return hits, actual, order[1].tolist() == expected, active.astype(np.uint64) @ BITS


def replay(paths, weights):
    components, temporal, dynamic = map(read_json, paths)
    assert tuple(components["componentNames"]) == COMPONENTS
    corpora, gold_counts, packed, counts, actual, corp_id, active = [], [], [], [], [], [], []
    mismatches = 0
    for a, t, d in zip(components["datasets"], temporal["datasets"], dynamic["datasets"], strict=True):
        assert a["dataset"] == t["dataset"] == d["dataset"]
        catalogue = term_catalogue(d["statementTermRows"])
        corpora.append(a["dataset"])
        for row, tr, dr in zip(a["rows"], t["rows"], d["rows"], strict=True):
            if not row["scored"]:
                assert_frozen_row(row, tr)
                assert_frozen_row(row, dr)
                continue
            hits, baseline, same_order, active_mask = measure_row(row, tr, dr, catalogue, weights)
            counts.append(hits.sum(axis=1))
            packed.append(np.packbits(hits, axis=1))
            gold_counts.append(row["goldCount"])
            active.append(active_mask)
            actual.append(baseline.sum())
            corp_id.append(len(corpora) - 1)
            mismatches += not same_order
        print(f"replayed {a['dataset']}, {len(gold_counts)} scored queries", flush=True)
    width = max(item.shape[1] for item in packed)
    packed = np.asarray([np.pad(item, ((0, 0), (0, width - item.shape[1]))) for item in packed])
    return dict(counts=np.asarray(counts), packed=packed, actual=np.asarray(actual),
                corp_id=np.asarray(corp_id), corpora=np.asarray(corpora),
                gold_counts=np.asarray(gold_counts), active=np.asarray(active), mismatches=np.asarray(mismatches))


def report(data, weights, base_size, seconds):
    supports = (weights != 0).astype(np.uint64) @ BITS
    outputs = {}
    temporal_end = OLD + len(ARMS)
    groups = {"original": (0, OLD), "temporal": (OLD, temporal_end),
              "neighborhood": (temporal_end, STATIC), "dynamic": (STATIC, len(DIRECTIONS))}
    for name, size in (("base", base_size), ("expanded", len(weights))):
        masks = supports[None, :size] & data["active"][:, None]
        study = Study(data["counts"][:, :size], masks, data["corp_id"], data["gold_counts"], DIRECTIONS)
        packed = data["packed"][:, :size]
        results = {
            "profiles": size, "profileSupports": int(len(np.unique(supports[:size]))),
            "anchorOnly": study.score(0), "oracle": study.score(study.full),
            "reachableLabels": study.labels(packed, study.full),
            "ablations": {direction: study.ablate(1 << i, packed) for i, direction in enumerate(DIRECTIONS)},
            "familyAblations": {family: study.ablate(((1 << end) - 1) ^ ((1 << start) - 1), packed)
                                for family, (start, end) in groups.items()},
            "effectiveRank": [],
        }
        for pp in TOLERANCES_PP:
            rank = study.solve(Fraction(pp) / 100, packed, seconds)
            results["effectiveRank"].append(rank)
            print(f"{name} {pp}pp: [{rank['lower']}, {rank['upper']}]", flush=True)
        outputs[name] = results
    return {
        "cutoff": CUTOFF, "anchor": COMPONENTS[0], "directions": list(DIRECTIONS),
        "scorecardPrefixMismatches": int(data["mismatches"]),
        "actual": study.metric(study.total(data["actual"])),
        "corpora": {str(corpus): {"queries": int((data["corp_id"] == i).sum()),
                                 "gold": int(study.denominators[i])}
                    for i, corpus in enumerate(data["corpora"])},
        "menus": outputs,
    }


def main(args):
    paths = (args.components, args.temporal, args.redundancy)
    weights, base_size = profiles()
    hashes = {name: digest(path) for name, path in zip(("components", "temporal", "redundancy"), paths, strict=True)}
    cache_key = "active-mask-v1:" + json.dumps(hashes) + weights.tobytes().hex()
    if args.cache and args.cache.is_file():
        with np.load(args.cache, allow_pickle=False) as cached:
            assert str(cached["key"]) == cache_key
            data = {name: cached[name] for name in cached.files if name != "key"}
    else:
        data = replay(paths, weights)
        if args.cache:
            np.savez_compressed(args.cache, key=cache_key, **data)
    output = {"captureSha256": hashes, "milpTimeLimitSeconds": args.seconds,
              **report(data, weights, base_size, args.seconds)}
    args.out.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--components", "--temporal", "--redundancy", "--out"):
        parser.add_argument(flag, type=Path, required=True)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--seconds", type=float, default=45, help="MILP time limit per tolerance and menu")
    main(parser.parse_args())
