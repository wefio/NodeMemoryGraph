"""Matched neighborhood controls on the frozen #221 candidate pools."""
import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
import json
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix

from geometry import assert_frozen_row, cohort_labels, covered, digest, prior_cases, read_json
from local_axis import bounded_axis_cohort
from reachability import dominance_counts
from scorecards import ADDITIVE_WEIGHTS as WEIGHTS, CUTOFF, evidence_matrix, profile_prefixes

SCORE_ARMS = (
    "single", "independent", "joint", "residual", "hop1", "hop2", "separateHop1",
    "jointHop1", "arnoldi1", "arnoldi2",
)
LEXICAL_ARMS = ("single", "independent", "joint", "hop1", "hop2", "separateHop1", "jointHop1")
EXPANSION = (1, 3, 5, 10)
CONFIGS = [("default", 0)] + [(arm, w) for arm in SCORE_ARMS for w in WEIGHTS[1:]] + [
    ("expand", n) for n in EXPANSION
]
MECHANISMS = {
    "singleOracle": ("single",),
    "jointOracle": ("independent", "joint", "residual"),
    "hopOracle": ("hop1", "hop2", "separateHop1", "arnoldi1", "arnoldi2"),
    "mixedOracle": ("jointHop1",),
    "expandOracle": ("expand",),
}
ORACLE_INDICES = {
    name: np.array([0, *(i for i, (arm, _) in enumerate(CONFIGS) if arm in names)])
    for name, names in MECHANISMS.items()
}
RELATIVE_RANK = 1e-8
K1, B = 1.5, 0.75


@dataclass
class NeighborhoodTerms:
    tf: np.ndarray
    idf: np.ndarray
    ceiling: float

    def score(self, bag):
        return self.reduce(saturate(bag))

    def reduce(self, terms):
        return (terms @ self.idf) / self.ceiling


def saturate(bag):
    return (K1 + 1) * bag / (K1 + bag)


def normalized_terms(observed):
    lengths = np.asarray(observed["lengths"])
    tf = np.asarray(observed["frequencies"], dtype=np.float64)
    assert tf.ndim == 2 and len(lengths) == len(tf) == len(observed["neighbors"])
    assert np.all(tf >= 0) and np.all(tf.sum(axis=1) <= lengths)
    norm = 1 - B + B * lengths / max(1e-9, lengths.mean())
    df = (tf > 0).sum(axis=0)
    idf = np.where(df > 0, np.log1p((len(tf) - df + 0.5) / (df + 0.5)), 0)
    # The common ceiling accommodates the sum of two saturated field scores.
    ceiling = max(1e-9, 2 * (K1 + 1) * idf.sum())
    return NeighborhoodTerms(tf / norm[:, None], idf, ceiling)


def transitions(adjacency):
    """Rows average adjacent candidates; isolated candidates keep their previous score."""
    size = len(adjacency)
    assert all(len(set(row)) == len(row) for row in adjacency)
    assert all(0 <= j < size and j != i and i in adjacency[j] for i, row in enumerate(adjacency) for j in row)
    degrees = np.array([len(row) for row in adjacency])
    rows = [row if len(row) else [i] for i, row in enumerate(adjacency)]
    counts = np.array([len(row) for row in rows])
    weights = np.repeat(1 / counts, counts)
    columns = [j for row in rows for j in row]
    return csr_matrix((weights, columns, np.r_[0, np.cumsum(counts)]), shape=(size, size)), degrees


def innovations(columns):
    """Modified Gram–Schmidt with a second pass on centered Krylov columns."""
    centered = columns - columns.mean(axis=0)
    reference = np.linalg.norm(centered, axis=0).max()
    orthogonal = []
    residuals = np.zeros_like(centered)
    for k, col in enumerate(centered.T):
        residual = col.copy()
        if orthogonal:
            q = np.column_stack(orthogonal)
            for _ in range(2):
                residual -= q @ (q.T @ residual)
        length = np.linalg.norm(residual)
        if length > RELATIVE_RANK * reference:
            residuals[:, k] = residual
            orthogonal.append(residual / length)
    singular = np.linalg.svd(centered, compute_uv=False)
    return centered, residuals, singular


def score_neighborhoods(observed):
    terms = normalized_terms(observed)
    p, degrees = transitions(observed["neighbors"])
    return score_normalized_neighborhoods(terms, p, degrees)


def score_normalized_neighborhoods(terms, p, degrees):
    x = terms.tf
    score = terms.score
    neighbor_bag = p @ x
    neighbor_bag[degrees == 0] = 0
    direct = score(x)
    independent = direct + score(neighbor_bag)
    joint = score(x + neighbor_bag)
    # h(x+y)-h(x)-h(y), written without subtracting nearly equal scores.
    total = x + neighbor_bag
    numerator = (K1 + 1) * x * neighbor_bag * (2 * K1 + total)
    denominator = (K1 + x) * (K1 + neighbor_bag) * (K1 + total)
    residual = terms.reduce(-(numerator / denominator))
    assert np.allclose(residual, joint - independent, atol=1e-12, rtol=0)
    hops = [direct]
    for _ in range(4):
        hops.append(p @ hops[-1])
    k = np.column_stack(hops)
    centered, novel, singular = innovations(k)
    norms = np.linalg.norm(centered, axis=0)
    sizes = np.divide(np.linalg.norm(novel, axis=0), norms, out=np.zeros_like(norms), where=norms > 0)
    columns = dict(zip(SCORE_ARMS, (
        direct, independent, joint, residual, hops[1], hops[2], direct + np.where(degrees > 0, hops[1], 0),
        (joint + hops[1]) / 2,
        novel[:, 1], novel[:, 2],
    ), strict=True))
    return columns, degrees, sizes, int(np.count_nonzero(singular > RELATIVE_RANK * singular[0]))


def expand_output(order, adjacency, anchors, budget=CUTOFF):
    """An added neighbor consumes one slot and never acts as a new anchor."""
    original_rank = {i: k for k, i in enumerate(order)}
    output = []
    seen = set()
    for k, i in enumerate(order):
        if len(output) >= budget:
            break
        if i in seen:
            continue
        seen.add(i)
        output.append(i)
        if k >= anchors or len(output) == budget:
            continue
        options = [j for j in adjacency[i] if j not in seen]
        if options:
            best = min(options, key=original_rank.__getitem__)
            output.append(best)
            seen.add(best)
    return output


@dataclass
class Query:
    fold: int
    golds: int
    linked: bool
    degree: np.ndarray
    innovations: np.ndarray
    rank: int
    replay: np.ndarray
    lexical: dict


def measure_row(row, neighborhood, fold, previous):
    columns, degrees, novelty, rank = score_neighborhoods(neighborhood)
    gold = evidence_matrix(row)
    expected = row["order"][:CUTOFF]
    baseline = covered(gold, expected)
    a = np.asarray(row["features"], dtype=np.float64)
    b = np.asarray(row["curves"], dtype=np.float64)[:CUTOFF]
    labels = np.flatnonzero(cohort_labels(a, gold))
    assert set(labels) == previous.keys()
    targets = np.flatnonzero(gold[:, labels].any(axis=1))
    weights = np.ones((len(WEIGHTS), a.shape[1]))
    weights[:, -1] = WEIGHTS
    curves = np.column_stack((b, np.ones(len(b))))
    hits = [baseline]
    cases = defaultdict(dict)
    cache = {}
    for arm, values in columns.items():
        if not np.ptp(values):
            hits.extend([baseline] * (len(WEIGHTS) - 1))
            continue
        key = values.tobytes()
        if key not in cache:
            matrix = np.column_stack((a, values))
            prefixes = profile_prefixes(matrix, curves, weights)
            assert prefixes[0].tolist() == expected
            survives = dominance_counts(matrix, targets) < CUTOFF
            escaped = gold[targets[survives]][:, labels].any(axis=0)
            stable_survives = dominance_counts(matrix, targets, 1e-12) < CUTOFF
            stable_escape = gold[targets[stable_survives]][:, labels].any(axis=0)
            admissible, witnesses = bounded_axis_cohort(
                a, b, values, gold, labels, baseline, expected, WEIGHTS[-1],
            ) if len(labels) else ([], {})
            cache[key] = gold[prefixes[1:]].any(axis=1), escaped, stable_escape, admissible, witnesses
        masks, escaped, stable_escape, admissible, witnesses = cache[key]
        hits.extend(masks)
        for j, label in enumerate(labels):
            if escaped[j] or admissible[j]:
                cases[int(label)][arm] = {"dominanceEscaped": bool(escaped[j]),
                                          "stableDominanceEscaped": bool(stable_escape[j]),
                                          "witness": witnesses.get(int(label))}
    for n in EXPANSION:
        prefix = expand_output(row["order"], neighborhood["neighbors"], n)
        assert len(prefix) == len(set(prefix)) == len(expected)
        hit = covered(gold, prefix)
        hits.append(hit)
        for label in labels[hit[labels]]:
            cases[int(label)].setdefault("expand", []).append(n)

    by_profile = np.stack(hits)
    replay = np.column_stack((by_profile.sum(axis=1), (by_profile & ~baseline).sum(axis=1),
                              (baseline & ~by_profile).sum(axis=1), by_profile[:, labels].sum(axis=1)))
    lexical = {arm: int(covered(gold, np.argsort(-columns[arm], kind="stable")[:CUTOFF]).sum())
               for arm in LEXICAL_ARMS}
    query = Query(fold, row["goldCount"], bool(degrees.any()), degrees, novelty, rank, replay, lexical)
    return query, [{"id": row["id"], "gold": int(i), "fold": fold, "previouslyBlocked94": previous[int(i)],
                    "linkedEvidence": bool(np.any((degrees > 0) & gold[:, i])), "arms": cases[int(i)]}
                   for i in labels]


def measure_dataset(before, observed, folds, previous):
    assert before["dataset"] == observed["dataset"] and before["sha256"] == observed["sha256"]
    rows, cases = [], []
    for a, b in zip(before["rows"], observed["rows"], strict=True):
        assert_frozen_row(a, b)
        user, fold = folds[a["id"]]
        assert user == a["userId"] and 0 <= fold <= 4
        row, rescues = measure_row(a, b["neighborhood"], fold, previous.get(a["id"], {}))
        rows.append(row)
        cases.extend(rescues)
    return rows, cases


def chosen_profiles(data):
    gains = []
    for rows, _ in data.values():
        discovery = [row for row in rows if row.fold < 4]
        hit = np.sum([r.replay[:, 0] - r.replay[:, 0][0] for r in discovery], axis=0)
        gains.append(hit / sum(r.golds for r in discovery))
    macro = np.mean(gains, axis=0)
    named = SCORE_ARMS + ("expand",)
    best = {arm: max((0, *(i for i, c in enumerate(CONFIGS) if c[0] == arm)),
                     key=lambda i: macro[i]) for arm in named}
    forced = {f"{arm}@1": CONFIGS.index((arm, 1)) for arm in SCORE_ARMS}
    return best | forced | {"global": int(np.argmax(macro)), "expand@5": CONFIGS.index(("expand", 5)),
                            "default": 0}


def summary(rows, policies):
    replay = defaultdict(Counter)
    linked_replay = defaultdict(Counter)
    rank_distribution = Counter()
    lexical = Counter()
    lexical_linked = Counter()
    gain_fractions = []
    for row in rows:
        options = policies | {"sampledOracle": int(np.argmax(row.replay[:, 0]))}
        options.update({name: int(indices[np.argmax(row.replay[indices, 0])])
                        for name, indices in ORACLE_INDICES.items()})
        for name, idx in options.items():
            values = dict(zip(("hits", "gains", "losses", "cohortHits"), map(int, row.replay[idx]), strict=True))
            replay[name].update(values | {"golds": row.golds})
            if row.linked:
                linked_replay[name].update(values | {"golds": row.golds})
        lexical.update(row.lexical)
        if row.linked:
            lexical_linked.update(row.lexical)
            rank_distribution[row.rank] += 1
            gain_fractions.append(row.innovations)
    fractions = np.array(gain_fractions).reshape(-1, 5)
    return {
        "queries": len(rows), "queriesWithEdges": len(fractions),
        "directedEdges": sum(int(np.sum(row.degree)) for row in rows),
        "linkedCandidates": sum(int(np.count_nonzero(row.degree)) for row in rows),
        "rankDistributionWhenLinked": rank_distribution,
        "independentNoveltyCountsWhenLinked": np.count_nonzero(fractions, axis=0).tolist(),
        "meanRelativeNoveltyWhenLinked": fractions.mean(axis=0).tolist() if len(fractions) else [],
        "replay": replay, "linkedReplay": linked_replay, "lexical": lexical, "lexicalLinked": lexical_linked,
    }


def main(args):
    before, observed, ranks, geometry, widening = map(
        read_json, (args.capture, args.neighborhood, args.folds, args.geometry, args.widening)
    )
    sha = digest(args.capture)
    if args.verify_original_capture:
        assert sha == geometry["captureSha256"] == widening["captureSha256"]
    assert before["revision"] == observed["revision"] == ranks["revision"] == geometry["revision"]
    assert before["indexId"] == observed["indexId"] and observed["neighborhoodSchema"] == 1
    folds = defaultdict(dict)
    for row in ranks["rows"]:
        folds[row["dataset"]][row["id"]] = (row["userId"], row["fold"])
    data = {}
    for original, capture in zip(before["datasets"], observed["datasets"], strict=True):
        name = original["dataset"]
        prior = prior_cases(geometry, widening, name, folds[name])
        data[name] = measure_dataset(original, capture, folds[name], prior)
        print(name, "complete", flush=True)
    assert len(data) == before["completedDatasets"] == observed["completedDatasets"] == 5
    assert sum(len(cases) for _, cases in data.values()) == 243
    policies = chosen_profiles(data)
    report = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": before["revision"],
        "captureSha256": sha, "neighborhoodCaptureSha256": digest(args.neighborhood),
        "geometrySha256": digest(args.geometry), "wideningSha256": digest(args.widening),
        "weights": WEIGHTS, "relativeRankThreshold": RELATIVE_RANK, "dominanceSensitivity": 1e-12,
        "reservedFold": 4,
        "mechanismOracleFamilies": MECHANISMS,
        "policies": {arm: CONFIGS[idx] for arm, idx in policies.items()},
        "byDataset": {name: {"discovery": summary([r for r in rows if r.fold < 4], policies),
                             "heldOut": summary([r for r in rows if r.fold == 4], policies),
                             "cohortCases": cases}
                      for name, (rows, cases) in data.items()},
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--capture", "--neighborhood", "--folds", "--geometry", "--widening", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--verify-original-capture", action="store_true")
    main(parser.parse_args())
