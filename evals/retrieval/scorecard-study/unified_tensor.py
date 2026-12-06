"""Joint full-corpus response replay for sparse X/A/Q, score planes S and set state Z."""
import argparse
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from fractions import Fraction
from itertools import combinations, groupby, product
import json
from math import comb
from pathlib import Path
from time import perf_counter

import numpy as np
from scipy.stats import qmc

from dynamic_selection import default_scores
from effective_rank import DIRECTIONS as FINE, STATIC
from effective_rank_opt import Study
from full_corpus import (DEFAULT_PROFILE, DIRECTIONS as ORIGINAL, candidate_orders, catalogues,
                         full_profiles, json_rows, matched_rows, score_arrays)
from geometry import digest, read_json
from neighbor_tensor import padded_neighbors, score_shell
from neighborhood import normalized_terms
from scorecards import evidence_matrix
from tensor_operators import Content, diffuse, exchange, feedback, objective, safe_top_k

GROUPS = {
    "interaction": ("pairMean1", "termMax1", "pairMax1"),
    "distance": ("ring4", "ring8", "ring16", "ringBeyond16"),
    "relation": ("turnVector", "sessionVector", "nodeVector", "timeVector"),
    "mixedOrder": ("turnAfterTime", "timeAfterTurn"),
    "infinite": ("turnResolvent", "timeResolvent"),
    "feedback": ("lexicalFeedbackDelta",),
}
NEW = sum(GROUPS.values(), ())
NAMES = ORIGINAL + NEW
BITS = np.left_shift(np.uint64(1), np.arange(len(NAMES), dtype=np.uint64))
KS = (5, 10, 20)
EPS_PP = ("0", "0.5", "1", "2")
PROBES = (0, 4, 8, 16)
SET_CONFIGS = ((0, 0), (0.5, 0), (2, 0), (0, 0.1), (0.5, 0.1), (2, 0.1))
_worker_inputs = None


def joint_profiles():
    old = full_profiles()
    assert len(NAMES) <= 64
    zeros = (0,) * len(NEW)
    menu = dict.fromkeys(tuple(row) + zeros for row in old)
    default = tuple(old[DEFAULT_PROFILE])
    dense = next(tuple(row) for row in old if (row == 1).all())
    dynamic = (*default[:STATIC], 1, 0.5, *default[len(FINE):])
    references = (default, dynamic, dense)
    for ref, i, scale in product(references, range(len(NEW)), (0.25, 1, 2)):
        row = list(zeros)
        row[i] = scale
        menu[ref + tuple(row)] = None
    for ref, scale in product(references, (0.25, 1)):
        full = (scale,) * len(NEW)
        menu[ref + full] = None
        for i in range(len(NAMES)):
            row = list(ref + full)
            row[i] = 0
            menu[tuple(row)] = None
    draw = qmc.Sobol(2 * len(NEW), seed=221, scramble=True).random_base2(7)
    grid = np.array([0.125, 0.25, 0.5, 1, 2])
    for i, row in enumerate(draw):
        columns = np.argsort(row[:len(NEW)])[:(2, 4, 8, 12)[i % 4]]
        values = np.zeros(len(NEW))
        values[columns] = grid[(row[len(NEW):][columns] * len(grid)).astype(int)]
        menu[references[i % len(references)] + tuple(values)] = None
    return np.asarray(list(menu)), len(old)


def exact_coverage(gold, k):
    live = gold[:, gold.any(axis=0)]
    if live.shape[1] <= k:
        return live.shape[1]
    assert live.shape[1] < 64
    bits = np.left_shift(np.uint64(1), np.arange(live.shape[1], dtype=np.uint64))
    supports = sorted(map(int, np.unique(live.astype(np.uint64) @ bits)), key=int.bit_count, reverse=True)
    maximal = []
    for mask in supports:
        if mask and not any(mask & previous == mask for previous in maximal):
            maximal.append(mask)
    if all(mask.bit_count() == 1 for mask in maximal):
        return min(k, len(maximal))
    states = {0}
    target = (1 << live.shape[1]) - 1
    for _ in range(k):
        states = {prior | mask for prior in states for mask in maximal}
        if target in states:
            return live.shape[1]
    return max(map(int.bit_count, states))


def response(content, row, verify=True):
    if verify:
        weights, order, inv = content.aligned_query(row)
    else:
        weights = content.weights(content.queries[row["id"]])
        order = np.asarray(row["idOrder"], dtype=int)
        inv = np.argsort(order)
    lexical = content.x @ weights
    vector = np.asarray(row["coarse"])[order, 0]
    start = perf_counter()
    paired = content.neighbors.project(weights, lexical)
    projection_ms = (perf_counter() - start) * 1e3
    relation = content.relations
    # The query response retains lexical and vector columns across relation contractions.
    initial = np.column_stack((lexical, vector))
    propagated = {name: op @ initial for name, op in relation.items()}
    turn_after_time = (relation["turn"] @ propagated["time"])[:, 1]
    time_after_turn = (relation["time"] @ propagated["turn"])[:, 1]
    turn_diffuse, bound, steps, probes = diffuse(relation["turn"], initial, probes=PROBES)
    time_diffuse, _, _, _ = diffuse(relation["time"], initial)
    extras = np.column_stack((paired[:, 1:], *(m @ lexical for m in content.rings),
                              *(propagated[name][:, 1] for name in relation),
                              turn_after_time, time_after_turn, turn_diffuse[:, 1], time_diffuse[:, 1],
                              feedback(content, weights, lexical) - lexical))
    if not verify:
        return extras[inv], None, None
    terms = normalized_terms(row["neighborhood"])
    indices = padded_neighbors(row["neighborhood"]["neighbors"])
    start = perf_counter()
    reference, _ = score_shell(terms, indices)
    broadcast_ms = (perf_counter() - start) * 1e3
    projected_turn = content.turn_content @ weights
    parity = float(np.max(np.abs(paired[inv] - np.column_stack(reference)[:, [1, 2, 4, 3]])))
    commute = float(np.max(np.abs(projected_turn - propagated["turn"][:, 0])))
    assert parity <= 1e-12 and commute <= 1e-12, row["id"]
    margins = {k: [safe_top_k(default_scores(row).mean(axis=0)[order] + probes[j][0][:, 1], probes[j][1], k)
                   for j in PROBES] for k in KS}
    telemetry = (projection_ms, broadcast_ms, parity, commute,
                 np.max(np.abs(turn_after_time - time_after_turn)), bound, steps)
    return extras[inv], margins, telemetry


def selection_controls(row, overlap, scores=None, seed=None):
    if scores is None:
        scores = default_scores(row).mean(axis=0)
    observed = normalized_terms(row["neighborhood"])
    terms = observed.tf > 0
    weights = observed.idf / max(1.0e-9, observed.idf.sum())
    order = np.asarray(row["idOrder"])
    if seed is None:
        seed = order[np.argsort(-scores[order], kind="stable")][:KS[-1]]
    gold = evidence_matrix(row)
    counts, steps = [int(gold[seed].any(axis=0).sum())], []
    # Canonicalize the candidate axis for deterministic swap ties.
    to_id = np.argsort(order)
    sorted_overlap = overlap[np.ix_(order, order)]
    for coverage, penalty in SET_CONFIGS:
        params = (scores[order], sorted_overlap, terms[order], weights, coverage, penalty)
        selected, edits = exchange(to_id[seed], *params, budget=4)
        assert objective(selected, *params) >= objective(to_id[seed], *params) - 1e-10
        counts.append(int(gold[order[selected]].any(axis=0).sum()))
        steps.append(edits)
    return counts, steps


def evaluate_query(row, content, catalogue, coefficients, fold):
    matrix, coarse, link, overlap = score_arrays(row, catalogue)
    extras, margins, performance = response(content, row)
    additive = np.column_stack((coarse, extras))
    gold = evidence_matrix(row)
    curves = np.asarray(row["curves"])[:min(KS[-1], len(matrix))]
    ids = np.asarray(row["idOrder"])
    packs = [[] for _ in KS]
    for offset, prefixes in candidate_orders(matrix, additive, link, overlap, ids, curves, coefficients):
        if offset == 0:
            assert prefixes[DEFAULT_PROFILE].tolist() == row["order"][:KS[-1]], row["id"]
        for k, parts in zip(KS, packs, strict=True):
            parts.append(gold[prefixes[:, :k]].any(axis=1))
    active = np.r_[matrix.any(axis=0), link.any(), overlap.any(), additive.any(axis=0)]
    return (fold, gold.shape[1], [np.packbits(np.vstack(parts), axis=1) for parts in packs],
            active.astype(np.uint64) @ BITS,
            [exact_coverage(gold, k) for k in KS], selection_controls(row, overlap),
            bool(row["temporal"]["query"]), margins, performance)


def init_worker(catalogue, coefficients):
    global _worker_inputs
    _worker_inputs = catalogue, coefficients


def evaluate_store(item):
    name, captured, questions = item
    cats, weights = _worker_inputs
    content = Content(captured)
    rows = [evaluate_query(row, content, cats[name], weights, fold) for row, fold in questions]
    build = (content.build_ms, content.sparse_bytes, content.diameter)
    return name, rows, build


def content_capture(path):
    stores = {}
    name = None
    for item in json_rows(path):
        if "dataset" in item:
            name = item["dataset"]
        elif "userId" in item:
            assert name is not None and (name, item["userId"]) not in stores
            stores[name, item["userId"]] = item
    assert stores
    return stores


def matching_stores(args, stores, folds):
    rows = matched_rows(args.trace, args.frozen)
    for key, group in groupby(rows, lambda item: (item[0], item[1]["userId"])):
        capture = stores.pop(key)
        batch = [(row, folds.pop((*key, row["id"]))) for _, row, _ in group]
        assert set(dict(capture["queries"])) == {row["id"] for row, _ in batch}
        yield key[0], capture, batch
    assert not stores and not folds


def compute(args, coefficients):
    stores = content_capture(args.content)
    folds = {(r["dataset"], r["userId"], r["id"]): r["fold"] for r in read_json(args.folds)["rows"]}
    cats = catalogues(args.trace)
    group = matching_stores(args, stores, folds)
    if args.workers == 1:
        init_worker(cats, coefficients)
        return collect(map(evaluate_store, group), list(cats))
    with ProcessPoolExecutor(max_workers=args.workers, initializer=init_worker, initargs=(cats, coefficients)) as pool:
        return collect(pool.map(evaluate_store, group, buffersize=2 * args.workers), list(cats))


def collect(batches, corpora):
    rows, corpus_ids, builds = [], [], []
    for name, batch, build in batches:
        rows.extend(batch)
        corpus_ids.extend([corpora.index(name)] * len(batch))
        builds.append(build)
        if len(builds) % 10 == 0:
            print(f"{len(builds)} stores, {len(rows)} queries", flush=True)
    folds, gold, masks, active, pool, sets, temporal, safe, perf = zip(*rows, strict=True)
    width = (max(gold) + 7) // 8
    packed = []
    for k in range(len(KS)):
        by_query = [columns[k] for columns in masks]
        packed.append([np.pad(bits, ((0, 0), (0, width - bits.shape[1]))) for bits in by_query])
    return dict(
        fold=np.asarray(folds), gold=np.asarray(gold), corp_id=np.asarray(corpus_ids),
        packed=np.asarray(packed), active=np.asarray(active), pool=np.asarray(pool),
        sets=np.asarray([row[0] for row in sets]), swaps=np.asarray([row[1] for row in sets]),
        temporal=np.asarray(temporal), safe=np.asarray([[r[k] for k in KS] for r in safe]),
        perf=np.asarray(perf), builds=np.asarray(builds),
    )


def fold_policy(values, data, limit, temporal_gate=False):
    train = data["fold"] < 4
    test = ~train
    corpus_ids = np.unique(data["corp_id"])
    train_weight = np.zeros(len(values))
    test_weight = train_weight.copy()
    for corpus in corpus_ids:
        inside = data["corp_id"] == corpus
        for split, slots in ((train, train_weight), (test, test_weight)):
            rows = split & inside
            slots[rows] = 1 / (len(corpus_ids) * data["gold"][rows].sum())
    groups = data["temporal"] if temporal_gate else np.zeros(len(test), dtype=bool)
    selected = {}
    held_out = 0.0
    for group in np.unique(groups):
        rows = (groups == group)
        chosen = int(np.argmax(train_weight[rows] @ values[rows, :limit]))
        selected["temporal" if group else "other"] = chosen
        held_out += float(test_weight[rows] @ values[rows, chosen])
    return {"profiles": selected, "heldOut": held_out}


def uniqueness(study, result):
    if result["lower"] != result["upper"]:
        return {"status": "unresolved cardinality"}
    mandatory = [i for i in range(len(NAMES)) if study.loss(study.full ^ (1 << i))]
    optional = [i for i in range(len(NAMES)) if i not in mandatory]
    count = result["upper"] - len(mandatory)
    if comb(len(optional), count) > 128:
        return {"status": "unresolved within enumeration budget", "mandatory": len(mandatory)}
    must = sum(1 << i for i in mandatory)
    viable = [combo for combo in combinations(optional, count)
              if not study.loss(must | sum(1 << i for i in combo))]
    assert viable
    return {"status": "unique" if len(viable) == 1 else "multiple", "mandatory": len(mandatory),
            "minimalSets": len(viable), "optionalAdditions": [[NAMES[i] for i in subset] for subset in viable]}


def evaluate_cutoff(data, counts, packed, cutoff_id, profiles, old_count, seconds):
    supports = (profiles != 0).astype(np.uint64) @ BITS
    masks = data["active"][:, None] & supports[None, :]
    study = Study(counts, masks, data["corp_id"], data["gold"], NAMES)
    old_labels = np.bitwise_or.reduce(packed[:, :old_count], axis=1)
    expanded_labels = np.bitwise_or.reduce(packed, axis=1)
    result = {
        "actual": study.metric(study.total(counts[:, DEFAULT_PROFILE])),
        "priorMenuOracle": study.metric(study.total(counts[:, :old_count].max(axis=1))),
        "jointOracle": study.score(study.full),
        "poolCeiling": study.metric(study.total(data["pool"][:, cutoff_id])),
        "newReachableLabels": int(np.bitwise_count(expanded_labels & ~old_labels).sum()),
        "priorFixed": fold_policy(counts, data, old_count),
        "jointFixed": fold_policy(counts, data, len(profiles)),
        "jointTimeGate": fold_policy(counts, data, len(profiles), temporal_gate=True),
        "ablations": {name: study.ablate(1 << i, packed) for i, name in enumerate(NAMES)},
        "groupAblations": {group: study.ablate(sum(1 << NAMES.index(n) for n in columns), packed)
                          for group, columns in GROUPS.items()},
        "effectiveRank": [],
    }
    for pp in EPS_PP:
        decision = study.solve(Fraction(pp) / 100, packed, seconds)
        result["effectiveRank"].append(decision)
        print(f"K={KS[cutoff_id]}, {pp}pp: [{decision['lower']}, {decision['upper']}]", flush=True)
    result["zeroLossUniqueness"] = uniqueness(study, result["effectiveRank"][0])
    return result


def selection_summary(data):
    counts = data["sets"]
    seed = fold_policy(counts[:, :1], data, 1)["heldOut"]
    control = fold_policy(counts[:, 1:], data, len(SET_CONFIGS))
    chosen = control["profiles"]["other"]
    inclusive = fold_policy(counts, data, counts.shape[1])
    inclusive_index = inclusive["profiles"]["other"]
    rows = data["fold"] == 4
    return {
        "cutoff": KS[-1], "seedHeldOut": seed, "exchangeHeldOut": control["heldOut"],
        "selectedCoverageAndPenalty": SET_CONFIGS[chosen],
        "policyWithKeepSeedOptionHeldOut": inclusive["heldOut"],
        "policyWithKeepSeedOption": {"keepSeed": True} if inclusive_index == 0 else
                                    {"weights": SET_CONFIGS[inclusive_index - 1]},
        "heldOutSwaps": int(data["swaps"][rows, chosen].sum()),
        "heldOutQueriesChanged": int(np.count_nonzero(data["swaps"][rows, chosen])),
        "allConfigsHeldOut": [
            {"weights": weights, "recall": fold_policy(counts[:, i + 1:i + 2], data, 1)["heldOut"],
             "queriesChanged": int(np.count_nonzero(data["swaps"][rows, i]))}
            for i, weights in enumerate(SET_CONFIGS)
        ],
    }


def update_probe(path):
    stores = content_capture(path)
    medium = sorted(stores.values(), key=lambda entry: len(entry["frequencies"]))[len(stores) // 2]
    before = Content(medium)
    changed = [row.copy() for row in medium["frequencies"]]
    index = next(i for i, terms in enumerate(changed) if terms)
    column, count = changed[index][0]
    changed[index][0] = [column, count + 1]
    after = Content(medium | {"frequencies": changed})
    return {"rows": len(changed), "changedRawCounts": 1,
            "rowsAffectedByRecomputedLengthNormalization": int(np.count_nonzero(
                np.diff((after.x - before.x).tocsr().indptr))), "fullReferenceRebuildMs": after.build_ms}


def report(data, coefficients, old_count, args):
    cutoffs = {}
    for i, k in enumerate(KS):
        packed = data["packed"][i]
        counts = np.bitwise_count(packed).sum(axis=2, dtype=np.int64)
        cutoffs[str(k)] = evaluate_cutoff(data, counts, packed, i, coefficients, old_count, args.seconds)
    perf = data["perf"]
    build, memory, diameter = data["builds"].T
    return {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "directions": NAMES,
        "profiles": len(coefficients), "priorProfiles": old_count, "queries": len(data["gold"]),
        "gold": int(data["gold"].sum()), "stores": len(build), "solverSeconds": args.seconds,
        "cutoffs": cutoffs, "selection": selection_summary(data),
        "algebra": {
            "projectionMaxError": float(perf[:, 2].max()),
            "turnProjectionCommutationMaxError": float(perf[:, 3].max()),
            "turnTimeOrderDiffersQueries": int((perf[:, 4] > 1e-12).sum()),
            "turnTimeOrderMaxDifference": float(perf[:, 4].max()),
            "infiniteTailMaxBound": float(perf[:, 5].max()),
            "infiniteStepsMax": int(perf[:, 6].max()),
            "maxFiniteTurnDistance": int(diameter.max()),
        },
        "certifiedTopK": {str(k): dict(zip(PROBES, map(int, data["safe"][:, i].sum(axis=0)), strict=True))
                          for i, k in enumerate(KS)},
        "cost": {
            "buildMsP50P95": np.percentile(build, [50, 95]).tolist(),
            "sparseIndexBytesAllStores": int(memory.sum()), "sparseIndexBytesLargestStore": int(memory.max()),
            "interactionProjectionMsP50P95": np.percentile(perf[:, 0], [50, 95]).tolist(),
            "directBroadcastMsP50P95": np.percentile(perf[:, 1], [50, 95]).tolist(),
            "singleCountEdit": update_probe(args.content),
        },
    }


def main(args):
    coefficients, old = joint_profiles()
    hashes = {name: digest(getattr(args, name)) for name in ("trace", "frozen", "folds", "content")}
    key = json.dumps(hashes) + coefficients.tobytes().hex()
    if args.cache and args.cache.is_file():
        with np.load(args.cache, allow_pickle=False) as saved:
            assert str(saved["key"]) == key
            data = {name: saved[name] for name in saved.files if name != "key"}
    else:
        data = compute(args, coefficients)
        if args.cache:
            np.savez_compressed(args.cache, key=key, **data)
    output = {"captureSha256": hashes, **report(data, coefficients, old, args)}
    args.out.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--trace", "--frozen", "--folds", "--content", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--seconds", type=float, default=30)
    args = parser.parse_args()
    if args.workers < 1:
        parser.error("--workers must be positive")
    main(args)
