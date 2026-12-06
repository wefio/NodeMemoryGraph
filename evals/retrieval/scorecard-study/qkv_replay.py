"""Full-corpus parity, span and finite-menu retrieval checks for QKV."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
from time import perf_counter

import numpy as np

from algebraic_basis import STATIC_CURVE_GROUP
from effective_rank import STATIC, DIRECTIONS as FINE
from full_corpus import candidate_orders, catalogues, score_arrays
from geometry import digest, read_json
from neighborhood import saturate
from qkv_kernels import KERNEL_NAMES, OffsetMatch, kernel_bank, relation_kernel, ring_bank
from scorecards import evidence_matrix
from tensor_operators import Content, diffuse, feedback, sparse_bytes
from unified_tensor import NAMES, content_capture, joint_profiles, matching_stores, response

NEW = (*KERNEL_NAMES, "relationCross")
REBUILT = ("neighbor.joint", "pairMean1", "termMax1", "pairMax1",
           "ring4", "ring8", "ring16", "ringBeyond16",
           "turnVector", "sessionVector", "nodeVector", "timeVector",
           "turnAfterTime", "timeAfterTurn", "neighbor.single", "neighbor.independent",
           "neighbor.residual", "neighbor.hop1", "neighbor.hop2", "neighbor.separateHop1",
           "neighbor.jointHop1", "turnResolvent", "timeResolvent", "lexicalFeedbackDelta")


def menus():
    old, _ = joint_profiles()
    anchor = old[[2, 2239, 100, 1500]]
    control = [row for row in old[np.unique(np.r_[0, 2, 2239, np.arange(0, len(old), 97)])]]
    extra = []
    for plan in anchor:
        for weight in (0.25, 1):
            for name in ("neighbor.joint", "neighbor.hop2", "pairMean1", "termMax1",
                         "pairMax1", "ring4", "ring8", "ring16", "ringBeyond16"):
                row = plan.copy()
                row[NAMES.index(name)] += weight
                control.append(row)
            for i in range(len(NEW)):
                row = np.r_[plan, np.zeros(len(NEW))]
                row[len(NAMES) + i] = weight
                extra.append(row)
    controls = np.pad(control, ((0, 0), (0, len(NEW))))
    return np.vstack((controls, extra)), len(controls)


def reconstruct(content, offsets, bank, ring, compiled, row):
    weights, order, inv = content.aligned_query(row)
    lexical = content.x @ weights
    v = np.asarray(row["coarse"])[order, 0]
    signals = np.column_stack((lexical, v))
    start = perf_counter()
    match = offsets.gather(signals)
    materialized = match.nbytes
    expanded = offsets.evaluate(match, bank, [True] * len(KERNEL_NAMES))
    cached_ms = (perf_counter() - start) * 1000
    start = perf_counter()
    separate = [offsets.evaluate(offsets.gather(signals), k[None], [True])[:, 0] for k in bank]
    repeated_ms = (perf_counter() - start) * 1000
    assert np.allclose(expanded, np.column_stack(separate), rtol=0, atol=1e-12)
    start = perf_counter()
    fused = (compiled @ signals.ravel()).reshape(len(signals), len(bank))
    sparse_ms = (perf_counter() - start) * 1000
    assert np.allclose(expanded, fused, rtol=0, atol=1e-12)
    rings = offsets.evaluate(match[:, :, :1], ring, [True] * len(ring))
    paired = content.neighbors.project(weights, lexical)
    ops = content.relations
    relation_cross = relation_kernel((ops["turn"], ops["time"], ops["node"]), signals,
                                     np.array([[[0, 0.125], [0.5, 0], [0.5, 0]]]))
    vector = np.column_stack([ops[name] @ v for name in ops])
    compositions = np.column_stack((ops["turn"] @ vector[:, 3], ops["time"] @ vector[:, 0]))
    p = ops["turn"]
    # Isolates self-loop for a walk, but supply no neighbor bag.
    bag = (p @ content.tf) - content.tf.multiply((p.diagonal() != 0)[:, None])
    bag.data = saturate(bag.data)
    independent = lexical + bag @ weights
    hop = p @ lexical
    legacy = (lexical, independent, paired[:, 0] - independent, hop, p @ hop,
              lexical + np.where(p.diagonal() == 0, hop, 0), (paired[:, 0] + hop) / 2)
    composed = (diffuse(p, signals)[0][:, 1], diffuse(ops["time"], signals)[0][:, 1],
                feedback(content, weights, lexical) - lexical)
    return (np.column_stack((paired, rings, vector, compositions, *legacy, *composed))[inv],
            np.column_stack((expanded, relation_cross))[inv],
            (cached_ms, repeated_ms, materialized, sparse_ms))


def factor(values, curves):
    group = np.r_[STATIC_CURVE_GROUP, np.zeros(values.shape[1] - 58, dtype=int)]
    a = np.linalg.qr(values - values.mean(axis=0), mode="r")
    b = np.linalg.qr(curves, mode="r")
    return np.einsum("ij,kj->ikj", a, b[:, group]).reshape(-1, values.shape[1])


def gram_update(prior, block):
    return np.linalg.qr(np.vstack((prior, block)), mode="r")


def rank_info(a):
    s = np.linalg.svd(a, compute_uv=False)
    return int((s > s[0] * 1e-10).sum()), s


def evaluate(args):
    cats = catalogues(args.trace)
    profiles, controls = menus()
    stores = content_capture(args.content)
    folds = {(r["dataset"], r["userId"], r["id"]): r["fold"] for r in read_json(args.folds)["rows"]}
    global_r = np.empty((0, 58 + len(NEW)))
    rebuild_r = np.empty((0, 58))
    metrics = defaultdict(lambda: np.zeros(6, dtype=int))
    perf, local, delta, compilation = [], [], np.zeros(2), []
    changed_prefix = changed_set = 0
    position = [i if i < STATIC else i - 2 for i in map(NAMES.index, REBUILT)]
    n = 0
    for store, (name, snapshot, queries) in enumerate(matching_stores(args, stores, folds), 1):
        content = Content(snapshot)
        offsets = OffsetMatch(content.relations["turn"], snapshot["ordinal"])
        bank, ring = kernel_bank(offsets.offsets), ring_bank(offsets.offsets)
        start = perf_counter()
        compiled = offsets.compile(bank, [True] * len(bank))
        compilation.append(((perf_counter() - start) * 1000, sparse_bytes(compiled)))
        for row, _ in queries:
            n += 1
            matrix, coarse, link, overlap = score_arrays(row, cats[name])
            extras, _, _ = response(content, row, verify=False)
            original = np.column_stack((matrix, coarse, extras))
            actual, new, times = reconstruct(content, offsets, bank, ring, compiled, row)
            rebuilt = original.copy()
            rebuilt[:, position] = actual
            diff = rebuilt - original
            delta = np.maximum(delta, (abs(diff).max(), abs(diff - diff.mean(axis=0)).max()))
            perf.append(times)
            assert delta[:2].max() < 1e-12
            curves = np.asarray(row["curves"])[:20]
            companion = factor(np.column_stack((original, new)), curves)
            ref_rank, _ = rank_info(companion[:, :58])
            new_rank, _ = rank_info(companion)
            local.append((ref_rank, new_rank))
            global_r = gram_update(global_r, companion)
            rebuild_r = gram_update(rebuild_r, factor(rebuilt, curves))
            ids = np.asarray(row["idOrder"])
            _, base = next(candidate_orders(matrix, original[:, STATIC:], link, overlap,
                                            ids, curves, profiles[:controls, :len(NAMES)]))
            _, augmented = next(candidate_orders(rebuilt[:, :STATIC], np.column_stack((rebuilt[:, STATIC:], new)),
                                                 link, overlap, ids, curves, profiles))
            changed_prefix += int(np.any(base != augmented[:controls], axis=1).sum())
            changed_set += int(np.any(np.sort(base) != np.sort(augmented[:controls], axis=1), axis=1).sum())
            gold = evidence_matrix(row)
            before, after = gold[base].any(axis=1), gold[augmented].any(axis=1)
            metrics[name] += [gold.shape[1], before.sum(axis=1).max(), after.sum(axis=1).max(),
                              before.any(axis=0).sum(), after.any(axis=0).sum(),
                              (after.any(axis=0) & ~before.any(axis=0)).sum()]
        if store % 30 == 0:
            print(store, n, flush=True)
    old_rank, old_s = rank_info(global_r[:, :58])
    extended_rank, ext_s = rank_info(global_r)
    re_rank, re_s = rank_info(rebuild_r)
    u, s, _ = np.linalg.svd(global_r[:, :58], full_matrices=False)
    u = u[:, :old_rank]
    new = global_r[:, 58:]
    residuals = np.linalg.norm(new - u @ (u.T @ new), axis=0) / np.maximum(1e-15, np.linalg.norm(new, axis=0))
    data = np.asarray(list(metrics.values()))
    return {
        "queries": n, "gold": int(data[:, 0].sum()), "rebuiltDirections": REBUILT,
        "capturedOrLegacyDirections": [name for name in NAMES if name not in REBUILT],
        "newDirections": NEW, "controls": controls, "expandedProfiles": len(profiles),
        "maxAbsoluteError": delta[0], "maxCenteredError": delta[1],
        "changedGreedyPrefixes": changed_prefix, "changedTop20Sets": changed_set,
        "checkedProfileQueries": controls * n,
        "rankS20": {"original": old_rank, "reconstructed": re_rank, "extended": extended_rank},
        "singularValues": {"original": old_s.tolist(), "reconstructed": re_s.tolist(), "extended": ext_s.tolist()},
        "globalRelativeOrthogonalResidual": dict(zip(NEW, residuals.tolist())),
        "localRankMedian": np.median(local, axis=0).tolist(),
        "localRankIncreaseHistogram": dict(zip(*[v.tolist() for v in np.unique(np.diff(local, axis=1), return_counts=True)])),
        "controlOracleR20": float(np.mean(data[:, 1] / data[:, 0])),
        "jointOracleR20": float(np.mean(data[:, 2] / data[:, 0])),
        "controlReachable": int(data[:, 3].sum()), "jointReachable": int(data[:, 4].sum()),
        "additionalReachable": int(data[:, 5].sum()),
        "batchMsP50P95": np.percentile(np.asarray(perf)[:, 0], [50, 95]).tolist(),
        "repeatedMatchMsP50P95": np.percentile(np.asarray(perf)[:, 1], [50, 95]).tolist(),
        "maxMaterializedMatchBytes": int(np.asarray(perf)[:, 2].max()),
        "sparseBatchMsP50P95": np.percentile(np.asarray(perf)[:, 3], [50, 95]).tolist(),
        "sparseCompileMsP50P95": np.percentile(np.asarray(compilation)[:, 0], [50, 95]).tolist(),
        "maxSparsePlanBytes": int(np.asarray(compilation)[:, 1].max()),
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for flag in ("--content", "--trace", "--frozen", "--folds", "--out"):
        p.add_argument(flag, required=True, type=Path)
    args = p.parse_args()
    out = {"inputSha256": {key: digest(getattr(args, key)) for key in ("content", "trace", "frozen", "folds")},
           **evaluate(args)}
    args.out.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
