"""Measure generated QKV span and structured ablation on a fixed full-corpus replay."""
import argparse
from collections import defaultdict
from dataclasses import asdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np
from scipy.optimize import nnls

from algebraic_basis import STATIC_CURVE_GROUP
from full_corpus import static_score_arrays
from geometry import digest, read_json
from joint_reachability import solve_coverage_mip
from qkv_factor import OPERATORS, Plan, ancestry, declared_graphs, generate
from qkv_kernels import OffsetMatch, kernel_bank, ring_bank
from qkv_replay import NEW, REBUILT, factor, gram_update, rank_info, reconstruct
from scorecards import evidence_matrix
from tensor_operators import Content, sparse_bytes
from unified_tensor import NAMES, content_capture, matching_stores, response

STATIC_NAMES = tuple(n for n in NAMES if not n.startswith("dynamic.")) + NEW
AXES = {
    "termSource": {"D:termFrequency"}, "temporalSource": {"D:event", "D:mentions"},
    "positionSource": {"D:termPosition"}, "offsetAddress": {"A:offset"},
    "relationAddress": {"K:relation", "K:relation-mix", "A:relation"},
    "intervalMatch": {"M-family:interval"}, "dotMatch": {"M:dot"},
    "saturation": {"K:saturate", "K:saturate-reduce"},
    "normalized": {"normalize:True"}, "fullWindow": {"window:full"},
    "earlyNonlinearity": {"order:relationAfterSaturate"},
    "interaction": {"interaction"}, "multistage": {"multistage"},
    "bothAddress": {"A:offset", "K:relation", "K:relation-mix", "A:relation"},
}
MIP_ARMS = ("old53", "prior62", "expanded", "offsetAddress", "bothAddress")
SEED = 221
MIP_TIME = 0.20
MARGIN = 1e-3
CHAR_BUDGETS = (4096, 16000)


def tags_for(name, records):
    v = records[name]
    tags = {f"{axis}:{v[axis]}" for axis in ("D", "A", "M", "K")}
    if v["D"] in ("event", "mentions"):
        tags.add("M-family:interval")
    if name in NEW:
        tags.update(("D:semantic", "M:dot") if name in ("componentVector", "relationCross", "pastLexFutureVector") else ())
        tags.update(("D:termFrequency", "M:equal") if name != "componentVector" else ())
        if name != "relationCross":
            tags.add("normalize:True")
        if name in ("componentVector", "gaussian3", "gaussian12", "exponential20", "pastLexFutureVector"):
            tags.add("window:full")
        if name in ("relationCross", "pastLexFutureVector"):
            tags.add("interaction")
    return tags


def compare_cols(matrix, eps=1e-11):
    """Capture-specific positive-ray aliases, including exact response copies."""
    norm = np.linalg.norm(matrix, axis=0)
    live = np.flatnonzero(norm > eps)
    unit = matrix[:, live] / norm[live]
    similarity = unit.T @ unit
    mapping = {}
    for j, index in enumerate(live):
        candidates = np.flatnonzero(similarity[:j, j] > 1 - 1e-12)
        aliases = [int(live[i]) for i in candidates if np.linalg.norm(unit[:, i] - unit[:, j]) <= eps]
        mapping[int(index)] = aliases + [int(index)]
    return mapping


def local_scores(x, rng, budget, basis, *, replay_weights=False):
    """Sample local orthogonal coordinates or positive feature coefficients."""
    n, d = x.shape
    start = perf_counter()
    if basis is not None:
        u, s, vt = basis
        rank = (s > s[0] * 1e-10).sum()
        z = rng.normal(size=(rank, budget))
        weights = vt[:rank].T @ (z / s[:rank, None])
        scores = x @ weights if replay_weights else u[:, :rank] @ z
    else:
        weights = rng.exponential(size=(d, budget))
        supports = (1, 4, 8, 16, d)
        for k in range(budget):
            size = min(d, supports[k % len(supports)])
            weights[rng.permutation(d)[size:], k] = 0
        scores = x @ weights
    support = np.count_nonzero(abs(weights) > 1e-9, axis=0)
    bound_scale = np.max(abs(weights), axis=0, initial=0)
    return scores, support, bound_scale, perf_counter() - start


def character_rank(orders, gold, sizes, budget):
    hits = [gold[character_selection(order, sizes, budget)].any(axis=0) for order in orders]
    return np.asarray(hits, dtype=bool).reshape(len(orders), gold.shape[1])


def character_selection(order, sizes, budget):
    # Each profile has a different prefix and leftover budget after its first
    # oversized item. Binary search the initial prefix, then skip oversized items.
    lengths = sizes[order]
    used = np.cumsum(lengths)
    stop = np.searchsorted(used, budget, side="right")
    found = [order[:stop]]
    left = budget - (used[stop - 1] if stop else 0)
    while stop < len(order):
        fits = np.flatnonzero(lengths[stop:] <= left)
        if not len(fits):
            break
        stop += fits[0]
        found.append(order[stop:stop + 1])
        left -= lengths[stop]
        stop += 1
    return np.concatenate(found) if len(found) > 1 else found[0]


def candidate_rank(scores, ids):
    return ids[np.argsort(-scores[ids].T, axis=1, kind="stable")]


def retrieval(x, gold, ids, sizes, seed, budget, domain, seconds, characters, target=None,
              setup_seconds=0.):
    """Record equal-count results and the complete batches fitting a time cap."""
    rng = np.random.default_rng(seed)
    outcomes, reachable, costing, support = [], [], [], []
    count = 0
    start = perf_counter()
    basis = np.linalg.svd(x, full_matrices=False) if domain == "real" else None
    elapsed = setup_seconds + perf_counter() - start
    timed = 0
    for begin in range(0, budget, 16):
        scores, active, _, sampling = local_scores(x, rng, min(16, budget - begin), basis)
        start = perf_counter()
        order = candidate_rank(scores, ids)
        hits = gold[order[:, :20]].any(axis=1)
        outcomes.extend(hits.sum(axis=1))
        reachable.append(hits.any(axis=0))
        support.extend(active.tolist())
        elapsed += sampling + perf_counter() - start
        count += len(hits)
        if elapsed <= seconds:
            timed = count
        costing.extend([elapsed] * len(hits))
        if characters:
            yield_hits = [character_rank(order, gold, sizes, c).sum(axis=1) for c in CHAR_BUDGETS]
            if begin == 0:
                chars = list(map(list, yield_hits))
            else:
                for prior, vals in zip(chars, yield_hits, strict=True):
                    prior.extend(vals)
    outcomes = np.asarray(outcomes)
    best = int(outcomes.max())
    winners = outcomes == best
    target = best if target is None else target
    meeting = np.flatnonzero(outcomes >= target) if target > 0 else np.array([], dtype=int)
    return {"best": best, "union": int(np.any(reachable, axis=0).sum()),
            "timed": int(outcomes[:timed].max(initial=0)), "timedCount": timed,
            "elapsed": elapsed, "toBestSeconds": costing[int(np.flatnonzero(winners)[0])],
            "nonzeroAtBest": int(np.asarray(support)[winners].min()),
            "target": target, "targetReached": bool(len(meeting)),
            "targetMilliseconds": 1000 * costing[meeting[0]] if len(meeting) else None,
            "targetNonzero": int(np.min(np.asarray(support)[meeting])) if len(meeting) else None,
            **({f"char{c}": int(max(v)) for c, v in zip(CHAR_BUDGETS, chars, strict=True)} if characters else {})}


def summary(rows):
    groups = defaultdict(list)
    for corpus, total, value in rows:
        groups[corpus].append((total, value))
    by_corpus = {}
    for corpus, items in groups.items():
        denom = sum(total for total, _ in items)
        by_corpus[corpus] = {key: sum(item[key] for _, item in items) / denom
                             for key in items[0][1] if key == "best" or key == "timed" or key.startswith("char")}
    all_values = [v for _, _, v in rows]
    successful = [v for v in all_values if v["targetReached"]]
    return {"macro": {key: float(np.mean([v[key] for v in by_corpus.values()]))
                      for key in next(iter(by_corpus.values()))},
            "perCorpus": by_corpus, "reachable": sum(v["union"] for v in all_values),
            "timedProfileMedian": float(np.median([v["timedCount"] for v in all_values])),
            "millisecondsMedian": 1000 * float(np.median([v["elapsed"] for v in all_values])),
            "millisecondsToOwnBestMedian": 1000 * float(np.median([v["toBestSeconds"] for v in all_values])),
            "nonzeroAtOwnBestMedian": float(np.median([v["nonzeroAtBest"] for v in all_values])),
            "positiveMatchedTargets": sum(v["target"] > 0 for v in all_values),
            "targetsReached": len(successful),
            "targetMillisecondsMedian": float(np.median([v["targetMilliseconds"] for v in successful]))
            if successful else None,
            "targetNonzeroMedian": float(np.median([v["targetNonzero"] for v in successful]))
            if successful else None}


def centered(x):
    return x - x.mean(axis=0)


def benchmark_fusion(content_path):
    """Measure fixed-coefficient execution on captured topology and synthetic signals."""
    graphs = [g for g in generate() if g.op == "offset"]
    rng = np.random.default_rng(SEED)
    results = []
    for snapshot in content_capture(content_path).values():
        content = Content(snapshot)
        match = OffsetMatch(content.relations["turn"], snapshot["ordinal"])
        plan = Plan(graphs, match)
        channels = rng.normal(size=(match.size, len(plan.inputs)))
        responses = {g.params[0]: col for g, col in zip(plan.inputs, channels.T, strict=True)}
        weights = rng.normal(size=(len(plan.taps), len(plan.inputs)))
        coordinates = [weights[plan.taps.index(g.params), plan.inputs.index(g.args[0])] for g in plan.graphs]
        start = perf_counter()
        fused = plan.fuse_offsets(weights)
        compile_ms = (perf_counter() - start) * 1000
        flattened = channels.T.ravel()
        error = 0.
        for _ in range(7):
            start = perf_counter()
            materialized = plan.execute(responses, {}) @ coordinates
            materialized_ms = (perf_counter() - start) * 1000
            start = perf_counter()
            direct = fused @ flattened
            fused_ms = (perf_counter() - start) * 1000
            error = max(error, float(abs(materialized - direct).max()))
            results.append((compile_ms, materialized_ms, fused_ms, sparse_bytes(fused), error))
    observed = np.asarray(results)
    assert len(results) and observed[:, 4].max() < 1e-10
    return {"stores": len(results) // 7, "repetitionsPerStore": 7,
            "p50p95": dict(zip(("compileMs", "materializedMs", "fusedMs", "fusedBytes", "absoluteError"),
                               np.percentile(observed, [50, 95], axis=0).T.tolist(), strict=True)),
            "maxAbsoluteError": float(observed[:, 4].max()),
            "contentSha256": digest(content_path), "signals": "seeded synthetic on captured topology"}


def frames(args, graphs, stride=1, *, offset_context=False):
    stores = content_capture(args.content)
    folds = {(r["dataset"], r["userId"], r["id"]): r["fold"] for r in read_json(args.folds)["rows"]}
    prepared = []
    for name, snap, queries in matching_stores(args, stores, folds):
        content = Content(snap)
        match = OffsetMatch(content.relations["turn"], snap["ordinal"])
        prepared.append((name, snap, queries, match))
    width = max(int(match.offsets[-1]) for _, _, _, match in prepared)
    positions = [STATIC_NAMES.index(name) for name in REBUILT]
    query_index = 0
    for name, snap, queries, match in prepared:
        current = [row for j, (row, _) in enumerate(queries, start=query_index) if j % stride == 0]
        query_index += len(queries)
        if not current:
            continue
        content = Content(snap)
        bank, rings = kernel_bank(match.offsets), ring_bank(match.offsets)
        compiled = match.compile(bank, [True] * len(bank))
        start = perf_counter()
        plan = Plan(graphs, match)
        compile_ms = (perf_counter() - start) * 1000
        assert "statementCharacters" in snap, "Capture must include exact statement UTF-16 lengths"
        for row in current:
            fine, coarse = static_score_arrays(row)
            extras, _, _ = response(content, row, verify=False)
            old = np.column_stack((fine, coarse, extras))
            rebuilt, prior, _ = reconstruct(content, match, bank, rings, compiled, row)
            error = float(abs(old[:, positions] - rebuilt).max())
            assert error <= 1e-12
            values = np.column_stack((old, prior))
            ids = np.asarray(row["idOrder"])
            lookup = dict(zip(STATIC_NAMES, values[ids].T, strict=True))
            start = perf_counter()
            generated = plan.execute(lookup, content.relations)
            gen_ms = (perf_counter() - start) * 1000
            if offset_context:
                taps = match
            else:
                # Deliberately use one lane to measure its complete offset parameter span.
                taps = np.zeros((len(ids), width * 2))
                idx = np.flatnonzero(match.offsets)
                offsets = match.offsets[idx]
                slot = offsets + width - (offsets > 0)
                taps[:, slot] = match.gather(lookup["event.queryCoverage"][:, None])[:, idx, 0]
            curves = np.asarray(row["curves"])
            yield (name, row, ids, np.asarray(snap["statementCharacters"])[np.argsort(ids)],
                   np.column_stack((values, generated[np.argsort(ids)])), curves, taps,
                   error, gen_ms, compile_ms, sum(map(sparse_bytes, plan.plans)))


def mip_scores(x, gold, ids):
    results = {}
    for domain, lower in (("real", -1.), ("cone", 0.)):
        result = solve_coverage_mip(x, gold, 20, lower, MIP_TIME, MARGIN)
        weights = result.pop("w_active")
        result["replay"] = int(gold[candidate_rank((x @ weights)[:, None], ids)[0, :20]].any(axis=0).sum()
                               ) if weights is not None else None
        results[domain] = result
    return results


def mip_witnesses(args):
    """Turn sampled score orders into checked witnesses for the bounded MIP."""
    reference = read_json(args.witness_menu)
    for key, expected in reference["inputSha256"].items():
        if digest(getattr(args, key)) != expected:
            raise ValueError(f"{key} differs from the reference menu")
    stride, budget = reference["mipStride"], reference["profilesPerQuery"]
    groups = reference["ablationColumns"]
    graphs = tuple(dict.fromkeys(generate()))
    matches = []
    for batch, frame in enumerate(frames(args, graphs, stride)):
        name, row, ids, _, values, curves, *_ = frame
        group = np.r_[STATIC_CURVE_GROUP, np.zeros(values.shape[1] - 58, dtype=int)]
        tail = centered(values * curves[25, group])
        gold = evidence_matrix(row)
        index = batch * stride
        for arm in MIP_ARMS:
            x = tail[:, groups[arm]]
            scale = np.max(abs(x), axis=0)
            x = x / np.where(scale > 1e-12, scale, 1)
            for domain in ("real", "cone"):
                rng = np.random.default_rng(SEED + index)
                basis = np.linalg.svd(x, full_matrices=False) if domain == "real" else None
                outcomes, count = [], 0
                for offset in range(0, budget, 16):
                    scores, _, bound, _ = local_scores(x, rng, min(16, budget - offset), basis,
                                                       replay_weights=True)
                    order = candidate_rank(scores, ids)
                    if len(ids) <= 20:
                        valid = np.ones(len(order), dtype=bool)
                    else:
                        col = np.arange(len(order))
                        gap = scores[order[:, 19], col] - scores[order[:, 20], col]
                        valid = (bound > 0) & (gap > (MARGIN + 1e-8) * bound)
                    count += int(valid.sum())
                    outcomes.extend(gold[order[valid, :20]].any(axis=1).sum(axis=1).tolist())
                matches.append({"index": index, "corpus": name, "query": row["id"], "arm": arm,
                                "domain": domain, "marginWitness": max(outcomes, default=0),
                                "validProfiles": count})
    recorded = {(r["index"], r["corpus"], r["query"], r["arm"], r["domain"]) for r in reference["mip"]}
    observed = {(r["index"], r["corpus"], r["query"], r["arm"], r["domain"]) for r in matches}
    assert observed == recorded
    return {"witnesses": matches, "profilesPerQuery": budget, "mipStride": stride,
            "menuSha256": digest(args.witness_menu), "margin": MARGIN}


def fit(args):
    graphs = tuple(dict.fromkeys(generate()))
    width = len(STATIC_NAMES) + len(graphs)
    per_query = []
    full = np.empty((0, width))
    taps_gram = None
    timing = []
    for number, frame in enumerate(frames(args, graphs), 1):
        corpus, row, ids, chars, values, curves, taps, error, gen_ms, build_ms, size = frame
        block = factor(values, curves[:20])
        full = gram_update(full, block)
        taps = centered(taps)
        taps_gram = taps.T @ taps if taps_gram is None else taps_gram + taps.T @ taps
        x = centered(values * curves[25, np.r_[STATIC_CURVE_GROUP, np.zeros(width - 58, dtype=int)]])
        per_query.append((corpus, row["id"], ids, chars, x, evidence_matrix(row)))
        timing.append((error, gen_ms, build_ms, size))
        if number % 300 == 0:
            print("span", number, flush=True)
    assert len(per_query) and np.all(np.isfinite(full))
    aliases = compare_cols(full)
    canonical = [i for i, eq in aliases.items() if len(eq) == 1]
    records = declared_graphs()
    tags = [tags_for(name, records) for name in STATIC_NAMES] + [ancestry(g) for g in graphs]
    relation = {i: [] for i in canonical}
    for index, equiv in aliases.items():
        relation[equiv[0]].append(index)
    groups = {
        "old53": np.arange(58), "prior62": np.arange(67), "expanded": np.asarray(canonical),
        **{key: np.asarray([i for i in canonical if any(not tags[j] & exclude for j in relation[i])])
           for key, exclude in AXES.items()},
    }
    ranks = {key: rank_info(full[:, cols])[0] for key, cols in groups.items()}
    _, s = rank_info(full[:, canonical])
    left, _, _ = np.linalg.svd(full[:, :67], full_matrices=False)
    left = left[:, :ranks["prior62"]]
    beyond = full[:, 67:]
    residuals = np.linalg.norm(beyond - left @ (left.T @ beyond), axis=0) / np.maximum(1e-15, np.linalg.norm(beyond, axis=0))
    cone = {}
    cone_dict = full[:, groups["prior62"]]
    norms = np.linalg.norm(cone_dict, axis=0)
    cone_dict = cone_dict[:, norms > 1e-12] / norms[norms > 1e-12]
    for index in canonical:
        if index >= 67:
            b = full[:, index] / np.linalg.norm(full[:, index])
            cone[index] = float(nnls(cone_dict, b)[1])
    tap_eigs = np.linalg.eigvalsh(taps_gram)[::-1]
    tap_rank = int((tap_eigs > tap_eigs[0] * 1e-12).sum())
    metrics, local_ranks, mips, fixed = defaultdict(list), [], [], defaultdict(list)
    for q, (corpus, identifier, ids, chars, x, gold) in enumerate(per_query):
        n_evidence = gold.shape[1]
        scale = np.max(abs(x), axis=0)
        xn = x / np.where(scale > 1e-12, scale, 1)
        local_ranks.append([rank_info(x[:, groups[k]])[0] for k in ("old53", "prior62", "expanded")])
        targets = {}
        for label, inds in groups.items():
            a = xn[:, inds]
            majors = label in ("old53", "prior62", "expanded")
            for domain in ("real", "cone") if majors else ("cone",):
                rec = retrieval(a, gold, ids, chars, SEED + q, args.profiles, domain,
                                args.milliseconds / 1000, majors, targets.get(domain),
                                timing[q][1] / 1000 if np.any(inds >= 67) else 0.)
                if label == "old53":
                    targets[domain] = rec["best"]
                metrics[label, domain].append((corpus, n_evidence, rec))
            if majors:
                order = candidate_rank(a.mean(axis=1)[:, None], ids)
                fixed[label].append((corpus, n_evidence, {"best": int(gold[order[0, :20]].any(axis=0).sum()),
                    **{f"char{b}": int(character_rank(order, gold, chars, b).sum()) for b in CHAR_BUDGETS}}))
            if q % args.mip_stride == 0 and label in MIP_ARMS:
                active = scale[inds] > 1e-12
                for domain, result in mip_scores(a[:, active], gold, ids).items():
                    mips.append({"index": q, "corpus": corpus, "query": identifier, "arm": label,
                                 "domain": domain, "gold": n_evidence, "pool": int(gold.any(axis=0).sum()), **result})
        if (q + 1) % 300 == 0:
            print("retrieval", q + 1, flush=True)
    times = np.asarray(timing)
    return {
        "queries": len(per_query), "gold": sum(x[-1].shape[1] for x in per_query),
        "syntacticGraphs": len(generate()), "canonicalGraphs": len(graphs),
        "nonconstantPositiveRaysIncludingBaseline": len(canonical), "removedConstantColumns": width - len(aliases),
        "captureAliasGroups": [v for v in relation.values() if len(v) > 1],
        "directionOrder": STATIC_NAMES, "declared": records, "operatorContracts": OPERATORS,
        "generated": [{"index": i + 67, "expr": asdict(g), "dependencies": sorted(tags[i + 67]),
                       "relativeResidualPrior62": float(residuals[i]),
                       "normalizedConeResidualPrior": cone.get(i + 67)} for i, g in enumerate(graphs)],
        "ablationColumns": {k: v.tolist() for k, v in groups.items()},
        "ablationAxes": {k: sorted(v) for k, v in AXES.items()}, "S20Rank": ranks,
        "S20Spectrum": s.tolist(), "localTailRankMedian": np.median(local_ranks, axis=0).tolist(),
        "completeEventOffsetSpan": {"rays": taps_gram.shape[0], "rankAtRelativeSpectrum1e-6": tap_rank,
                                    "spectrum": np.sqrt(np.maximum(0, tap_eigs)).tolist()},
        "retrieval": {f"{arm}/{domain}": summary(rows) for (arm, domain), rows in metrics.items()},
        "fixed": {k: {metric: float(np.mean([sum(v[metric] for c, _, v in seq if c == corpus) /
                                              sum(n for c, n, _ in seq if c == corpus)
                                              for corpus in sorted({c for c, _, _ in seq})]))
                      for metric in seq[0][-1]} for k, seq in fixed.items()},
        "mip": mips, "mipSettings": {"timeLimitSeconds": MIP_TIME, "gap": MARGIN,
                                    "bounds": {"real": [-1, 1], "cone": [0, 1]}, "slot": 26},
        "compileMillisecondsMedianPerQueryWeighted": float(np.median(times[:, 2])),
        "computeMillisecondsMedian": float(np.median(times[:, 1])),
        "maxSparsePlanBytes": int(times[:, 3].max()), "priorReconstructionError": float(times[:, 0].max()),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("content", "out"):
        parser.add_argument(f"--{flag}", required=True, type=Path)
    for flag in ("trace", "frozen", "folds"):
        parser.add_argument(f"--{flag}", type=Path)
    parser.add_argument("--fusion-only", action="store_true")
    parser.add_argument("--witness-menu", type=Path)
    parser.add_argument("--profiles", type=int, default=64)
    parser.add_argument("--milliseconds", type=float, default=10)
    parser.add_argument("--mip-stride", type=int, default=251)
    args = parser.parse_args()
    assert args.profiles > 0 and args.milliseconds > 0 and args.mip_stride > 0
    if args.fusion_only and args.witness_menu:
        parser.error("choose one measurement mode")
    if args.fusion_only:
        result = benchmark_fusion(args.content)
    else:
        if not all((args.trace, args.frozen, args.folds)):
            parser.error("full replay requires --trace, --frozen and --folds")
        result = mip_witnesses(args) if args.witness_menu else {
                  "profilesPerQuery": args.profiles, "millisecondsPerQuery": args.milliseconds,
                  "mipStride": args.mip_stride,
                  "inputSha256": {k: digest(getattr(args, k)) for k in ("content", "trace", "frozen", "folds")},
                  **fit(args)}
    args.out.write_text(json.dumps({"runAt": datetime.now(timezone.utc).isoformat(), **result},
                                   indent=2) + "\n", encoding="utf-8")
