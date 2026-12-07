"""Replay query-space backprojection, nonlinear overlap, and joint coverage for #222."""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
from itertools import combinations, islice
import json
from pathlib import Path
from time import perf_counter

import numpy as np
from scipy.stats import rankdata

from adaptive_qkv import scale_columns
from brightness_graph_replay import store_parts
from common import (CHAR_BUDGETS, EN_CONTENT, EN_FROZEN, EN_TRACE, ZH_TRACE, MetricAccumulator,
                    character_selection, evaluate_order, iter_english_stores, iter_zh_stores, rank_descending)
from geometry import digest
from inherited_qkv import projected_correction
from local_qkv_readout import choose_bundle
from local_qkv_readout_replay import budget_scores, paired_expansion, percentile_table
from query_innovation import evidence_turnover
from query_innovation_replay import turnover_summary
from query_region import (Region, centered_target, interval_cover, interval_region, local_bases,
                          orthogonal_basis, overlap, project)
from residual_budget_selection import build_query_coverage


K = 20
GROUPS = ("terms", "time", "stats")
MENUS = [frozenset(group) for n in range(1, len(GROUPS) + 1) for group in combinations(GROUPS, n)]
PRIMARY = "expanded/coverage"


def inputs(item, content, parts, executor):
    props, terms, idf = parts
    row, inv = item["row"], item["inv"]
    cov, qw = build_query_coverage(terms[inv], row["id"], content, idf)
    if len(qw):
        tokens = np.asarray(content.queries[row["id"]], dtype=int)
        total = idf[np.unique(tokens[tokens >= 0])].sum()
        excess = np.maximum(0., props.m_idf_mass[inv] / total - cov @ qw)
        v = np.column_stack((cov, excess))
        term = Region(v, np.ones(v.shape, dtype=bool), np.r_[np.ones(len(qw)), 0.], np.r_[qw, 1.])
    else:
        term = Region(cov, np.ones(cov.shape, dtype=bool), qw, qw)
    rel = executor.shared()
    q_ok = rel["q_mask"].ravel()[:12].astype(bool)
    q = rel["q_std_4x4"].ravel()[:12][q_ok]
    m = rel["m_std_4x4"].reshape(len(inv), 16)[:, :12][:, q_ok]
    observed = rel["m_mask"].reshape(len(inv), 16)[:, :12][:, q_ok].astype(bool)
    shared = Region(m, observed, q, np.full(len(q), 1. / max(1, len(q))), location=True)
    temporal, intervals, query = interval_region(row, props, inv)
    return {"terms": term, "time": temporal, "stats": shared}, cov @ qw, intervals, query


def projections(item, store, c, p, verify, *, extra_regions=None):
    geometry = {}
    fixed, pool, state, _, _, _, matrix, e, executor, work = paired_expansion(
        item, store, c, p[0], projection=geometry)
    inherited = state.scores[:, state.selected]
    scores = {"production": None, "simplePool": pool, "fixed67IDF": fixed, "inherit": inherited}
    start = perf_counter()
    regions, term_score, intervals, query = inputs(item, c, p, executor)
    if extra_regions is not None:
        regions.update(extra_regions(item, c))
    values = np.column_stack([reg.values for reg in regions.values()])
    masks = np.column_stack([reg.observed for reg in regions.values()])
    mean, centered = centered_target(values, masks)
    work["queryRegionMs"] = (perf_counter() - start) * 1000
    start = perf_counter()
    old = project(geometry["oldBasis"], centered)
    work["oldProjectionMs"] = (perf_counter() - start) * 1000
    start = perf_counter()
    expanded = old + project(e, centered)
    work["incrementMs"] = (perf_counter() - start) * 1000
    start = perf_counter()
    b, e_local = local_bases(item["values"], geometry)
    local_old = project(b, centered)
    local = local_old + project(e_local, centered)
    work["localProjectionMs"] = (perf_counter() - start) * 1000
    start = perf_counter()
    scores["oldCoverageCorrection"] = inherited + projected_correction(inherited[:, None], term_score[:, None], e)[:, 0]
    work["oldCoverageCorrectionMs"] = (perf_counter() - start) * 1000
    work.update(oldRank=geometry["oldBasis"].shape[1], expandedRank=geometry["oldBasis"].shape[1] + e.shape[1],
                localProjectedRank=b.shape[1] + e_local.shape[1], queryColumns=values.shape[1],
                projectionBankBytes=sum(x.nbytes for x in (geometry["oldBasis"], masks, centered,
                                                           old, expanded, local, local_old)))
    check = None
    if verify:
        retained = np.column_stack((geometry["oldBasis"], e))
        norm = max(1e-12, np.linalg.norm(centered))
        rebuilt = project(orthogonal_basis(retained), centered)
        error = np.linalg.norm(rebuilt - expanded) / norm
        assert error < 1e-8, error
        assert np.linalg.norm(centered - expanded) <= np.linalg.norm(centered - old) + norm * 1e-8
        u, _ = scale_columns(matrix)
        joint = orthogonal_basis(u - u.mean(axis=0))
        check = (float(error), float(np.linalg.norm(project(joint, centered) - expanded) / norm),
                 joint.shape[1] != work["expandedRank"])
    views = {"raw": values, "old": old + mean, "expanded": expanded + mean,
             "localOld": local_old + mean, "local": local + mean}
    return regions, views, scores, work, intervals, query, check


def read_region(regions, matrix):
    measurements, attained, checks = {}, {}, {}
    offset = 0
    for name, region in regions.items():
        width = len(region.query)
        x = matrix[:, offset:offset + width]
        offset += width
        if not width:
            continue
        measures, hit = overlap(region, x)
        observed = region.observed
        _, centered = centered_target(region.values, observed)
        scale = max(1e-12, np.linalg.norm(centered))
        checks[name + "Residual"] = float(np.linalg.norm((x - region.values)[observed]) / scale)
        if not region.location:
            checks[name + "NegativeFraction"] = float((x[observed] < -1e-10).sum() / max(1, observed.sum()))
            checks[name + "ExcessMean"] = float(measures["excess"].mean())
            checks[name + "MissedMean"] = float(measures["missed"].mean())
            measures["linear"] = np.where(observed, x, 0.) @ (region.query * region.weights)
        measurements[name] = measures
        attained[name] = (hit, region.weights / max(1e-12, region.query @ region.weights)) if not region.location else None
    return measurements, attained, checks


def combine_groups(measures, metric, groups, n):
    cols = [v[metric] for k, v in measures.items() if k in groups]
    return np.mean(cols, axis=0) if cols else np.zeros(n)


def readouts(regions, views, scores, work):
    n = len(scores["inherit"])
    results, diagnostics = {}, {}
    demands = ("terms", "time")
    for name, matrix in views.items():
        start = perf_counter()
        measures, attained, checks = read_region(regions, matrix)
        results[name] = (measures, attained)
        diagnostics.update({f"{name}/{k}": v for k, v in checks.items()})
        for metric in ("coverage", "iou", "dice", "axisIoU", "axisDice", "linear"):
            scores[f"{name}/{metric}"] = combine_groups(measures, metric, demands, n)
        for group in demands:
            scores[f"{name}/{group}Coverage"] = combine_groups(measures, "coverage", (group,), n)
        scores[f"{name}/sharedOverlap"] = combine_groups(measures, "coverage", ("stats",), n)
        work[f"overlapMs/{name}"] = (perf_counter() - start) * 1000
    start = perf_counter()
    old, new = scores["old/coverage"], scores[PRIMARY]
    scores["overlapDelta"] = new - old
    scores["multiOverlap"] = -np.log(rankdata(-np.column_stack((old, new, new - old)), axis=0)).mean(axis=1)
    scores["inherit+overlap"] = -np.log(rankdata(-np.column_stack((scores["inherit"], new)), axis=0)).mean(axis=1)
    work["rankFusionMs"] = (perf_counter() - start) * 1000
    return results, diagnostics


def label_diagnostics(scores, ranks, gold):
    evidence = gold.any(axis=1)
    positives = int(evidence.sum())
    auc = {}
    if 0 < positives < len(evidence):
        for name, s in scores.items():
            if s is not None:
                numerator = rankdata(s)[evidence].sum() - positives * (positives + 1) / 2
                auc[name] = float(numerator / (positives * (len(evidence) - positives)))
    delta = scores["overlapDelta"]
    prior, current = ranks["old/coverage"][:K], ranks[PRIMARY][:K]
    arrivals = np.setdiff1d(current, prior, assume_unique=True)
    exits = np.setdiff1d(prior, current, assume_unique=True)
    moved = {name: (int(len(rows)), float(delta[rows].sum())) for name, rows in
             (("arriveGold", arrivals[evidence[arrivals]]), ("arriveOther", arrivals[~evidence[arrivals]]),
              ("exitGold", exits[evidence[exits]]), ("exitOther", exits[~evidence[exits]]))}
    return auc, moved


def joint_choices(item, measures, fallback, work):
    start = perf_counter()
    parts = [v for v in measures.values() if v is not None]
    response = np.column_stack([p[0] for p in parts]) if parts else np.empty((len(fallback), 0))
    weight = np.concatenate([p[1] for p in parts]) / len(parts) if parts else np.empty(0)
    sizes = item["sizes_row"]
    order = choose_bundle(response, fallback, sizes, limit=len(fallback), weights=weight)
    work["jointOrderMs"] = (perf_counter() - start) * 1000
    sets = {"jointCoverage": {}, "jointElastic": {}, "static": {}}
    for cap in CHAR_BUDGETS:
        start = perf_counter()
        sets["static"][cap] = character_selection(fallback, sizes, cap)
        work[f"staticSelectionMs/{cap}"] = (perf_counter() - start) * 1000
        for k in ("jointCoverage", "jointElastic"):
            start = perf_counter()
            sets[k][cap] = choose_bundle(response, fallback, sizes, limit=len(fallback), budget=cap,
                                         weights=weight, elastic=k == "jointElastic")
            work[f"{k}Ms/{cap}"] = (perf_counter() - start) * 1000
    return order, sets


def grade(item, terms, scores, results, work, intervals, query):
    gold, ids, sizes = (item[k] for k in ("gold", "ids", "sizes_row"))
    tie = np.argsort(ids)
    start = perf_counter()
    ranks = {name: rank_descending(s, tie) for name, s in scores.items() if s is not None}
    work["sortAllScoreArmsMs"] = (perf_counter() - start) * 1000
    ranks["production"] = np.asarray(item["row"]["order"])
    order, sets = joint_choices(item, results["expanded"][1], ranks[PRIMARY], work)
    ranks.update(jointCoverage=order, jointElastic=order)
    grades = {k: evaluate_order(v, gold, sizes, terms) for k, v in ranks.items()}
    exact = {}
    for name, caps in sets.items():
        for cap, chosen in caps.items():
            if name != "static":
                budget_scores(grades[name], chosen, gold, sizes, terms, cap)
            if intervals is not None:
                exact[f"{name}/{cap}"] = interval_cover((seg for i in chosen for seg in intervals[i]), query)
                hit, w = results["raw"][1]["time"]
                exact[f"grid/{name}/{cap}"] = float(hit[chosen].max(axis=0, initial=0.) @ w)
    auc, moves = label_diagnostics(scores, ranks, gold)
    changes = {k: evidence_turnover(ranks["inherit"], v, gold, K) for k, v in ranks.items()}
    changes["expandedVsOldOverlap"] = evidence_turnover(ranks["old/coverage"], ranks[PRIMARY], gold, K)
    return grades, changes, auc, moves, exact


def menu_witnesses(measures, ids, gold):
    tie = np.argsort(ids)
    return {group: gold[rank_descending(combine_groups(measures, "coverage", group, len(ids)), tie)[:K]].any(axis=0)
            for group in MENUS if group.intersection(measures)}


def summarize_menu(rows):
    result = []
    for group in MENUS:
        totals = defaultdict(lambda: [0, 0])
        union = 0
        for corpus, n, labels in rows:
            admissible = [v for k, v in labels.items() if k <= group]
            totals[corpus][0] += max((int(v.sum()) for v in admissible), default=0)
            totals[corpus][1] += n
            if admissible:
                union += int(np.logical_or.reduce(admissible).sum())
        result.append({"groups": sorted(group), "unionLabels": union,
                       "perQueryBestR20": float(np.mean([h / n for h, n in totals.values()]))})
    best = result[-1]["perQueryBestR20"]
    return {"menus": result, "zeroLossTaskRank": min(len(x["groups"]) for x in result if x["perQueryBestR20"] >= best - 1e-12)}


def _record_query_grades(corpus, query, grades, turnover, auc, moved, temporal, acc, timed_arms, changes, aucs, exact, moves):
    for k, rec in grades.items():
        acc[k].add(corpus, rec)
        if query is not None:
            timed_arms[k].add(corpus, rec)
    for k, rec in turnover.items():
        changes[k].append(rec)
    for k, v in auc.items():
        aucs[k].append(v)
    for k, v in temporal.items():
        exact[k].append(v)
    for k, (count, total) in moved.items():
        moves[k][0] += count
        moves[k][1] += total


def _summarize_collection(timings, menu, menu_only, verified, acc, timed_arms, changes, aucs, moves, exact, diags, pool_total):
    assert timings
    finite = {k: summarize_menu(v) for k, v in menu.items()}
    if menu_only:
        return {"queries": len(timings), "finiteMenu": finite}
    assert verified
    return {"queries": len(timings), "arms": {k: v.summarize() for k, v in acc.items()},
            "boundedTimeArms": {k: v.summarize() for k, v in timed_arms.items()},
            "turnover": {k: turnover_summary(v) for k, v in changes.items()},
            "scoreAUC": {k: {"mean": float(np.mean(v)), "queries": len(v)} for k, v in aucs.items()},
            "overlapChanges": {k: {"count": n, "meanDelta": total / n if n else None} for k, (n, total) in moves.items()},
            "exactTemporalCoverage": {k: {"mean": float(np.mean(v)), "queries": len(v)} for k, v in exact.items()},
            "projection": {k: {"p50p95": np.percentile(v, [50, 95]).tolist(), "queries": len(v)} for k, v in diags.items()},
            "projectionChecks": {"sampleCount": len(verified), "retainedMaxRelativeError": max(v[0] for v in verified),
                                 "rawRedeterminedP50P95": np.percentile([v[1] for v in verified], [50, 95]).tolist(),
                                 "rawRedeterminedMaxRelativeError": max(v[1] for v in verified),
                                 "rawRedeterminedRankMismatches": sum(v[2] for v in verified)},
            "finiteMenu": finite, "poolLabelCount": pool_total,
            "workP50P95": percentile_table(timings)}


def _replay_items(stores):
    for store in stores:
        content, corpus = store["content"], store["corpus"]
        parts = None if content is None else store_parts(store["snapshot"], content, store["items"][0]["row"])
        for item in store["items"]:
            c = content if parts is not None else item["content"]
            p = parts if parts is not None else store_parts(item["snapshot"], c, item["row"])
            yield store, corpus, item, c, p


def collect(stores, limit, menu_only=False):
    acc, changes, aucs, exact, menu = defaultdict(MetricAccumulator), defaultdict(list), defaultdict(list), defaultdict(list), defaultdict(list)
    timed_arms = defaultdict(MetricAccumulator)
    moves, diags, timings = defaultdict(lambda: [0, 0.]), defaultdict(list), []
    verified = []
    pool_total = 0
    items = islice(_replay_items(stores), limit if limit and limit > 0 else None)
    for store, corpus, item, c, p in items:
        regions, views, scores, work, intervals, query, check = projections(item, store, c, p, len(timings) % 50 == 0)
        gold, ids = item["gold"], item["ids"]
        if not menu_only:
            results, diagnostics = readouts(regions, views, scores, work)
        for k in ("old", "expanded"):
            measures = read_region(regions, views[k])[0] if menu_only else results[k][0]
            menu[k].append((corpus, gold.shape[1], menu_witnesses(measures, ids, gold)))
        timings.append(work)
        if len(timings) % 300 == 0:
            print(len(timings), flush=True)
        if menu_only:
            continue
        for key, value in diagnostics.items():
            diags[key].append(value)
        if check is not None:
            verified.append(check)
        grades, turnover, auc, moved, temporal = grade(item, p[1][item["inv"]], scores, results, work, intervals, query)
        _record_query_grades(corpus, query, grades, turnover, auc, moved, temporal,
                             acc, timed_arms, changes, aucs, exact, moves)
        pool_total += int(gold.any(axis=0).sum())
    return _summarize_collection(timings, menu, menu_only, verified, acc, timed_arms,
                                 changes, aucs, moves, exact, diags, pool_total)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for k, p in (("en-trace", EN_TRACE), ("en-frozen", EN_FROZEN), ("en-content", EN_CONTENT), ("zh-trace", ZH_TRACE)):
        cli.add_argument("--" + k, type=Path, default=p)
    cli.add_argument("--limit", type=int)
    cli.add_argument("--cohort", choices=("en", "zh", "both"), default="both")
    cli.add_argument("--out", type=Path, required=True)
    cli.add_argument("--menu-only", action="store_true", help="rerun the finite family witnesses without grading the other arms")
    args = cli.parse_args()
    if args.limit is not None and args.limit <= 0:
        cli.error("--limit must be positive")
    output = {"runAt": datetime.now(timezone.utc).isoformat(), "limit": args.limit, "inputs": {}}
    start = perf_counter()
    for mode, keys, loader in (("en", ("en_trace", "en_frozen", "en_content"), iter_english_stores),
                               ("zh", ("zh_trace",), iter_zh_stores)):
        if args.cohort in (mode, "both"):
            files = [getattr(args, k) for k in keys]
            output["inputs"][mode] = [{"path": str(p), "sha256": digest(p)} for p in files]
            output[mode] = collect(loader(*files), args.limit, args.menu_only)
    output["elapsedSeconds"] = perf_counter() - start
    args.out.write_text(json.dumps(output, indent=2, allow_nan=False, sort_keys=True) + "\n", encoding="utf-8")
