"""Candidate-axis backprojection and measured query regions."""
from dataclasses import dataclass

import numpy as np

from adaptive_qkv import scale_columns


def orthogonal_basis(x, threshold=1e-10):
    u, s, _ = np.linalg.svd(x, full_matrices=False)
    return u[:, s > (threshold * max(1., s[0]) if len(s) else 0.)]


def project(basis, x):
    return basis @ (basis.T @ x)


def local_bases(base, geometry):
    """Keep the observed B ray and residual columns from its most aligned executed roots."""
    u, _ = scale_columns(base)
    x = u - u.mean(axis=0)
    ray = x @ geometry["b"]
    old = orthogonal_basis(ray[:, None], threshold=0.) if np.linalg.norm(ray) > 1e-12 else x[:, :0]
    v, _ = scale_columns(geometry["localColumns"])
    y = v - v.mean(axis=0)
    old_full = geometry["oldBasis"]
    residual = y - project(old_full, y)
    return old, orthogonal_basis(residual - project(old_full, residual))


def centered_target(values, observed):
    mean = np.where(observed, values, 0.).sum(axis=0) / np.maximum(1, observed.sum(axis=0))
    return mean, np.where(observed, values - mean, 0.)


def safe_ratio(num, denom):
    return np.divide(num, denom, out=np.zeros_like(num, dtype=float), where=denom > 0)


@dataclass
class Region:
    """Measures per-coordinate intersections and lengths with an explicit observability mask."""

    values: np.ndarray
    observed: np.ndarray
    query: np.ndarray
    weights: np.ndarray
    location: bool = False

    def measures(self, estimate):
        if self.location:
            # Unit-width intervals centered at comparable, signed standardized properties.
            hit = np.maximum(0., 1. - abs(estimate - self.query))
            return np.where(self.observed, hit, 0.), np.ones_like(self.query), self.observed.astype(float)
        # Signed prediction lives on the interval from zero to the estimate. Negative
        # lengths are on the opposite side of the origin and only enter candidate excess.
        hit = np.minimum(self.query, np.maximum(0., estimate))
        return np.where(self.observed, hit, 0.), self.query, np.where(self.observed, abs(estimate), 0.)


def overlap(region, estimate):
    hit, q, m = region.measures(estimate)
    w = region.weights
    h, q_mass, m_mass = hit @ w, q @ w, m @ w
    union = q + m - hit
    sum_mass = q + m
    axis = w * (q > 0)
    return {"coverage": safe_ratio(h, q_mass), "iou": safe_ratio(h, q_mass + m_mass - h),
            "dice": safe_ratio(2 * h, q_mass + m_mass), "missed": q_mass - h, "excess": m_mass - h,
            "axisIoU": safe_ratio(hit, union) @ axis / max(1e-12, axis.sum()),
            "axisDice": safe_ratio(2 * hit, sum_mass) @ axis / max(1e-12, axis.sum())}, hit


def merge_intervals(intervals):
    merged = []
    for a, b in sorted(v for v in intervals if v is not None and v[1] > v[0]):
        if merged and a <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
        else:
            merged.append((a, b))
    return merged


def interval_cover(intervals, query):
    a, b = query
    return sum(max(0., min(b, end) - max(a, start)) for start, end in merge_intervals(intervals)) / (b - a)


def interval_region(row, props, inverse, cells=8):
    spec = row["temporal"]["query"] or {}
    interval = spec.get("interval") or (None, None)
    n = len(inverse)
    if spec.get("kind") != "bounded" or len(interval) != 2 or None in interval or interval[0] >= interval[1]:
        return Region(np.empty((n, 0)), np.empty((n, 0), dtype=bool), np.empty(0), np.empty(0)), None, None
    a, b = interval
    edges = np.linspace(a, b, cells + 1)
    vectors = np.zeros((n, cells + 2))
    observed = np.zeros(n, dtype=bool)
    supports = []
    for i, j in enumerate(inverse):
        segments = merge_intervals([props.m_events[j], *props.m_mentions[j]])
        supports.append(segments)
        observed[i] = bool(segments)
        for lo, hi in segments:
            vectors[i, :cells] += np.maximum(0., np.minimum(hi, edges[1:]) - np.maximum(lo, edges[:-1])) / ((b - a) / cells)
            vectors[i, cells] += max(0., min(hi, a) - lo) / (b - a)
            vectors[i, cells + 1] += max(0., hi - max(lo, b)) / (b - a)
    return (Region(vectors, np.broadcast_to(observed[:, None], vectors.shape), np.r_[np.ones(cells), 0., 0.],
                   np.r_[np.full(cells, 1. / cells), 1., 1.]), supports, (a, b))
