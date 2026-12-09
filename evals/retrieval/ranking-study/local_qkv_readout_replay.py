"""Paired #222 study of post-expansion readouts and budgeted evidence sets."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
from functools import lru_cache
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from common import (CHAR_BUDGETS, EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator,
                    character_selection, evaluate_order, iter_english_stores, iter_zh_stores, mean_pairwise_jaccard,
                    rank_descending)
from adaptive_qkv import ROOTS, Rules, readout, route_signature
from adaptive_qkv_replay import PROFILES, qkv_context, summarize_oracle
from brightness_graph import unit
from brightness_graph_replay import store_parts
from direction_search import select_directions
from geometry import digest
from inherited_qkv import inherited_observation, local_expand, projected_correction
from inherited_qkv_replay import oracle
from local_qkv_readout import (beam_responses, boundary_leverage, branch_weights, choose_bundle,
                               property_residual, response_correction)
from qkv_offset_retrieval import get_state
from query_innovation import evidence_turnover
from query_innovation_replay import turnover_summary
from residual_budget_selection import build_query_coverage


K = 20
BRANCH_MODES = ("raw", "distinct", "independent", "uniform")
SELECTION = ("mean", "max", "coverage", "elastic")


def paired_expansion(item, store, content, props, *, projection=None):
    base, ids = item["values"], item["ids"]
    start = perf_counter()
    program, executor, observe = qkv_context(store, item, content, props)
    executor.shared = lru_cache(maxsize=1)(executor.shared)
    rules = Rules(program)
    setup_ms = (perf_counter() - start) * 1000
    t0 = perf_counter()
    directions = observe(base)
    u, idf, _ = readout(base)
    utility = np.maximum(0., u - np.percentile(u, 90, axis=0)).mean(axis=1)
    state = inherited_observation(base, directions, ids, utility)
    beams = select_directions(state.hits, utility, 4)
    observer_ms = (perf_counter() - t0) * 1000
    roots = []
    matrix, _, e, _, work = local_expand(base, rules, executor, directions, observer_ms, "innovation",
                                         skip_known_span=True, provenance=roots, projection=projection)
    assert beams[0] == state.selected and len(roots) == work["roots"]
    work["providerIndices"] = list(work["selection"])
    work["providerColumns"] = [int(block.shape[1]) for _, block, _ in roots]
    work.pop("familyRoots")
    work.pop("familyInnovation")
    work.pop("selection")
    work.update(setupMs=setup_ms, observerMs=observer_ms, matrixBytes=matrix.nbytes + e.nbytes,
                localRank=e.shape[1] + np.linalg.matrix_rank(base - base.mean(axis=0), tol=1e-8))
    ray = (directions["A"] + .5 * directions["joint"])[state.selected]
    if projection is not None:
        b = directions["joint"][state.selected:state.selected + 1]
        priority = rules.priority(route_signature(base, b))[:, 0]
        chosen = np.argsort(-priority[projection.pop("rootOrder")], kind="stable")[:ROOTS // 2]
        projection.update(b=b[0], localColumns=np.column_stack([roots[j][2] for j in chosen]))
    return idf, utility, state, beams, ray, roots, matrix, e, executor, work


def generate_scores(item, store, content, parts):
    props, terms, idf = parts
    fixed, utility, state, beams, ray, roots, matrix, e, executor, work = paired_expansion(item, store, content, props)
    old = state.scores[:, state.selected]
    corrections, diagnostics, timings = {}, {}, {}
    scores = {"fixed67IDF": fixed, "simplePool": utility, "inherit": old}

    def timed(name, fn):
        start = perf_counter()
        scores[name] = fn()
        timings[name] = (perf_counter() - start) * 1000

    timed("expandedIDF", lambda: readout(matrix)[1])
    timed("oldMask", lambda: old + projected_correction(old[:, None], state.hits[:, [state.selected]], e)[:, 0])
    for mode in BRANCH_MODES:
        t0 = perf_counter()
        x, w = branch_weights(item["values"], roots, ray, mode)
        scores["branch/" + mode] = x @ w
        timings["branch/" + mode] = (perf_counter() - t0) * 1000
        diagnostics["massError/" + mode] = abs(w.sum() - ray.sum())
        assert diagnostics["massError/" + mode] < 1e-10

    t0 = perf_counter()
    cov, qw = build_query_coverage(terms[item["inv"]], item["row"]["id"], content, idf)
    rel = executor.shared()
    q = rel["q_std_4x4"].ravel()
    m = rel["m_std_4x4"].reshape(len(old), -1)
    masks = (rel["m_mask"] * rel["q_mask"]).reshape(m.shape).astype(bool)
    diagnostic_masks = {"properties": (q, m, masks, None),
                        "timeCenter": (q[12:13], m[:, 12:13], masks[:, 12:13], None),
                        "terms": (np.ones(len(qw)), cov, np.ones(cov.shape, dtype=bool), qw)}
    pools = {"top20": state.hits[:, state.selected].astype(float),
             "soft": np.maximum(old - old.min(), 0.) + np.ptp(old) / len(old)}
    pools["soft"] = pools["soft"] if pools["soft"].any() else np.ones(len(old))
    y = matrix[:, item["values"].shape[1]:]
    frame = unit((y - y.mean(axis=0)).T).T
    work["residualSetupMs"] = (perf_counter() - t0) * 1000
    for name, (query, memory, available, demand) in diagnostic_masks.items():
        diagnostics["available/" + name] = float(available.any(axis=0).sum())
        for pool_name, pool in pools.items():
            t0 = perf_counter()
            target, r = property_residual(query, memory, available, pool, demand)
            key = f"{name}/{pool_name}"
            diagnostics["residualNorm/" + key] = float(np.linalg.norm(r))
            diagnostics["targetNovelFraction/" + key] = (np.linalg.norm(e.T @ target)
                                                          / max(1e-12, np.linalg.norm(target))) ** 2
            shared_ms = (perf_counter() - t0) * 1000
            for tag, basis in (("raw", frame), ("innovation", e)):
                name2 = f"{tag}/{key}"
                timed(name2, lambda: old + response_correction(basis, target, old, orthogonal=tag == "innovation"))
                timings[name2] += shared_ms
                corrections[name2] = scores[name2] - old
    key = "innovation/terms/top20"
    timed("branch+residual", lambda: scores["branch/independent"] + corrections[key])
    tie = np.argsort(item["ids"])
    old_order = rank_descending(old, tie)
    t0 = perf_counter()
    leverage = boundary_leverage(old, old_order, e, K)
    diagnostics["meanBoundaryLeverage"] = leverage.mean()
    timed("localBoundary", lambda: old + leverage * corrections[key])
    timings["localBoundary"] = (perf_counter() - t0) * 1000
    for name, change in corrections.items():
        diagnostics["relativeCorrection/" + name] = float(np.linalg.norm(change) / max(1e-12, np.linalg.norm(old)))

    t0 = perf_counter()
    target_scores = []
    for b in beams:
        target, _ = property_residual(*diagnostic_masks["terms"][:3], state.hits[:, b], qw)
        original = state.scores[:, b]
        target_scores.append(original + response_correction(e, target, original, orthogonal=True))
    bank = np.column_stack(target_scores)
    orders = np.column_stack([rank_descending(col, tie) for col in bank.T])
    demand = beam_responses(bank, orders, K)
    work["beamReadoutMs"] = (perf_counter() - t0) * 1000
    return scores, demand, timings, diagnostics, matrix, work


def budget_scores(rec, chosen, gold, sizes, terms, cap):
    used = sizes[chosen].sum()
    assert used <= cap and len(np.unique(chosen)) == len(chosen)
    hit = int(gold[chosen].any(axis=0).sum())
    rec.update({f"charHits@{cap}": hit, f"charAny@{cap}": float(hit > 0),
                f"charAll@{cap}": float(hit == gold.shape[1]), f"charCount@{cap}": len(chosen),
                f"charUsed@{cap}": float(used)})
    if cap == 4096:
        rec["redundancy@char4096"] = mean_pairwise_jaccard(terms, chosen)


def judge(item, terms, scores, demand, work, timings):
    gold, sizes, ids = (item[key] for key in ("gold", "sizes_row", "ids"))
    tie = np.argsort(ids)
    ranks, costs = {}, {}
    for name, score in {**scores, "beam/mean": demand.mean(axis=1), "beam/max": demand.max(axis=1)}.items():
        start = perf_counter()
        ranks[name] = rank_descending(score, tie)
        costs[name] = (perf_counter() - start) * 1000
    fallback = ranks["innovation/terms/top20"]
    start = perf_counter()
    ranks["beam/coverage"] = choose_bundle(demand, fallback, sizes, limit=len(sizes))
    work["coverageOrderMs"] = (perf_counter() - start) * 1000
    ranks["beam/elastic"] = ranks["beam/coverage"]
    ranks["production"] = np.asarray(item["row"]["order"])
    records = {name: evaluate_order(order, gold, sizes, terms) for name, order in ranks.items()}
    for kind in SELECTION[2:]:
        for cap in CHAR_BUDGETS:
            start = perf_counter()
            chosen = choose_bundle(demand, fallback, sizes, limit=len(sizes), budget=cap, elastic=kind == "elastic")
            work[f"{kind}SelectionMs/{cap}"] = (perf_counter() - start) * 1000
            budget_scores(records["beam/" + kind], chosen, gold, sizes, terms, cap)
    for k, val in costs.items():
        work[f"sortMs/{k}"] = val
    for k, val in timings.items():
        work[f"readoutMs/{k}"] = val
    for cap in CHAR_BUDGETS:
        start = perf_counter()
        character_selection(fallback, sizes, cap)
        work[f"staticSelectionMs/{cap}"] = (perf_counter() - start) * 1000
    old = ranks["inherit"]
    changes = {name: evidence_turnover(old, rank, gold, K) for name, rank in ranks.items()}
    # Gold labels outside the eligible pool have no finite rank in any arm.
    active = gold[:, gold.any(axis=0)]
    for name, rank in ranks.items():
        delta = active[old].argmax(axis=0) - active[rank].argmax(axis=0)
        changes[name].update(labelsMovedUp=int((delta > 0).sum()), labelsMovedDown=int((delta < 0).sum()),
                             totalRankAdvance=int(delta.sum()))
    return records, changes


def percentile_table(rows, *, absolute_max=False):
    return {k: (float(max(abs(r[k]) for r in rows)) if absolute_max and k.startswith("massError/")
                else np.percentile([r[k] for r in rows], [50, 95]).tolist()) for k in rows[0]}


def cohort(stores, limit):
    acc, changes, reach = defaultdict(MetricAccumulator), defaultdict(list), defaultdict(list)
    diagnostics, work = [], []
    for store in stores:
        content = store["content"]
        parts = None if content is None else store_parts(store["snapshot"], content, store["items"][0]["row"])
        corpus = store["corpus"]
        for item in store["items"]:
            c = content if parts is not None else item["content"]
            p = parts if parts is not None else store_parts(item["snapshot"], c, item["row"])
            scores, demand, timings, condition, matrix, costs = generate_scores(item, store, c, p)
            terms = p[1][item["inv"]]
            records, moves = judge(item, terms, scores, demand, costs, timings)
            for name, record in records.items():
                acc[name].add(corpus, record)
                changes[name].append(moves[name])
            gold, ids = item["gold"], item["ids"]
            draws = get_state(67 + len(work), PROFILES, matrix.shape[1])
            union0, best0 = oracle(item["values"], gold, ids, draws)
            union, best = oracle(matrix, gold, ids, draws)
            reach["fixed67"].append((corpus, gold.shape[1], best0, int(union0.sum()), 0, 0))
            reach["expanded"].append((corpus, gold.shape[1], best, int(union.sum()),
                                      int((union & ~union0).sum()), int((union0 & ~union).sum())))
            reach["expandedWith67Witnesses"].append((corpus, gold.shape[1], max(best, best0),
                                                      int((union | union0).sum()), int((union & ~union0).sum()), 0))
            diagnostics.append(condition)
            work.append(costs)
            if len(work) % 300 == 0:
                print(len(work), flush=True)
            if len(work) == limit:
                break
        if len(work) == limit:
            break
    assert work
    return {"queries": len(work), "arms": {k: v.summarize() for k, v in acc.items()},
            "turnover": {k: turnover_summary(rows) for k, rows in changes.items()},
            "sampledReachability": {k: summarize_oracle(rows) for k, rows in reach.items()},
            "diagnostics": percentile_table(diagnostics, absolute_max=True), "workP50P95": percentile_table(work)}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    for k, v in (("en-trace", EN_TRACE), ("en-frozen", EN_FROZEN), ("en-content", EN_CONTENT), ("zh-trace", ZH_TRACE)):
        ap.add_argument("--" + k, type=Path, default=v)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--limit", type=int)
    ap.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    a = ap.parse_args()
    out = {"runAt": datetime.now(timezone.utc).isoformat(), "profiles": PROFILES, "k": K,
           "limit": a.limit, "inputs": {}}
    started = perf_counter()
    for name, args, loader in (("en", ("en_trace", "en_frozen", "en_content"), iter_english_stores),
                               ("zh", ("zh_trace",), iter_zh_stores)):
        if a.cohort in (name, "both"):
            files = [getattr(a, key) for key in args]
            out["inputs"][name] = [{"path": str(path), "sha256": digest(path)} for path in files]
            out[name] = cohort(loader(*files), a.limit)
    out["elapsedSeconds"] = perf_counter() - started
    a.out.write_text(json.dumps(out, indent=2, allow_nan=False, sort_keys=True) + "\n", encoding="utf-8")
