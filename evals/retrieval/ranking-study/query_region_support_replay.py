"""Add comparable scalar semantic and graph-address regions to the frozen readout."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
from time import perf_counter

import numpy as np
from scipy.stats import rankdata

from brightness_graph_replay import store_parts
from common import (EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator, evaluate_order,
                    iter_english_stores, iter_zh_stores, rank_descending)
from geometry import digest
from local_qkv_readout_replay import percentile_table
from query_innovation import evidence_turnover
from query_innovation_replay import turnover_summary
from query_region import Region
from query_region_replay import K, combine_groups, projections, read_region


DEMANDS = ("terms", "time")
ARMS = {"original": DEMANDS, "semantic": ("semantic",), "structure": ("structure",),
        "plusSemantic": (*DEMANDS, "semantic"), "plusStructure": (*DEMANDS, "structure"),
        "plusBoth": (*DEMANDS, "semantic", "structure")}


def anchor_bands(vector):
    """Use all addresses. Exact ties share both support and band."""
    if np.ptp(vector) == 0.:
        return np.zeros(len(vector)), np.zeros((len(vector), 4))
    percentile = (rankdata(vector) - .5) / len(vector)
    band = (4 * percentile).astype(int)
    return percentile, np.eye(4)[band] * percentile[:, None] / percentile.sum()


def structural_region(content, bands, inv):
    """Measure query-anchor mass reachable by each candidate without self-edges."""
    masses = bands.sum(axis=0)
    blocks, observed = [], []
    for name in ("turn", "session", "time"):
        adjacency = content.relations[name].copy()
        adjacency.setdiag(0)
        adjacency.eliminate_zeros()
        adjacency.data.fill(1.)
        blocks.append((adjacency @ bands)[inv])
        observed.append(np.broadcast_to((np.diff(adjacency.indptr)[inv] > 0)[:, None], blocks[-1].shape))
    return Region(np.column_stack(blocks), np.column_stack(observed), np.tile(masses, len(blocks)),
                  np.full(len(masses) * len(blocks), 1. / len(blocks)))


def support_regions(item, content):
    # `ids` maps from memory-ID order to frozen row indices. Graph axes are in ID order.
    ids, inv = item["ids"], item["inv"]
    vector = np.asarray(item["row"]["coarse"], dtype=float)[ids, 0]
    s, bands = anchor_bands(vector)
    if not bands.any():
        return {}
    semantic = Region(s[inv, None], np.ones((len(s), 1), dtype=bool), np.ones(1), np.ones(1))
    graph = structural_region(content, bands, inv)
    return {"semantic": semantic, "structure": graph}


def evaluate_item(item, store, c, p, verify):
    regions, views, scores, work, _, _, check = projections(item, store, c, p, verify, extra_regions=support_regions)
    start = perf_counter()
    inherited = scores["inherit"]
    for name in ("raw", "old", "expanded"):
        measures, _, _ = read_region(regions, views[name])
        for arm, group in ARMS.items():
            scores[f"{name}/{arm}"] = combine_groups(measures, "coverage", group, len(inherited))
    work["readoutMs"] = (perf_counter() - start) * 1000
    proxy = scores["raw/semantic"]
    # The semantic proxy is the calibrated signal's ordering, not an independent model.
    if np.ptp(proxy):
        np.testing.assert_array_equal(rankdata(proxy), rankdata(np.asarray(item["row"]["coarse"])[:, 0]))
    gold, ids, sizes = (item[k] for k in ("gold", "ids", "sizes_row"))
    terms = p[1][item["inv"]]
    start = perf_counter()
    ranks = {k: rank_descending(v, np.argsort(ids)) for k, v in scores.items() if v is not None}
    work["sortAllMs"] = (perf_counter() - start) * 1000
    ranks["production"] = np.asarray(item["row"]["order"])
    records = {k: evaluate_order(v, gold, sizes, terms) for k, v in ranks.items()}
    changes = {k: evidence_turnover(ranks["inherit"], v, gold, K) for k, v in ranks.items()}
    for name in ("raw", "old", "expanded"):
        a, b = ranks[f"{name}/original"], ranks[f"{name}/plusBoth"]
        changes[name + "/addedFamilies"] = evidence_turnover(a, b, gold, K)
    return records, changes, work, check


def collect(stores, limit):
    records, moves, timings, checks = defaultdict(MetricAccumulator), defaultdict(list), [], []
    for store in stores:
        content, corpus = store["content"], store["corpus"]
        parts = None if content is None else store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item in store["items"]:
            c = content if parts is not None else item["content"]
            p = parts if parts is not None else store_parts(item["snapshot"], c, item["row"])
            row, change, work, check = evaluate_item(item, store, c, p, len(timings) % 50 == 0)
            timings.append(work)
            if check is not None:
                checks.append(check[0])
            for k, rec in row.items():
                records[k].add(corpus, rec)
            for k, rec in change.items():
                moves[k].append(rec)
            if len(timings) % 300 == 0:
                print(len(timings), flush=True)
            if len(timings) == limit:
                break
        if len(timings) == limit:
            break
    assert timings and checks
    return {"queries": len(timings), "arms": {k: v.summarize() for k, v in records.items()},
            "turnover": {k: turnover_summary(v) for k, v in moves.items()}, "workP50P95": percentile_table(timings),
            "projectionMaxRelativeError": max(checks)}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for k, p in (("en-trace", EN_TRACE), ("en-frozen", EN_FROZEN), ("en-content", EN_CONTENT), ("zh-trace", ZH_TRACE)):
        cli.add_argument("--" + k, type=Path, default=p)
    cli.add_argument("--limit", type=int)
    cli.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    cli.add_argument("--out", type=Path, required=True)
    args = cli.parse_args()
    if args.limit is not None and args.limit <= 0:
        cli.error("--limit must be positive")
    output = {"runAt": datetime.now(timezone.utc).isoformat(), "limit": args.limit, "inputs": {}}
    started = perf_counter()
    for mode, keys, loader in (("en", ("en_trace", "en_frozen", "en_content"), iter_english_stores),
                               ("zh", ("zh_trace",), iter_zh_stores)):
        if args.cohort in (mode, "both"):
            files = [getattr(args, k) for k in keys]
            output["inputs"][mode] = [{"path": str(p), "sha256": digest(p)} for p in files]
            output[mode] = collect(loader(*files), args.limit)
    output["elapsedSeconds"] = perf_counter() - started
    args.out.write_text(json.dumps(output, indent=2, allow_nan=False, sort_keys=True) + "\n", encoding="utf-8")
