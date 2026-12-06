"""Joint span of the complete signed unit-tap dictionary on frozen QKV channels."""
import argparse
from datetime import datetime, timezone
from itertools import groupby
import json
from pathlib import Path
from time import perf_counter

import numpy as np
from scipy.linalg import eigvalsh

from effective_rank import STATIC
from full_corpus import DIRECTIONS, matched_rows, static_score_arrays
from geometry import digest
from qkv_factor import CHANNELS
from qkv_kernels import OffsetMatch
from tensor_operators import Content
from unified_tensor import content_capture


TOLERANCES = (1e-5, 1e-6, 1e-7)
RADII = (1, 4, 8, 16, 32, 64)
SOURCE_ORDER = (*DIRECTIONS[:STATIC], *DIRECTIONS[STATIC + 2:])


def tap_columns(match, sources):
    """Order coordinates by signed offset then channel, excluding identity offset."""
    candidates, channels = sources.shape
    live = match.offsets != 0
    return match.gather(sources)[:, live].reshape(candidates, int(live.sum()) * channels)


def scatter_gram(total, columns, indices):
    centered = columns - columns.mean(axis=0)
    total[np.ix_(indices, indices)] += centered.T @ centered


def measures(gram, cutoff=None):
    values = np.sqrt(np.maximum(0., eigvalsh(gram, check_finite=False)[::-1]))
    limit = values[0] if cutoff is None else cutoff
    return {"columns": len(values), "spectrum": values.tolist(),
            "rank": {f"{tol:.0e}": int((values > limit * tol).sum()) for tol in TOLERANCES}}


def collect(args):
    stores = content_capture(args.content)
    plans = {}
    for key, snapshot in stores.items():
        content = Content(snapshot)
        plans[key] = OffsetMatch(content.relations["turn"], snapshot["ordinal"])
    radius = max(int(plan.offsets[-1]) for plan in plans.values())
    if not radius:
        raise ValueError("No nonzero signed offsets")
    offsets = np.r_[np.arange(-radius, 0), np.arange(1, radius + 1)]
    width = len(CHANNELS)
    global_offsets = np.repeat(offsets, width)
    global_channels = np.tile(np.arange(width), len(offsets))
    size = len(global_offsets)
    gram = np.zeros((size, size))
    source_indices = [SOURCE_ORDER.index(name) for name in CHANNELS]
    total_queries = 0
    total_stores = 0
    trace = matched_rows(args.trace, args.frozen)
    for key, rows in groupby(trace, lambda item: (item[0], item[1]["userId"])):
        match = plans.pop(key)
        expected = set(dict(stores.pop(key)["queries"]))
        local = match.offsets[match.offsets != 0]
        indices = np.flatnonzero(np.isin(global_offsets, local))
        part = np.zeros((len(indices), len(indices)))
        for _, row, _ in rows:
            expected.remove(row["id"])
            ids = np.asarray(row["idOrder"])
            fine, coarse = static_score_arrays(row)
            sources = np.column_stack((fine, coarse))[np.ix_(ids, source_indices)]
            scatter_gram(part, tap_columns(match, sources), np.arange(len(indices)))
            total_queries += 1
        assert not expected
        gram[np.ix_(indices, indices)] += part
        total_stores += 1
        if total_stores % 25 == 0:
            print(total_stores, total_queries, flush=True)
    assert not stores and not plans and total_queries and np.isfinite(gram).all()
    return gram, global_offsets, global_channels, total_queries, total_stores


def report(gram, offsets, channels):
    full = measures(gram)
    cutoff = full["spectrum"][0]
    if cutoff <= 0:
        raise ValueError("The joint response dictionary is zero")

    def select(mask):
        ids = np.flatnonzero(mask)
        return measures(gram[np.ix_(ids, ids)], cutoff)["rank"]

    return {"joint": full,
            "oneChannel": {name: select(channels == i) for i, name in enumerate(CHANNELS)},
            "withoutChannel": {name: select(channels != i) for i, name in enumerate(CHANNELS)},
            "radius": {i: select(abs(offsets) <= i) for i in RADII if i < abs(offsets).max()},
            "sign": {"past": select(offsets < 0), "future": select(offsets > 0)},
            "nonzeroColumns": int((np.diag(gram) > 0).sum()),
            "toleranceReference": cutoff, "largestAbsoluteOffset": int(abs(offsets).max())}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("trace", "frozen", "content", "out"):
        parser.add_argument(f"--{flag}", type=Path, required=True)
    args = parser.parse_args()
    start = perf_counter()
    g, offsets, channels, queries, stores = collect(args)
    results = report(g, offsets, channels)
    result = {"runAt": datetime.now(timezone.utc).isoformat(), "queries": queries, "stores": stores,
              "channels": CHANNELS, "seconds": perf_counter() - start,
              "inputSha256": {k: digest(getattr(args, k)) for k in ("trace", "frozen", "content")},
              **results}
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
