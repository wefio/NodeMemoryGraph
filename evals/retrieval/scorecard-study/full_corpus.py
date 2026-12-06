"""Joint ablation of coarse and rerank directions after exhaustive SQLite scoring."""
import argparse
from concurrent.futures import ProcessPoolExecutor
from fractions import Fraction
from itertools import product
import json
from pathlib import Path

import numpy as np

from dynamic_selection import jaccard, term_catalogue
from effective_rank import CURVE_GROUPS, DIRECTIONS as FINE, OLD, STATIC, TOLERANCES_PP, greedy, profiles
from effective_rank_opt import Study
from geometry import COMPONENTS, digest, read_json
from neighborhood import score_neighborhoods
from scorecards import CUTOFF, evidence_matrix
from temporal import temporal_columns

COARSE = ("vector", "termFts", "trigramFts")
DIRECTIONS = FINE + COARSE
BITS = np.left_shift(np.uint64(1), np.arange(len(DIRECTIONS), dtype=np.uint64))
ZERO_COARSE = (0, 0, 0)
UNIT_COARSE = (1, 1, 1)
DEFAULT_PROFILE = 2
_replay_inputs = None


def full_profiles():
    fine, base_size = profiles()
    # Keep the previous menu and add matched coarse masks on sparse and full
    # reference profiles. All profiles are fixed before reading gold matches.
    menu = {tuple(row) + UNIT_COARSE: None for row in fine}
    zero = (0,) * len(FINE)
    default = tuple(fine[1])
    reference = [zero, default]
    for i in range(len(FINE)):
        pure = list(zero)
        pure[i] = 1
        mixed = list(default)
        mixed[i] = 0 if i < OLD else 1
        reference.extend((tuple(pure), tuple(mixed)))
    dense = [tuple(row) for row in fine[base_size:] if np.all(row > 0)]
    reference.extend(dense)
    for row in reference:
        for coarse in product((0, 1), repeat=3):
            menu.setdefault(row + coarse, None)
    for row in (zero, default, *(row for row in dense if len(set(row[OLD:])) == 1)):
        for i, scale in product(range(len(COARSE)), (0.25, 0.5, 2, 4)):
            coarse = list(UNIT_COARSE)
            coarse[i] = scale
            menu.setdefault(row + tuple(coarse), None)
    # Retain the anchor-free control at index zero for the optimizer.
    anchor_free = zero + ZERO_COARSE
    menu.pop(anchor_free)
    return np.asarray([anchor_free, *menu], dtype=np.float64)


def json_rows(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            yield json.loads(line)


def catalogues(path):
    result = {}
    name = None
    with path.open(encoding="utf-8") as stream:
        assert tuple(json.loads(next(stream))["coarseNames"]) == COARSE
        for line in stream:
            if line.startswith('{"dataset":'):
                assert name is None
                name = json.loads(line)["dataset"]
            elif line.startswith('{"statementTermRows":'):
                assert name is not None and name not in result
                result[name] = term_catalogue(json.loads(line)["statementTermRows"])
                name = None
    assert name is None and result, "Incomplete capture"
    return result


def static_score_arrays(row):
    _, time = temporal_columns(row["temporal"])
    neighborhood, _, _, _ = score_neighborhoods(row["neighborhood"])
    original = np.asarray(row["components"], dtype=np.float64)
    coarse = np.asarray(row["coarse"], dtype=np.float64)
    assert np.allclose(coarse.sum(axis=1), original[:, 0], rtol=0, atol=1e-10)
    matrix = np.column_stack((original[:, 1:], *time.values(), *neighborhood.values()))
    return matrix, coarse


def score_arrays(row, catalogue):
    matrix, coarse = static_score_arrays(row)
    link = np.zeros((len(matrix), len(matrix)), dtype=bool)
    for i, neighbors in enumerate(row["neighborhood"]["neighbors"]):
        link[i, neighbors] = True
    overlap = jaccard(catalogue, row["statementRows"])
    np.fill_diagonal(overlap, 0)
    return matrix, coarse, link, overlap


def replay_row(row, catalogue, weights):
    matrix, coarse, link, overlap = score_arrays(row, catalogue)
    gold = evidence_matrix(row)
    # Tie by memory ID, which carries no weighted coarse information.
    ids = np.asarray(row["idOrder"], dtype=int)
    assert np.array_equal(np.sort(ids), np.arange(len(matrix)))
    limit = min(CUTOFF, len(matrix))
    curves = np.asarray(row["curves"])[:limit]
    hits = []
    default_prefix = None
    for offset, order in candidate_orders(matrix, coarse, link, overlap, ids, curves, weights):
        hits.append(gold[order].any(axis=1))
        if offset == 0:
            default_prefix = order[DEFAULT_PROFILE].tolist()
    assert default_prefix is not None
    active = np.r_[matrix.any(axis=0), link.any(), overlap.any(), coarse.any(axis=0)]
    return np.vstack(hits), active.astype(np.uint64) @ BITS, default_prefix


def candidate_orders(matrix, additive, link, overlap, ids, curves, weights):
    limit = len(curves)
    reordered = matrix[ids]
    coarse = additive[ids, :len(COARSE)]
    extra = additive[ids, len(COARSE):]
    links = link[np.ix_(ids, ids)]
    overlaps = overlap[np.ix_(ids, ids)]
    batch_size = max(DEFAULT_PROFILE + 1, 8_000_000 // (limit * len(matrix)))
    for offset in range(0, len(weights), batch_size):
        batch = weights[offset:offset + batch_size]
        w = batch[:, :STATIC]
        grouped = np.stack([w[:, CURVE_GROUPS == j] @ reordered[:, CURVE_GROUPS == j].T
                            for j in range(5)])
        grouped[0] += batch[:, len(FINE):len(DIRECTIONS)] @ coarse.T
        if extra.shape[1]:
            grouped[0] += batch[:, len(DIRECTIONS):] @ extra.T
        bank = (curves @ grouped.reshape(5, -1)).reshape(limit, len(batch), len(matrix))
        yield offset, ids[greedy(bank, batch[:, STATIC:len(FINE)], links, overlaps)]


def threshold_counts(row, previous, default_prefix):
    gold = evidence_matrix(row)
    old = evidence_matrix(previous)
    full_union = gold.any(axis=0)
    original_union = old.any(axis=0)
    # Each annotation in the union can use one slot, so union size <= K is a
    # constructive exact maximum-coverage certificate at this cutoff.
    assert full_union.sum() <= CUTOFF and original_union.sum() <= CUTOFF, row["id"]
    return [
        old[previous["order"][:CUTOFF]].any(axis=0).sum(),
        original_union.sum(),
        gold[row["order"][:CUTOFF]].any(axis=0).sum(),
        gold[default_prefix].any(axis=0).sum(),
        full_union.sum(),
        (full_union & ~original_union).sum(),
        (original_union & ~full_union).sum(),
    ]


def matched_rows(path, frozen):
    original = read_json(frozen)
    baseline = {ds["dataset"]: {(r["userId"], r["id"]): r for r in ds["rows"]}
                for ds in original["datasets"]}
    name = None
    for item in json_rows(path):
        if "dataset" in item:
            name = item["dataset"]
        if "row" not in item:
            continue
        row = item["row"]
        previous = baseline[name].pop((row["userId"], row["id"]))
        assert row["goldCount"] == previous["goldCount"]
        yield name, row, previous
    assert all(not rows for rows in baseline.values()), "Capture and frozen benchmark question sets differ"


def init_worker(corpora, weights):
    global _replay_inputs
    _replay_inputs = corpora, weights


def replay_match(item):
    name, row, previous = item
    corpora, weights = _replay_inputs
    hits, mask, prefix = replay_row(row, corpora[name], weights)
    stats = threshold_counts(row, previous, prefix)
    sizes = (row["scanned"], len(row["order"]), prefix != row["order"][:CUTOFF])
    return name, row["goldCount"], hits, mask, stats, sizes


def collect_matches(matches, names):
    gold_counts, corp_id, outcome, packed, active, coverage, sizes = [], [], [], [], [], [], []
    for name, gold_count, hits, mask, stats, pool in matches:
        outcome.append(hits.sum(axis=1))
        active.append(mask)
        packed.append(np.packbits(hits, axis=1))
        coverage.append(stats)
        sizes.append(pool)
        gold_counts.append(gold_count)
        corp_id.append(names.index(name))
        if len(coverage) % 100 == 0:
            print(f"scored {len(coverage)} queries", flush=True)
    width = max(row.shape[1] for row in packed)
    return dict(outcome=np.asarray(outcome), packed=np.asarray([
        np.pad(row, ((0, 0), (0, width - row.shape[1]))) for row in packed]),
        active=np.asarray(active), coverage=np.asarray(coverage), gold_counts=np.asarray(gold_counts),
        sizes=np.asarray(sizes), corp_id=np.asarray(corp_id), corpora=np.asarray(names))


def exhaustive_replay(path, frozen, weights, workers):
    corpora = catalogues(path)
    names = list(corpora)
    matches = matched_rows(path, frozen)
    if workers == 1:
        init_worker(corpora, weights)
        return collect_matches(map(replay_match, matches), names)
    with ProcessPoolExecutor(max_workers=workers, initializer=init_worker, initargs=(corpora, weights)) as pool:
        return collect_matches(pool.map(replay_match, matches, buffersize=2 * workers), names)


def report(data, weights, seconds):
    supports = (weights != 0).astype(np.uint64) @ BITS
    study = Study(data["outcome"], data["active"][:, None] & supports[None, :],
                  data["corp_id"], data["gold_counts"], DIRECTIONS)
    packed = data["packed"]
    stats = data["coverage"]
    sizes = data["sizes"]
    coarse = sum(int(bit) for bit in BITS[-len(COARSE):])
    rank = []
    for pp in TOLERANCES_PP:
        result = study.solve(Fraction(pp) / 100, packed, seconds)
        rank.append(result)
        print(f"{pp}pp: [{result['lower']}, {result['upper']}]", flush=True)
    return {
        "directions": DIRECTIONS, "profiles": len(weights), "cutoff": CUTOFF,
        "scope": "Frozen queries and gold matching, all eligible memories in each offline user store",
        "queries": len(stats), "gold": int(data["gold_counts"].sum()),
        "sqlScoredRows": int(sizes[:, 0].sum()), "eligibleCandidateRows": int(sizes[:, 1].sum()),
        "maxPool": int(sizes[:, 1].max()), "idTiebreakPrefixDifferences": int(sizes[:, 2].sum()),
        "coverage": {name: study.metric(study.total(column)) for name, column in zip((
            "frozenActual", "frozenPoolCeiling", "exhaustiveDefault", "exhaustiveIdTiebreak",
            "exhaustivePoolCeiling"), stats[:, :5].T, strict=True)},
        "additionalAvailableLabels": int(stats[:, 5].sum()),
        "previouslyAvailableLabelsMissing": int(stats[:, 6].sum()),
        "byCorpus": {
            str(name): dict(zip(("gold", "frozenActual", "frozenPool", "exhaustiveDefault", "exhaustivePool"),
                                map(int, np.r_[data["gold_counts"][data["corp_id"] == i].sum(),
                                               stats[data["corp_id"] == i][:, [0, 1, 2, 4]].sum(axis=0)]),
                                strict=True))
            for i, name in enumerate(data["corpora"])
        },
        "oracle": study.score(study.full), "onlyCoarseOracle": study.score(coarse),
        "onlyFineOracle": study.score(study.full ^ coarse),
        "reachableLabels": study.labels(packed, study.full),
        "ablations": {name: study.ablate(1 << i, packed) for i, name in enumerate(DIRECTIONS)},
        "coarseAblation": study.ablate(coarse, packed),
        "effectiveRank": rank,
    }


def new_label_diagnostics(trace, frozen, data):
    default, reachable, optimal = 0, 0, 0
    for i, (_, row, previous) in enumerate(matched_rows(trace, frozen)):
        gold = evidence_matrix(row)
        novel = gold.any(axis=0) & ~evidence_matrix(previous).any(axis=0)
        default += int((gold[row["order"][:CUTOFF]].any(axis=0) & novel).sum())
        packed = np.pad(np.packbits(novel), (0, data["packed"].shape[2] - (len(novel) + 7) // 8))
        profile_hits = data["packed"][i] & packed
        reachable += int(np.bitwise_count(np.bitwise_or.reduce(profile_hits, axis=0)).sum())
        counts = data["outcome"][i]
        q_best = np.bitwise_count(profile_hits[counts == counts.max()]).sum(axis=1).max()
        optimal += int(q_best)
    return {
        "returnedByExhaustiveDefault": default,
        "reachableByAnyProfile": reachable,
        "maximumInPerQueryOptimalOutput": optimal,
    }


def main(args):
    weights = full_profiles()
    hashes = {"exhaustive": digest(args.trace), "frozen": digest(args.frozen)}
    key = json.dumps(hashes) + weights.tobytes().hex()
    if args.cache and args.cache.is_file():
        with np.load(args.cache, allow_pickle=False) as cache:
            assert str(cache["key"]) == key
            data = {name: cache[name] for name in cache.files if name != "key"}
    else:
        data = exhaustive_replay(args.trace, args.frozen, weights, args.workers)
        if args.cache:
            np.savez_compressed(args.cache, key=key, **data)
    result = {"captureSha256": hashes, "solverTimeLimitSeconds": args.seconds,
              **report(data, weights, args.seconds)}
    result["newLabelDiagnostics"] = new_label_diagnostics(args.trace, args.frozen, data)
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--trace", "--frozen", "--out"):
        parser.add_argument(flag, type=Path, required=True)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args()
    if args.workers < 1:
        parser.error("--workers must be positive")
    main(args)
