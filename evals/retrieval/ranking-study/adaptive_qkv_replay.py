"""Matched adaptive QKV expansion on the frozen ranking inputs."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from common import (EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator, evaluate_order,
                    iter_english_stores, iter_zh_stores, mean_pairwise_jaccard, rank_descending,
                    stratified_sample_ids)
from adaptive_qkv import (CAP_MS, MODES, ROOTS, Executor, Novelty, Rules, catalogue, dense_novelty,
                          expand, observe, readout, stable_rank)
from brightness_graph import K, select
from brightness_graph_replay import properties, store_parts
from geometry import digest
from joint_reachability import solve_coverage_mip
from qkv_offset_retrieval import get_state, normalize, prefix_witness, sampled_weights, sparse_scores
from residual_budget_selection import build_query_coverage
from shared_property_space import compute_relation_and_interactions
from unified_tensor import exact_coverage


PROFILES = 64
MIP_LIMIT = .25
MARGIN = .001


def budget(rec, score, sizes, ids, gold, cov, qw, bins):
    s = (score - score.min()) / max(1e-12, float(np.ptp(score)))
    for cap in (4096, 16000):
        chosen = select(s[:, None], cov, qw, sizes, ids, cap)
        found = int(gold[chosen].any(axis=0).sum())
        rec.update({f"charHits@{cap}": found, f"charAny@{cap}": float(found > 0),
                    f"charAll@{cap}": float(found == gold.shape[1]), f"charCount@{cap}": len(chosen),
                    f"charUsed@{cap}": float(sizes[chosen].sum())})
        if cap == 4096:
            rec["redundancy@char4096"] = mean_pairwise_jaccard(bins, chosen)


def evaluate(matrix, ids, gold, sizes, draws, cov, qw, bins, elastic):
    start = perf_counter()
    u, score, _ = readout(matrix)
    order = rank_descending(score, np.argsort(ids))
    rank_ms = (perf_counter() - start) * 1000
    ans = evaluate_order(order, gold, sizes, bins)
    elastic_rec, pack_ms = None, None
    if elastic:
        elastic_rec = ans.copy()
        start = perf_counter()
        budget(elastic_rec, score, sizes, ids, gold, cov, qw, bins)
        pack_ms = (perf_counter() - start) * 1000
    start = perf_counter()
    norm, valid = normalize(matrix)
    picks, weights = sampled_weights(valid, np.arange(matrix.shape[1]), 0, draws, "real", PROFILES)
    scores = sparse_scores(norm, picks, weights)
    ranks = ids[np.argsort(-scores[ids], axis=0, kind="stable")].T
    oracle_ms = (perf_counter() - start) * 1000
    hits = gold[ranks[:, :K]].any(axis=1)
    return ans, elastic_rec, hits.any(axis=0), int(hits.sum(axis=1).max()), (
        norm, valid, scores, ranks), rank_ms, oracle_ms, pack_ms, u


def mip_diagnostic(details, gold, ids):
    norm, valid, sampled, ranks = details
    pool = exact_coverage(gold, K)
    witness = prefix_witness(sampled, ranks, gold, eps=MARGIN + 1e-8)
    start = perf_counter()
    mip = solve_coverage_mip(norm[:, valid], gold, K, -1, MIP_LIMIT, MARGIN)
    elapsed = (perf_counter() - start) * 1000
    weight = mip.pop("w_active")
    replay = 0
    if weight is not None:
        score = norm[:, valid] @ np.clip(weight, -1, 1)
        order = rank_descending(score, np.argsort(ids))
        replay = prefix_witness(score[:, None], order[None], gold, eps=MARGIN - 1e-8)
    lower = max(witness, replay)
    upper = min(pool, mip["upper_bound_int"])
    assert lower <= upper, (lower, upper, mip)
    s = np.linalg.svd(norm, compute_uv=False)
    return {"lower": lower, "upper": upper, "solver": mip, "sampleWitness": witness,
            "pool": pool, "gold": gold.shape[1], "ms": elapsed,
            "localRank": int((s > s[0] * 1e-10).sum())}


def transfer_mip_intervals(rows):
    """Every realized adaptive column also occurs in the eager dictionary."""
    nested = ("fixed67", "joint/phased", "full")
    queries = defaultdict(dict)
    for row in rows:
        queries[row["index"]][row["arm"]] = row
    for group in queries.values():
        for i, arm in enumerate(nested):
            lower = max(group[k]["lower"] for k in nested[:i + 1])
            upper = min(group[k]["upper"] for k in nested[i:])
            assert lower <= upper
            group[arm]["nestedLower"], group[arm]["nestedUpper"] = lower, upper


def qkv_context(store, item, content, props):
    row, ids, inv = item["row"], item["ids"], item["inv"]
    m, q, mask = properties(row, content, inv, props)
    rels_store = content.relations
    rels = {k: rels_store[k][inv][:, inv] for k in ("turn", "time", "session")}
    match = store["match"] if store["content"] is not None else item["match"]
    program = catalogue(int(match.offsets[-1]))
    executor = Executor(match, ids, rels_store,
                        lambda: compute_relation_and_interactions(row, content, inv, props))
    return program, executor, lambda x: observe(x, rels, m, q, mask, ids)


def summarize_observations(rows):
    fields = ("generated", "retained", "roots", "operations", "timedOperations", "timedRoots", "expansionMs",
              "observeAgainMs", "residual", "stableRank", "rankMs", "oracleMs", "matrixBytes", "elasticMs",
              "readyToRankMs", "generationMs")
    out = {}
    for f in fields:
        values = [r[f] for r in rows if r.get(f) is not None]
        if values:
            out[f] = np.percentile(values, [50, 95]).tolist()
    ranks = [r["rank"] for r in rows if r.get("rank") is not None]
    if ranks:
        out["estimatedLocalRank"] = np.percentile(ranks, [50, 95]).tolist()
    tally = Counter(k for r in rows for k in r.get("rootsKinds", ()))
    out["branchKinds"] = dict(tally)
    return out


def summarize_oracle(rows):
    corpus = defaultdict(lambda: [0, 0])
    for c, g, hits, *_ in rows:
        corpus[c][0] += hits
        corpus[c][1] += g
    return {"oracleR20": float(np.mean([h / t for h, t in corpus.values()])),
            "reachable": sum(r[3] for r in rows), "newVs67": sum(r[4] for r in rows),
            "lostVs67": sum(r[5] for r in rows)}


def make_arms(base, rules, executor, reobserve, index):
    start = perf_counter()
    directions = reobserve(base)
    observer_ms = (perf_counter() - start) * 1000
    rng = np.random.default_rng(67 + index)
    order = rng.permutation(len(rules.branches))[:ROOTS]
    n = Novelty(base)
    zero = {"generated": 0, "retained": 0, "roots": 0, "operations": 0, "timedOperations": 0, "timedRoots": 0,
            "expansionMs": 0., "generationMs": 0., "observeAgainMs": 0., "residual": 0., "rank": n.initial_rank}
    arms = {"fixed67": (base, base, zero)}
    for mode in np.roll(MODES, index % len(MODES)):
        for schedule in ("once", "phased"):
            arms[f"{mode}/{schedule}"] = expand(base, rules, executor, directions, reobserve, mode, schedule, order,
                                                 0. if mode == "random" else observer_ms)
    start = perf_counter()
    bulk, ops = executor.execute(rules.branches, base)
    full = np.column_stack((base, bulk))
    runtime = (perf_counter() - start) * 1000
    novelty = dense_novelty(n, bulk)
    arms["full"] = (full, full if runtime <= CAP_MS else base,
                    {"generated": bulk.shape[1], "retained": bulk.shape[1], "roots": len(rules.branches),
                     "operations": ops, "timedOperations": ops if runtime <= CAP_MS else 0,
                     "timedRoots": len(rules.branches) if runtime <= CAP_MS else 0,
                     "expansionMs": runtime, "generationMs": runtime, "observeAgainMs": 0.,
                     "residual": float(novelty.mean())})
    return arms, observer_ms


def run(stores, mip_sample, limit):
    acc, telemetry, oracles = defaultdict(MetricAccumulator), defaultdict(list), defaultdict(list)
    mip, observe_ms = [], []
    i = 0
    for store in stores:
        common = store["content"]
        if common is not None:
            shared_parts = store_parts(store["snapshot"], common, store["items"][0]["row"])
        for item in store["items"]:
            row, ids, inv, gold, sizes, base = (item[k] for k in ("row", "ids", "inv", "gold", "sizes_row", "values"))
            content = common if common is not None else item["content"]
            props, terms, idf = shared_parts if common is not None else store_parts(item["snapshot"], content, row)
            bins = terms[inv]
            cov, qw = build_query_coverage(bins, row["id"], content, idf)
            corpus = store["corpus"]
            program, executor, reobserve = qkv_context(store, item, content, props)
            arms, ms = make_arms(base, Rules(program), executor, reobserve, i)
            observe_ms.append(ms)
            draws = get_state(67 + i, PROFILES, arms["full"][0].shape[1])
            first_union = None
            fixed_eval = None
            selected = (corpus, row["userId"], row["id"]) in mip_sample
            for name, (matrix, within, stats) in arms.items():
                rec, elastic, union, oracle, detail, rank_ms, oracle_ms, pack_ms, u = evaluate(
                    matrix, ids, gold, sizes, draws, cov, qw, bins, name in ("fixed67", "joint/phased", "full"))
                if first_union is None:
                    first_union = union
                    fixed_eval = rec, None, union, oracle
                acc[name].add(corpus, rec)
                oracles[name].append((corpus, gold.shape[1], oracle, int(union.sum()), int((union & ~first_union).sum()),
                                      int((first_union & ~union).sum())))
                if within is matrix:
                    timed = rec, None, union, oracle
                elif within is base:
                    timed = fixed_eval
                else:
                    timed = evaluate(within, ids, gold, sizes, draws, cov, qw, bins, False)
                acc[name + "/20ms"].add(corpus, timed[0])
                timed_union = timed[2]
                oracles[name + "/20ms"].append((corpus, gold.shape[1], timed[3], int(timed_union.sum()),
                    int((timed_union & ~first_union).sum()), int((first_union & ~timed_union).sum())))
                if elastic is not None:
                    acc[name + "/elastic"].add(corpus, elastic)
                telemetry[name].append({**stats, "rankMs": rank_ms, "oracleMs": oracle_ms, "elasticMs": pack_ms,
                                        "stableRank": stable_rank(u), "matrixBytes": matrix.nbytes,
                                        "readyToRankMs": stats["expansionMs"] + rank_ms
                                        + (ms if name.split("/")[0] in MODES[1:] else 0)})
                if selected and name in ("fixed67", "joint/phased", "full"):
                    mip.append({"index": i, "corpus": corpus, "arm": name, "sampleBest": oracle,
                                **mip_diagnostic(detail, gold, ids)})
            acc["production"].add(corpus, evaluate_order(np.asarray(row["order"]), gold, sizes, bins))
            i += 1
            if i % 200 == 0:
                print(i, flush=True)
            if i == limit:
                break
        if i == limit:
            break
    assert i and (limit is not None or len(mip) == 3 * len(mip_sample))
    transfer_mip_intervals(mip)
    return {"queries": i, "metrics": {k: v.summarize() for k, v in acc.items()},
            "oracle": {k: summarize_oracle(v) for k, v in oracles.items()},
            "telemetryP50P95": {k: summarize_observations(v) for k, v in telemetry.items()},
            "sharedObserverMsP50P95": np.percentile(observe_ms, [50, 95]).tolist(), "mip": mip}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    for k, value in (("en-trace", EN_TRACE), ("en-frozen", EN_FROZEN), ("en-content", EN_CONTENT), ("zh-trace", ZH_TRACE)):
        ap.add_argument("--" + k, default=value, type=Path)
    ap.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--out", required=True, type=Path)
    args = ap.parse_args()
    out = {"runAt": datetime.now(timezone.utc).isoformat(), "rootBudget": ROOTS,
           "expansionCapMs": CAP_MS, "oracleProfiles": PROFILES, "mipMargin": MARGIN, "mipTimeLimitSeconds": MIP_LIMIT}
    if args.cohort in ("en", "both"):
        sample = stratified_sample_ids(args.en_trace, args.en_frozen, per_corpus=2)
        out["english"] = run(iter_english_stores(args.en_trace, args.en_frozen, args.en_content), sample, args.limit)
        out["englishHashes"] = {k: digest(getattr(args, k)) for k in ("en_trace", "en_frozen", "en_content")}
    if args.cohort in ("zh", "both"):
        out["chineseRepeated"] = run(iter_zh_stores(args.zh_trace), set(), args.limit)
        out["chineseHash"] = digest(args.zh_trace)
    args.out.write_text(json.dumps(out, indent=2, allow_nan=False) + "\n", encoding="utf-8")
