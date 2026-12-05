"""Matched selection-state tests over the frozen #221 neighborhood pools."""
import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from fractions import Fraction
from itertools import product
import json
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix

from geometry import assert_frozen_row, cohort_labels, covered, digest, read_json
from neighborhood import EXPANSION, expand_output, transitions
from prefix_lp import decide, slot_prefix_region, verify_witness
from scorecards import ADDITIVE_WEIGHTS, CUTOFF, evidence_matrix

BOX = (0, ADDITIVE_WEIGHTS[-1])
MODES = ("frozen", "dynamic")
FAMILIES = ("Link", "Redundancy", "Both")
PROFILES = tuple(product(ADDITIVE_WEIGHTS, repeat=2))[1:]
CONFIGS = [("default", 0, 0)] + [(mode, a, b) for mode in MODES for a, b in PROFILES] + [
    ("expand", n, 0) for n in EXPANSION
]


def family(a, b):
    return "Both" if a and b else "Link" if a else "Redundancy"


def term_catalogue(term_rows):
    counts = np.array([len(row) for row in term_rows], dtype=np.int32)
    indices = [i for row in term_rows for i in row]
    dims = max(indices, default=-1) + 1
    matrix = csr_matrix((np.ones(len(indices), dtype=np.int32), indices, np.r_[0, np.cumsum(counts)]),
                        shape=(len(term_rows), dims))
    return matrix, counts


def jaccard(catalogue, records):
    matrix, counts = catalogue
    sampled = matrix[records]
    intersection = (sampled @ sampled.T).toarray()
    size = counts[records]
    union = size[:, None] + size[None, :] - intersection
    return np.divide(intersection, union, out=np.zeros_like(intersection, dtype=np.float64), where=union > 0)


def default_scores(row):
    a = np.asarray(row["features"], dtype=np.float64)
    curves = np.asarray(row["curves"], dtype=np.float64)[:CUTOFF]
    scores = np.repeat(a[None, :, 0], len(curves), axis=0)
    for j in range(1, a.shape[1]):
        scores += curves[:, j, None] * a[None, :, j]
    return scores


def state_terms(prefix, link, similarity):
    """Capture the maximum link and the negative maximum overlap before each pick."""
    count, size = len(prefix), len(link)
    terms = np.zeros((count, size, 2), dtype=np.float64)
    terms[1:, :, 0] = np.maximum.accumulate(link[prefix[:-1]], axis=0)
    terms[1:, :, 1] = -np.maximum.accumulate(similarity[prefix[:-1]], axis=0)
    return terms


def select(scores, link, similarity, weights, fixed_terms=None):
    """Walk the greedy ranking for all coefficient pairs with separate selection state."""
    limit, size = scores.shape
    profiles = np.arange(len(weights))
    assoc = np.zeros((len(weights), size), dtype=np.float64)
    redundant = np.zeros_like(assoc)
    used = np.zeros_like(assoc, dtype=bool)
    prefixes = np.zeros((len(weights), limit), dtype=np.int32)
    for k, base in enumerate(scores):
        if fixed_terms is None:
            link_term, negative_overlap = assoc, redundant
        else:
            link_term, negative_overlap = fixed_terms[k].T
        values = base + weights[:, 0, None] * link_term + weights[:, 1, None] * negative_overlap
        values[used] = -np.inf
        winner = np.argmax(values, axis=1)
        used[profiles, winner] = True
        prefixes[:, k] = winner
        if fixed_terms is None:
            assoc = np.maximum(assoc, link[winner])
            redundant = np.minimum(redundant, -similarity[winner])
    return prefixes


def possible_labels(base, adjacency, similarity, gold):
    """Screen labels for every state and any coefficient pair in the box."""
    targets = np.flatnonzero(gold.any(axis=1))
    rivals = np.arange(len(adjacency))
    selected = (rivals != rivals[:, None, None]) & (rivals != targets[None, :, None])
    # For any selected subset D, max A_i(D)-max A_j(D) is bounded by the worst
    # single anchor's pairwise contrast. The same argument holds for overlap.
    link_gap = np.any(selected & adjacency[targets][None, :, :] & ~adjacency[:, None, :], axis=2)
    overlap_diff = similarity[:, None, :] - similarity[targets][None, :, :]
    upper_overlap = np.where(selected, np.nextafter(overlap_diff, np.inf), 0).max(axis=2)
    upper_link = link_gap.astype(np.float64) * BOX[1]
    upper_duplicate = np.nextafter(np.maximum(upper_overlap, 0) * BOX[1], np.inf)
    caps = (upper_link, upper_duplicate, np.nextafter(upper_link + upper_duplicate, np.inf))
    survives = [np.zeros(len(targets), dtype=bool) for _ in caps]
    for k, values in enumerate(base):
        difference = np.nextafter(values[:, None] - values[None, targets], -np.inf)
        for live, cap in zip(survives, caps, strict=True):
            lower = difference if k == 0 else np.nextafter(difference - cap, -np.inf)
            live |= (lower > 0).sum(axis=0) <= k
    return {name: gold[targets[live]].any(axis=0) for name, live in zip(FAMILIES, survives, strict=True)}


@dataclass
class Pool:
    base: np.ndarray
    link: np.ndarray
    similarity: np.ndarray
    order: list[int]
    gold: np.ndarray

    def region(self, mode, prefix):
        selected = prefix if mode == "dynamic" else self.order[:len(prefix)]
        terms = state_terms(selected, self.link, self.similarity)
        return slot_prefix_region(self.base, terms, prefix, BOX)


def sampled_witness(pool, label, profile_id, prefix, cache, lossless):
    mode, a, b = CONFIGS[profile_id]
    rank = next(k for k, i in enumerate(prefix, 1) if pool.gold[i, label])
    length = len(prefix) if lossless else rank
    key = profile_id, length
    if key not in cache:
        region = pool.region(mode, prefix[:length].tolist())
        cache[key] = verify_witness(region, [Fraction(a), Fraction(b)])
    return {"index": profile_id, "rank": rank, "prefix": prefix[:rank].tolist(),
            "lossless": lossless} if cache[key] else None


def transfer_probe(pool, witnesses):
    modes = {CONFIGS[w["index"]][0] for w in witnesses.values()}
    if len(modes) != 1:
        return {}
    source = next(iter(modes))
    target = "dynamic" if source == "frozen" else "frozen"
    chosen = min(witnesses.values(), key=lambda w: (w["rank"], w["index"]))
    prefix = chosen["prefix"]
    return {"from": source, "to": target, "profile": chosen["index"], "prefix": prefix,
            **decide(pool.region(target, prefix))}


def audit_cohort(pool, prefixes, cases, matches, adjacency):
    output = []
    if not cases:
        return output
    labels = [case["gold"] for case in cases]
    survives = possible_labels(pool.base, pool.link, pool.similarity, pool.gold[:, labels])
    lossless = np.all(~matches[0] | matches, axis=1)
    cache = {}
    for j, case in enumerate(cases):
        label = case["gold"]
        witnesses = {}
        expansion = []
        for index in np.flatnonzero(matches[:, label]):
            mode, a, b = CONFIGS[index]
            if mode == "expand":
                expansion.append(a)
                continue
            assert mode != "default"
            key = mode + family(a, b)
            if key in witnesses and (witnesses[key]["lossless"] or not lossless[index]):
                continue
            record = sampled_witness(pool, label, int(index), prefixes[index], cache, bool(lossless[index]))
            if record is None and key not in witnesses and lossless[index]:
                record = sampled_witness(pool, label, int(index), prefixes[index], cache, False)
            if record:
                assert mode != "dynamic" or survives[family(a, b)][j]
                witnesses[key] = record
        fixed = {}
        assert expansion == case["arms"].get("expand", [])
        if expansion:
            expanded = expand_output(pool.order, adjacency, expansion[0])
            rank = next(k for k, i in enumerate(expanded, 1) if pool.gold[i, label])
            target = expanded[:rank]
            fixed = {"anchorBudget": expansion[0], "prefix": target,
                     **{mode: decide(pool.region(mode, target)) for mode in MODES}}
        transferred = transfer_probe(pool, witnesses)
        if transferred.get("to") == "dynamic" and transferred["status"] == "feasible":
            assert survives["Both"][j]
        output.append({
            "gold": label, "previouslyBlocked94": case["previouslyBlocked94"],
            "dynamicUpperCandidate": {name: bool(mask[j]) for name, mask in survives.items()},
            "sampledWitnesses": witnesses, "expand": expansion, "expansionPrefix": fixed,
            "exclusivePrefixProbe": transferred,
        })
    return output


def measure_row(row, trace, catalogue, cases):
    adjacency = trace["neighborhood"]["neighbors"]
    graph, _ = transitions(adjacency)
    graph.setdiag(0)
    link = graph.toarray() > 0
    similarity = jaccard(catalogue, trace["statementRows"])
    np.fill_diagonal(similarity, 0)
    gold = evidence_matrix(row)
    order = row["order"]
    expected = order[:CUTOFF]
    base = default_scores(row)
    pool = Pool(base, link, similarity, order, gold)
    controls = state_terms(expected, link, similarity)
    weights = np.asarray(PROFILES)
    ranks = np.vstack((
        select(base, link, similarity, np.zeros((1, 2))),
        select(base, link, similarity, weights, controls),
        select(base, link, similarity, weights),
        [expand_output(order, adjacency, a) for a in EXPANSION],
    ))
    assert ranks[0].tolist() == expected and len(ranks) == len(CONFIGS)
    assert np.all(np.diff(np.sort(ranks, axis=1), axis=1) > 0)
    labels = np.flatnonzero(cohort_labels(np.asarray(row["features"]), gold))
    assert set(labels) == {c["gold"] for c in cases}
    hits = gold[ranks].any(axis=1)
    old = covered(gold, expected)
    i, j = np.triu_indices(len(expected), 1)
    overlap = similarity[ranks[:, i], ranks[:, j]].mean(axis=1)
    stats = np.column_stack((
        hits.sum(axis=1), (hits & ~old).sum(axis=1), (old & ~hits).sum(axis=1),
        hits[:, labels].sum(axis=1), overlap,
    ))
    return stats, audit_cohort(pool, ranks, cases, hits, adjacency)


def measure_dataset(original, traced, folds, reference):
    assert original["dataset"] == traced["dataset"] and original["sha256"] == traced["sha256"]
    catalogue = term_catalogue(traced["statementTermRows"])
    expected = defaultdict(list)
    for case in reference["cohortCases"]:
        expected[case["id"]].append(case)
    rows, output = [], []
    for before, after in zip(original["rows"], traced["rows"], strict=True):
        assert_frozen_row(before, after)
        assert before["neighborhood"] == after["neighborhood"]
        user, fold = folds[before["id"]]
        assert user == before["userId"] and 0 <= fold <= 4
        cases = expected.pop(before["id"], [])
        assert all(c["fold"] == fold for c in cases)
        score, detail = measure_row(before, after, catalogue, cases)
        rows.append((fold, before["goldCount"], score))
        output.extend({"id": before["id"], "fold": fold, **case} for case in detail)
    assert not expected
    return rows, output


def families():
    by_name = {mode + f: [0] for mode in MODES for f in FAMILIES}
    by_name["expand"] = [0]
    for index, (mode, a, b) in enumerate(CONFIGS[1:], 1):
        key = mode if mode == "expand" else mode + family(a, b)
        by_name[key].append(index)
    for mode in MODES:
        by_name[mode] = sorted({i for f in FAMILIES for i in by_name[mode + f]})
    return by_name


def choose(datasets, grouped):
    train = []
    for rows, _ in datasets.values():
        discovery = [row for row in rows if row[0] < 4]
        train.append(np.sum([r[2][:, 0] for r in discovery], axis=0) / sum(r[1] for r in discovery))
    mean = np.mean(train, axis=0)
    chosen = {name: max(indices, key=lambda i: mean[i]) for name, indices in grouped.items()}
    fixed = {f"{mode}{family(a, b)}@1": CONFIGS.index((mode, a, b))
             for mode in MODES for a, b in ((1, 0), (0, 1), (1, 1))}
    return chosen | fixed | {"default": 0}


def summarize(rows, policies, grouped):
    totals = defaultdict(Counter)
    for _, golds, stats in rows:
        chosen = policies | {f"{name}Oracle": indices[int(np.argmax(stats[indices, 0]))]
                             for name, indices in grouped.items()}
        for name, index in chosen.items():
            hits, gains, losses, cohort, overlap = stats[index]
            totals[name].update({"golds": golds, "hits": int(hits), "gains": int(gains),
                                 "losses": int(losses), "cohortHits": int(cohort)})
            totals[name]["overlapSum"] += float(overlap)
    return {name: dict(stat) | {"meanPairwiseOverlap": stat["overlapSum"] / len(rows)}
            for name, stat in totals.items()}


def main(args):
    original, trace, ranks, reference = map(read_json, (args.neighborhood, args.redundancy, args.folds, args.reference))
    original_sha, trace_sha = map(digest, (args.neighborhood, args.redundancy))
    if args.verify_original_capture:
        assert original_sha == reference["neighborhoodCaptureSha256"]
    assert original["revision"] == trace["revision"] == ranks["revision"] == reference["revision"]
    assert original["indexId"] == trace["indexId"] and trace["redundancySchema"] == 1
    folds = defaultdict(dict)
    for row in ranks["rows"]:
        folds[row["dataset"]][row["id"]] = (row["userId"], row["fold"])
    data = {}
    for before, after in zip(original["datasets"], trace["datasets"], strict=True):
        name = before["dataset"]
        data[name] = measure_dataset(before, after, folds[name], reference["byDataset"][name])
        print(name, "complete", flush=True)
    assert len(data) == original["completedDatasets"] == trace["completedDatasets"] == 5
    assert sum(len(c) for _, c in data.values()) == 243
    grouped = families()
    policies = choose(data, grouped)
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": original["revision"],
        "neighborhoodCaptureSha256": original_sha, "redundancyCaptureSha256": trace_sha,
        "previousReportSha256": digest(args.reference), "box": BOX, "profiles": CONFIGS, "reservedFold": 4,
        "policies": {name: CONFIGS[i] for name, i in policies.items()},
        "byDataset": {name: {
            "discovery": summarize([r for r in rows if r[0] < 4], policies, grouped),
            "heldOut": summarize([r for r in rows if r[0] == 4], policies, grouped), "cohortCases": cases,
        } for name, (rows, cases) in data.items()},
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--neighborhood", "--redundancy", "--folds", "--reference", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--verify-original-capture", action="store_true")
    main(parser.parse_args())
