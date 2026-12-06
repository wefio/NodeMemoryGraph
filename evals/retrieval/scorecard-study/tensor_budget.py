"""Cross output and coefficient-search budgets without changing the response columns."""
import argparse
from concurrent.futures import ProcessPoolExecutor
from ctypes import CDLL, c_int, c_uint64, c_void_p
from fractions import Fraction
from functools import cached_property
from hashlib import sha256
from itertools import groupby
import json
from os import getpid
from pathlib import Path
import subprocess
import sys
from time import perf_counter

import numpy as np
from scipy.stats import qmc

from effective_rank import CURVE_GROUPS, DIRECTIONS as FINE, STATIC
from effective_rank_opt import Study
from full_corpus import DEFAULT_PROFILE, DIRECTIONS as ORIGINAL, catalogues, matched_rows, score_arrays
from geometry import digest
from scorecards import evidence_matrix
from tensor_operators import Content
from unified_tensor import BITS, NAMES, content_capture, exact_coverage, joint_profiles, response

KS = (5, 10, 20, 50, 100, 200)
BUDGETS = (3000, 10000, 30000, 100000)
REFERENCE = 3178
_worker = None


def weight_menu():
    baseline, _ = joint_profiles()
    assert len(baseline) == REFERENCE
    masks = (baseline != 0).astype(np.uint64) @ BITS
    present, first = np.unique(masks, return_index=True)
    centers = baseline[first[present != 0]]
    # Keep the support repertoire fixed after the inherited prefix. Alternate
    # broad positive draws and multiplicative perturbations of known profiles.
    extra = BUDGETS[-1] - len(baseline)
    draws = qmc.Sobol(len(NAMES), seed=2210606, scramble=True).random_base2((extra - 1).bit_length())[:extra]
    schedule = np.random.default_rng(2210606).permutation(len(centers))
    selected = centers[np.resize(schedule, extra)]
    close = np.clip(selected * np.exp2(2 * draws - 1), 0.03125, 4)
    broad = np.exp2(7 * draws - 5)
    values = np.where((np.arange(extra) % 2)[:, None] == 0, close, broad)
    values[selected == 0] = 0
    # Clipping can coincide only when a whole support consists of saturated
    # coordinates. Broad Sobol coefficients stay strictly inside the box.
    result = np.vstack((baseline, values))
    assert len(np.unique(result, axis=0)) == len(result)
    return result


def build_kernel(directory, compiler):
    source = Path(__file__).with_name("budget_head_tail.cpp").resolve()
    flags = ["-O3", "-march=native", "-fopenmp-simd", "-ffp-contract=fast", "-std=c++17", "-shared"]
    flags += ["-static"] if sys.platform == "win32" else ["-fPIC"]
    key = sha256(source.read_bytes() + str((compiler, flags)).encode()).hexdigest()[:12]
    library = directory / (f"budget-{key}" + (".dll" if sys.platform == "win32" else ".so"))
    if not library.exists():
        command = [compiler, *flags, str(source), "-o", str(library)]
        subprocess.run(command, check=True)
    return library.resolve()


class Kernel:
    def __init__(self, library):
        self.library = CDLL(str(library))
        self.replay = self.library.nmg_budget_replay
        self.replay.restype = None
        self.replay.argtypes = [c_void_p] * 6 + [c_int, c_int, c_void_p]
        self.loss = self.library.nmg_budget_loss
        self.loss.restype = c_uint64
        self.loss.argtypes = [c_uint64, c_void_p, c_void_p, c_void_p, c_int]

    def replay_masks(self, planes, curves, dynamic, links, overlap, gold):
        count, _, size = planes.shape
        output = np.zeros((count, len(KS)), dtype=np.uint64)
        self.replay(*[x.ctypes.data for x in (planes, curves, dynamic, links, overlap, gold)],
                    size, count, output.ctypes.data)
        return output


class BudgetStudy(Study):
    """Use the same exact threshold clauses for the MILP and the subset witness search."""

    def __init__(self, *args, kernel):
        super().__init__(*args)
        assert self.exact_costs
        self.kernel = kernel

    @cached_property
    def loss_inputs(self):
        # Threshold clauses with the same alternatives are already combined
        # by Study.requirements, with the original integer recall weights.
        clauses = self.requirements
        alternatives = np.asarray([mask for clause in clauses for mask in clause], dtype=np.uint64)
        offsets = np.r_[0, np.cumsum([len(clause) for clause in clauses], dtype=np.int32)].astype(np.int32)
        costs = np.asarray(list(clauses.values()), dtype=np.uint64)
        return alternatives, offsets, costs

    def loss(self, mask):
        if mask not in self.losses:
            alternatives, offsets, costs = self.loss_inputs
            self.losses[mask] = self.kernel.loss(mask, alternatives.ctypes.data, offsets.ctypes.data,
                                                 costs.ctypes.data, len(costs))
        return self.losses[mask]


def grouped_planes(weights, matrix, additive):
    size = len(matrix)
    grouped = np.empty((len(weights), 5, size), dtype=np.float64)
    for j in range(5):
        columns = CURVE_GROUPS == j
        grouped[:, j] = weights[:, :STATIC][:, columns] @ matrix[:, columns].T
    grouped[:, 0] += weights[:, len(FINE):len(ORIGINAL)] @ additive[:, :3].T
    grouped[:, 0] += weights[:, len(ORIGINAL):] @ additive[:, 3:].T
    return grouped


def encode(gold):
    assert 0 < gold.shape[1] < 64
    bits = np.left_shift(np.uint64(1), np.arange(gold.shape[1], dtype=np.uint64))
    return np.ascontiguousarray(gold.astype(np.uint64) @ bits)


def canonical_supports(raw, active):
    _, first, ids = np.unique(raw & active, return_index=True, return_inverse=True)
    return first[ids]


def extract(row, content, catalogue):
    matrix, coarse, link, overlap = score_arrays(row, catalogue)
    extra, _, _ = response(content, row, verify=False)
    ids = np.asarray(row["idOrder"], dtype=int)
    gold = evidence_matrix(row)[ids]
    additive = np.column_stack((coarse, extra))
    active = np.r_[matrix.any(axis=0), link.any(), overlap.any(), additive.any(axis=0)]
    curves = np.ascontiguousarray(row["curves"], dtype=float)
    assert curves.shape == (26, 5) and np.all(curves[:, 0] == 1)
    return (matrix[ids], additive[ids], np.ascontiguousarray(link[np.ix_(ids, ids)], dtype=np.uint8),
            np.ascontiguousarray(overlap[np.ix_(ids, ids)]), curves,
            gold, active.astype(np.uint64) @ BITS)


def replay_budget(kernel, extracted, profiles, representatives, raw_count, budget, start, prior=None):
    matrix, additive, links, overlap, curves, gold, _ = extracted
    g = encode(gold)
    union = np.bitwise_or.reduce(g)
    ceiling = np.asarray([exact_coverage(gold, k) for k in KS])
    if prior is None:
        best = np.zeros((raw_count, len(KS)), dtype=np.uint8)
        reach = np.zeros((raw_count, len(KS)), dtype=np.uint64)
    else:
        best, reach = [value.copy() for value in prior]
    evaluated = 0
    batch = max(64, 4_000_000 // (len(matrix) * 5))
    if union:
        for offset in range(start, budget, batch):
            candidates = np.arange(offset, min(offset + batch, budget))
            saturated = np.all((best == ceiling) & (reach == union), axis=1)
            candidates = candidates[~saturated[representatives[candidates]]]
            if not len(candidates):
                continue
            choice = profiles[candidates]
            planes = grouped_planes(choice, matrix, additive)
            dynamic = np.ascontiguousarray(choice[:, STATIC:len(FINE)])
            hits = kernel.replay_masks(planes, curves, dynamic, links, overlap, g)
            np.maximum.at(best, representatives[candidates], np.bitwise_count(hits))
            np.bitwise_or.at(reach, representatives[candidates], hits)
            evaluated += len(candidates)
    return best, reach, ceiling, evaluated


def capture_groups(args, content):
    for key, rows in groupby(matched_rows(args.trace, args.frozen), lambda item: (item[0], item[1]["userId"])):
        snapshot = content.pop(key)
        yield key[0], snapshot, [row for _, row, _ in rows]
    assert not content


def initialize(library, cats, profiles, supports, index, directory, targets):
    global _worker
    _worker = Kernel(library), cats, profiles, supports, index, directory, targets


def evaluate_store(job):
    ordinal, (name, snapshot, rows) = job
    kernel, cats, profiles, supports, index, directory, targets = _worker
    path = directory / f"store-{ordinal:03d}-{targets[-1]}.npz"
    if path.is_file():
        return path, name, len(rows), 0
    completed = [k for k in (3000, REFERENCE, *BUDGETS[1:]) if k < targets[-1]
                 and (directory / f"store-{ordinal:03d}-{k}.npz").is_file()]
    source = directory / f"store-{ordinal:03d}-{completed[-1]}.npz" if completed else None
    cache = {}
    if source:
        with np.load(source, allow_pickle=False) as old:
            cache = {key: old[key] for key in old.files}
    content = Content(snapshot)
    results = {b: [] for b in targets if f"best{b}" not in cache}
    active, pool, gold, seconds = [], [], [], perf_counter()
    for i, row in enumerate(rows):
        extracted = extract(row, content, cats[name])
        projected = canonical_supports(supports, extracted[-1])[index]
        active.append(extracted[-1])
        gold.append(row["goldCount"])
        start = completed[-1] if completed else 0
        prior = ((cache[f"best{start}"][i], cache[f"reach{start}"][i]) if completed else None)
        for budget, by_query in results.items():
            best, reach, ceiling, evaluated = replay_budget(
                kernel, extracted, profiles, projected, len(supports), budget, start, prior)
            by_query.append((best, reach, evaluated))
            start, prior = budget, (best, reach)
        pool.append(ceiling)
    for budget, values in results.items():
        best, reach, evaluated = zip(*values, strict=True)
        cache.update({f"best{budget}": np.asarray(best), f"reach{budget}": np.asarray(reach),
                      f"evaluated{budget}": np.asarray(evaluated, dtype=np.int32)})
    cache.update(active=np.asarray(active), pool=np.asarray(pool), gold=np.asarray(gold))
    temp = path.with_suffix(f".{getpid()}.partial.npz")
    np.savez_compressed(temp, **cache)
    temp.replace(path)
    return path, name, len(rows), perf_counter() - seconds


def budgets_for(target):
    return tuple(b for b in (3000, REFERENCE, 10000, 30000, 100000) if b <= target)


def from_directory(args, profiles, sources, targets):
    catalogue = catalogues(args.trace)
    raw = (profiles != 0).astype(np.uint64) @ BITS
    supports, index = np.unique(raw, return_inverse=True)
    manifest = args.directory / "manifest.json"
    hashes = {name: digest(getattr(args, name)) for name in ("trace", "frozen", "content")}
    record = {"inputs": hashes, "menuDigest": sha256(profiles.tobytes()).hexdigest()}
    if manifest.exists():
        assert json.loads(manifest.read_text(encoding="utf-8")) == record
    else:
        manifest.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    metadata = (catalogue, profiles, supports, index, args.directory, targets)
    if not sources:
        library = build_kernel(args.directory, args.compiler)
        content = content_capture(args.content)
        batches = enumerate(capture_groups(args, content))
        if args.workers == 1:
            initialize(library, *metadata)
            rows = list(progress(map(evaluate_store, batches)))
        else:
            with ProcessPoolExecutor(max_workers=args.workers, initializer=initialize,
                                     initargs=(library, *metadata)) as pool:
                rows = list(progress(pool.map(evaluate_store, batches, buffersize=2 * args.workers)))
        index_by_corpus = {name: i for i, name in enumerate(catalogue)}
        sources = [(str(path), index_by_corpus[name]) for path, name, _, _ in rows]
        (args.directory / f"stores-{targets[-1]}.json").write_text(json.dumps(sources), encoding="utf-8")
    return sources, supports, record


def progress(rows):
    total = 0
    for i, result in enumerate(rows, 1):
        total += result[2]
        if i % 10 == 0:
            print(f"{i} stores, {total} queries", flush=True)
        yield result


def gather(sources, budget):
    columns = {key: [] for key in ("best", "reach", "gold", "pool", "active", "evaluated", "corp")}
    for path, corpus in sources:
        with np.load(path, allow_pickle=False) as entry:
            for key in ("gold", "pool", "active"):
                columns[key].append(entry[key])
            for key in ("best", "reach", "evaluated"):
                columns[key].append(entry[f"{key}{budget}"])
            columns["corp"].append(np.full(len(entry["gold"]), corpus))
    return {key: np.concatenate(values) for key, values in columns.items()}


def analyze(job):
    sources, supports, library, budget, seconds = job
    kernel = Kernel(library)
    data = gather(sources, budget)
    masks = data["active"][:, None] & supports[None, :]
    common_target = gather(sources, BUDGETS[0])["best"].max(axis=1) if budget == BUDGETS[-1] else None
    results = {}
    for i, k in enumerate(KS):
        study = BudgetStudy(data["best"][:, :, i], masks, data["corp"], data["gold"], NAMES, kernel=kernel)
        assert study.loss(0) == study.ref_total - study.total(study.best(0))
        packed = np.ascontiguousarray(data["reach"][:, :, i, None]).view(np.uint8)
        metrics = {
            "oracle": study.metric(study.ref_total),
            "poolCeiling": study.metric(study.total(data["pool"][:, i])),
            "queriesAtPoolCeiling": int((study.reference == data["pool"][:, i]).sum()),
            "reachableLabels": study.labels(packed, study.full),
            "effectiveRank": [study.solve(epsilon, packed, seconds) for epsilon in (Fraction(0), Fraction(1, 100))],
        }
        if common_target is not None:
            target = study.total(common_target[:, i])
            assert target <= study.ref_total
            needed = Fraction(study.ref_total - target, study.denominator)
            metrics["rankAt3000ProfileTarget"] = study.solve(needed, packed, seconds)
        results[str(k)] = metrics
        print(f"{budget} profiles K={k}: {metrics['oracle']:.6f} {metrics['effectiveRank'][0]['lower']}–"
              f"{metrics['effectiveRank'][0]['upper']}", flush=True)
    return str(budget), {"evaluatedSincePrevious": int(data["evaluated"].sum()), "cutoffs": results}


def verify_reference(path, sources, coefficients, supports):
    reference = gather(sources, REFERENCE)
    weights = coefficients[:REFERENCE]
    columns = np.searchsorted(supports, (weights != 0).astype(np.uint64) @ BITS)
    mismatch = {str(k): {"countQueries": 0, "reachQueries": 0} for k in KS[:3]}
    with np.load(path, allow_pickle=False) as cached:
        replay = cached["packed"]
    assert replay.shape[:3] == (3, len(reference["gold"]), REFERENCE)
    for q, active in enumerate(reference["active"]):
        ids = canonical_supports(supports, active)[columns]
        for i, k in enumerate(KS[:3]):
            matches = np.unpackbits(replay[i, q], axis=1, count=int(reference["gold"][q]))
            packed = encode(matches)
            maxima = np.zeros(len(supports), dtype=np.uint8)
            union = np.zeros(len(supports), dtype=np.uint64)
            np.maximum.at(maxima, ids, np.bitwise_count(packed))
            np.bitwise_or.at(union, ids, packed)
            mismatch[str(k)]["countQueries"] += int(np.any(maxima != reference["best"][q, :, i]))
            mismatch[str(k)]["reachQueries"] += int(np.any(union != reference["reach"][q, :, i]))
    maxima = reference["best"].max(axis=1)
    corpora = reference["corp"]
    gold = reference["gold"]
    scores = np.mean([maxima[corpora == i].sum(axis=0) / gold[corpora == i].sum()
                      for i in np.unique(corpora)], axis=0)
    reachable = np.bitwise_count(np.bitwise_or.reduce(reference["reach"], axis=1)).sum(axis=0)
    return {"cacheSha256": digest(path), "queries": len(gold), "supportLevelMismatches": mismatch,
            "distinctRawSupports": int(len(np.unique(columns))),
            "oracle": dict(zip(KS, scores.tolist(), strict=True)),
            "reachableLabels": dict(zip(KS, map(int, reachable), strict=True))}


def validate_budget_lattice(menus):
    for key in ("oracle", "reachableLabels"):
        values = np.asarray([[menu["cutoffs"][str(k)][key] for k in KS] for menu in menus.values()])
        assert np.all(np.diff(values, axis=0) >= 0) and np.all(np.diff(values, axis=1) >= 0), key


def main(args):
    args.directory.mkdir(parents=True, exist_ok=True)
    coefficients = weight_menu()
    targets = budgets_for(args.target)
    index = args.directory / f"stores-{targets[-1]}.json"
    old = json.loads(index.read_text(encoding="utf-8")) if index.is_file() else []
    sources, supports, manifest = from_directory(args, coefficients, old, targets)
    if args.score_only:
        return
    library = build_kernel(args.directory, args.compiler)
    kernel_hash = digest(Path(__file__).with_name("budget_head_tail.cpp"))
    results = {}
    if args.out.is_file():
        previous = json.loads(args.out.read_text(encoding="utf-8"))
        if previous.get("kernelSha256") == kernel_hash and previous.get("solverTimeLimitSeconds") == args.seconds:
            if all(previous.get(key) == value for key, value in manifest.items()):
                results = {k: value for k, value in previous["menus"].items() if int(k) in targets}
    jobs = [(sources, supports, library, b, args.seconds) for b in targets if b in BUDGETS and str(b) not in results]
    if jobs:
        with ProcessPoolExecutor(max_workers=min(args.workers, len(jobs))) as pool:
            results.update(pool.map(analyze, jobs))
    results = dict(sorted(results.items(), key=lambda item: int(item[0])))
    raw = (coefficients != 0).astype(np.uint64) @ BITS
    for budget, menu in results.items():
        menu["distinctRawSupports"] = int(len(np.unique(raw[:int(budget)])))
    validate_budget_lattice(results)
    output = {**manifest, "directions": NAMES, "supportRepertoire": len(supports),
              "kernelSha256": kernel_hash,
              "cutoffs": KS, "solverTimeLimitSeconds": args.seconds, "menus": results}
    if args.reference_replay is not None:
        output["referenceValidation"] = verify_reference(args.reference_replay, sources, coefficients, supports)
    args.out.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--trace", "--frozen", "--content", "--directory", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    parser.add_argument("--target", type=int, choices=BUDGETS, default=BUDGETS[-1])
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--seconds", type=float, default=25)
    parser.add_argument("--compiler", default="g++")
    parser.add_argument("--score-only", action="store_true")
    parser.add_argument("--reference-replay", type=Path)
    args = parser.parse_args()
    if args.workers < 1:
        parser.error("--workers must be positive")
    main(args)
