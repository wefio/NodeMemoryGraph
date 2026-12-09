"""Label-free exploration of a fixed QKV response space."""
from dataclasses import dataclass
from time import perf_counter

import numpy as np

from brightness_graph import K, SIGMA, incidence, membership, probability


BATCH = 8
COUNT = 64
MODES = ("random", "forward", "reverse", "mixture", "bidir")
CAPS = (2, 5, 20)


def bounded(x, radius):
    scale = np.linalg.norm(x, axis=-1, keepdims=True)
    return x * np.minimum(1., radius / np.maximum(1e-12, scale))


def rival_projection(z, anchor, centers, targets, rival):
    """Project each proposal onto the half-space for one pairwise score inequality."""
    diff = z[targets] - z[rival]
    gap = np.sum(diff * (anchor + centers), axis=1)
    denom = np.sum(diff * diff, axis=1)
    step = np.divide(np.maximum(0., 1e-3 - gap), denom,
                     out=np.zeros_like(gap), where=denom > 1e-12)
    return centers + step[:, None] * diff


@dataclass
class DirectionSearch:
    offsets: np.ndarray
    scores: np.ndarray
    hits: np.ndarray
    milliseconds: np.ndarray
    fallback_batches: int
    refined_batches: int
    weight_counts: tuple

    def count(self, cap):
        return int(np.searchsorted(self.milliseconds, cap, side="right"))


def cut_rivals(z, anchor, ids):
    ranked = ids[np.argsort(-(z @ anchor)[ids], kind="stable")]
    k = min(len(ranked) - 1, K - 1)
    cutoff = ranked[k]
    rivals = np.full(len(z), cutoff, dtype=int)
    rivals[cutoff] = ranked[max(0, k - 1)]
    return rivals


def proposals(mode, batch, offsets, hits, z, anchor, centers, utility, attempts, rivals, ids, stagnant):
    """Choose centers from forward pools or sparse candidate-conditioned reads."""
    n = BATCH
    fwd = centers[(np.arange(n) + batch) % len(centers)].copy()
    if mode == "random":
        return np.zeros_like(fwd), 1., False, 0
    if mode == "forward":
        return fwd, 1., False, 0
    if mode == "bidir" and stagnant >= 2:
        return np.zeros_like(fwd), 1., False, 0
    mixed = mode in ("bidir", "mixture")
    visits = hits.sum(axis=1)
    target_mass = utility / (1 + visits) if mode in ("reverse", "bidir") else utility
    target_score = target_mass / (1 + attempts)
    if mode == "bidir":
        affinity = hits.T @ probability(target_mass)
        p = probability(affinity)
        active = min(n // 2, len(z))
        targets = ids[np.argsort(-target_score[ids], kind="stable")[:active]]
        _, seed = membership(hits[targets], p, offsets)
        # The other half refines the most promising observed overlaps, with stable ties.
        preferred = np.argsort(-affinity, kind="stable")[:n - active]
        fwd[active:] = (fwd[active:] + offsets[preferred]) / 2
    else:
        active = min(n // 2 if mixed else n, len(z))
        targets = ids[np.argsort(-target_score[ids], kind="stable")[:active]]
        seed = fwd[:active] if mixed else np.zeros_like(fwd[:active])
    attempts[targets] += 1
    fwd[:active] = rival_projection(z, anchor, seed, targets, rivals[targets])
    return fwd, (.5 if mode == "bidir" else 1.), True, active


def explore(z, anchor, centers, utility, ids, noise, mode, *, refinement_width=.5):
    """All arms share the exact same initial coarse batch and scoring primitive."""
    times, all_offsets, blocks, rays = [], [], [], []
    attempts = np.zeros(len(z), dtype=int)
    stale = 0
    fallback = refined = 0
    directional = np.zeros(len(z), dtype=bool)
    proposals_by_kind = [0, 0, 0]
    start_all = perf_counter()
    rivals = cut_rivals(z, anchor, ids) if mode in ("reverse", "mixture", "bidir") else None
    radius = 2 * SIGMA * np.sqrt(z.shape[1])
    for batch, eps in enumerate(noise):
        if batch == 0:
            center, scale = np.zeros_like(eps), 1.
            proposals_by_kind[0] += len(eps)
        else:
            history = mode in ("reverse", "mixture", "bidir")
            center, scale, follow, reverse_count = proposals(
                mode, batch, np.vstack(all_offsets) if history else None,
                np.column_stack(blocks) if history else None, z, anchor,
                centers, utility, attempts, rivals, ids, stale)
            fallback += int(mode == "bidir" and not follow)
            refined += int(mode == "bidir" and follow)
            if mode == "bidir" and follow:
                scale = refinement_width
            proposals_by_kind[1] += reverse_count
            proposals_by_kind[2] += len(eps) - reverse_count
        offsets = bounded(center + scale * eps, radius)
        s = z @ (anchor + offsets).T
        h = incidence(s, ids)
        stale = stale + 1 if not np.any(h.any(axis=1) & ~directional) else 0
        directional |= h.any(axis=1)
        all_offsets.append(offsets)
        rays.append(s)
        blocks.append(h)
        times.extend([(perf_counter() - start_all) * 1000] * len(eps))
    return DirectionSearch(np.vstack(all_offsets), np.column_stack(rays), np.column_stack(blocks),
                           np.asarray(times), fallback, refined, tuple(proposals_by_kind))


def select_directions(hits, utility, count):
    """Label-free marginal union utility; use the same readout for every search."""
    result = []
    uncovered = utility.copy()
    chosen = np.zeros(hits.shape[1], dtype=bool)
    for _ in range(min(count, hits.shape[1])):
        j = int(np.argmax(np.where(chosen, -np.inf, uncovered @ hits)))
        chosen[j] = True
        uncovered *= ~hits[:, j]
        result.append(j)
    return result


def round_robin(scores, ids):
    """Preserve within-ray order and skip addresses already emitted by another ray."""
    ranks = ids[np.argsort(-scores[ids], axis=0, kind="stable")]
    flat = ranks.ravel(order="C")
    _, index = np.unique(flat, return_index=True)
    return flat[np.sort(index)]
