"""Validate local execution and set exchange for one discovery-selected joint policy."""
import argparse
from collections import Counter
from itertools import combinations
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from effective_rank import CURVE_GROUPS, DIRECTIONS as FINE, STATIC
from full_corpus import candidate_orders, catalogues, score_arrays
from geometry import digest, read_json
from tensor_operators import Content, diffuse, local_diffusion, solve_diffusion, truncated_diffusion
from unified_tensor import (content_capture, fold_policy, joint_profiles, matching_stores,
                            response, selection_controls, selection_summary)


def working_set_peak():
    try:
        import resource
    except ImportError:
        try:
            import psutil
        except ImportError:
            return None
        return getattr(psutil.Process().memory_info(), "peak_wset", None)
    import sys
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak if sys.platform == "darwin" else 1024 * peak


def query_control(row, content, catalogue, coefficients):
    start = perf_counter()
    old, coarse, link, overlap = score_arrays(row, catalogue)
    new, _, _ = response(content, row, verify=False)
    extras = np.column_stack((coarse, new))
    curves = np.asarray(row["curves"])[:min(20, len(old))]
    ids = np.asarray(row["idOrder"])
    _, order = next(candidate_orders(old, extras, link, overlap, ids, curves, coefficients[None, :]))
    replay_ms = (perf_counter() - start) * 1e3
    sv = coefficients[:STATIC] * curves.mean(axis=0)[CURVE_GROUPS]
    scores = old @ sv + extras @ coefficients[len(FINE):]
    start = perf_counter()
    hits, edits = selection_controls(row, overlap, scores, order[0])
    exchange_ms = (perf_counter() - start) * 1e3
    return hits, edits, replay_ms, exchange_ms, order[0]


def check_local(row, content, first):
    order = np.asarray(row["idOrder"])
    inv = np.argsort(order)
    signal = np.asarray(row["coarse"])[order, 0]
    turn = content.relations["turn"]
    target = inv[first]
    value, closure = local_diffusion(turn, signal, target, 4)
    global_truncated = truncated_diffusion(turn, signal, 4)
    local_error = np.max(np.abs(value - global_truncated[target]))
    assert local_error <= 1e-12
    converged = solve_diffusion(turn, signal)
    series, bound, _, _ = diffuse(turn, signal)
    solver_error = np.max(np.abs(series - converged))
    assert solver_error <= bound + 1e-12
    return closure / len(order), local_error, solver_error


def relation_identities(relations, counts):
    for name, op in relations.items():
        if np.max(np.abs((op @ op - op).data), initial=0) <= 1e-12:
            counts[f"idempotent:{name}"] += 1
    for a, b in combinations(relations, 2):
        left, right = relations[a], relations[b]
        if np.max(np.abs((left @ right - right @ left).data), initial=0) <= 1e-12:
            counts[f"commute:{a},{b}"] += 1


def main(args):
    coefficients, _ = joint_profiles()
    with np.load(args.cache, allow_pickle=False) as cached:
        data = {name: cached[name] for name in ("fold", "corp_id", "gold")}
        hits = np.bitwise_count(cached["packed"][-1]).sum(axis=2, dtype=np.int64)
    profile = fold_policy(hits, data, len(coefficients))["profiles"]["other"]
    catalogue = catalogues(args.trace)
    stores = content_capture(args.content)
    folds = {(r["dataset"], r["userId"], r["id"]): r["fold"] for r in read_json(args.folds)["rows"]}
    rows, local, performance = [], [], []
    identities = Counter()
    for name, captured, questions in matching_stores(args, stores, folds):
        content = Content(captured)
        relation_identities(content.relations, identities)
        for i, (row, _) in enumerate(questions):
            covered, swaps, replay, exchange, seed = query_control(row, content, catalogue[name], coefficients[profile])
            if i == 0:
                local.append(check_local(row, content, seed))
            rows.append((covered, swaps))
            performance.append((replay, exchange))
    sets, swaps = zip(*rows, strict=True)
    data["sets"], data["swaps"] = np.asarray(sets), np.asarray(swaps)
    assert data["sets"].shape[0] == len(data["fold"])
    assert np.array_equal(data["sets"][:, 0], hits[:, profile])
    closure, local_error, solver_error = np.asarray(local).T
    replay, exchange = np.asarray(performance).T
    result = {
        "contentSha256": digest(args.content), "traceSha256": digest(args.trace), "profile": profile,
        "queries": len(rows), "localChecks": len(local),
        "localFourStepClosureFractionP50P95": np.percentile(closure, [50, 95]).tolist(),
        "localFourStepMaxError": float(local_error.max()), "sparseSolveMaxError": float(solver_error.max()),
        "relationIdentityStoreCounts": dict(identities),
        "fixedProfileReplayMsP50P95": np.percentile(replay, [50, 95]).tolist(),
        "allSixExchangeControlsMsP50P95": np.percentile(exchange, [50, 95]).tolist(),
        "serialProcessPeakWorkingSetBytes": working_set_peak(),
        "jointProfileSelection": selection_summary(data),
    }
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("--trace", "--frozen", "--folds", "--content", "--cache", "--out"):
        parser.add_argument(flag, required=True, type=Path)
    main(parser.parse_args())
