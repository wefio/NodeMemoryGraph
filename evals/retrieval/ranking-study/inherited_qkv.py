"""One global observation, paired K allocation, and inherited score readout."""
from dataclasses import dataclass
from time import perf_counter

import numpy as np

from adaptive_qkv import CAP_MS, CHUNK, ROOTS, Novelty, route_signature, scale_columns
from brightness_graph import incidence
from direction_search import select_directions


@dataclass
class Observation:
    scores: np.ndarray
    hits: np.ndarray
    selected: int


def inherited_observation(base, directions, ids, utility):
    u, _ = scale_columns(base)
    weights = directions["A"] + .5 * directions["joint"]
    scores = (u - u.mean(axis=0)) @ weights.T
    hits = incidence(scores, ids)
    selected = select_directions(hits, utility, 1)[0]
    return Observation(scores, hits, selected)


def projected_correction(old, observations, q):
    """Project a centered target in candidate space onto the new response span."""
    target = np.asarray(observations, dtype=float)
    target = target - target.mean(axis=0)
    scale = np.linalg.norm(target, axis=0)
    state = np.divide(target * np.linalg.norm(old, axis=0), scale,
                      out=np.zeros_like(target), where=scale > 1e-12)
    return q @ (q.T @ state)


def innovated_scores(old, mask, q):
    """Historical control using membership under the inherited ranking."""
    return old + projected_correction(old, mask, q)


class Allocation:
    """Protect the same initial family probes in both experimental schedules."""
    def __init__(self, rules, priors):
        family = [b.family[0] for b in rules.branches]
        names = sorted(set(family))
        self.names = tuple(names)
        self.index = np.array([names.index(k) for k in family])
        strength = priors.max(axis=1)
        self.probes = np.array([max(np.flatnonzero(self.index == j), key=lambda i: strength[i])
                                for j in range(len(names))])
        self.probes = self.probes[np.argsort(-strength[self.probes], kind="stable")]
        self.count = np.zeros(len(names), dtype=int)
        self.mass = np.zeros(len(names))
        self.exact_span = np.array([known_base_difference(b) for b in rules.branches])

    def choose(self, rules, priority, used, batch, learned, skip_known_span=False):
        count = CHUNK // 2
        forced = self.probes[batch * count:(batch + 1) * count]
        # Keep the paired discovery probes out of the exploitation slots.
        blocked = used.copy()
        blocked[self.probes] = True
        if skip_known_span:
            blocked |= self.exact_span
        optimism = (1 + self.mass) / (1 + self.count) if learned else np.ones_like(self.mass)
        values = priority * optimism[self.index, None]
        following = rules.choose(values, blocked, CHUNK - len(forced), batch * CHUNK)
        return np.r_[forced, following]

    def update(self, index, residuals):
        family = self.index[index]
        self.count[family] += 1
        # Multi-column providers contribute one averaged observation per executed root.
        self.mass[family] += np.mean(residuals)


def known_base_difference(branch):
    graph = branch.expression
    return (branch.kind == "expr" and graph.op == "subtract"
            and all(child.op == "input" for child in graph.args))


def split_roots(chosen, raw):
    """Recover batch root ownership in the established Executor stack order."""
    cursor = 0
    for kind in ("expr", "tap", "shared"):
        for index, branch in chosen:
            if branch.kind == kind:
                width = raw.shape[1] - cursor if kind == "shared" else 1
                yield index, raw[:, cursor:cursor + width]
                cursor += width
    assert cursor == raw.shape[1]


def local_expand(base, rules, executor, directions, observer_ms, mode, *, skip_known_span=False,
                 provenance=None, projection=None):
    start = perf_counter()
    priority = rules.priority(route_signature(base, directions["joint"]))
    allocation = Allocation(rules, priority)
    novelty = Novelty(base)
    if projection is not None:
        projection["oldBasis"] = novelty.q
        projection["rootOrder"] = []
    used = np.zeros(len(rules.branches), dtype=bool)
    matrix = capped = base
    capped_roots, capped_independent = 0, 0
    operations = generated = 0
    generation_ms = 0.
    family_roots, family_innovation = {}, {}
    selection = []
    for batch in range(ROOTS // CHUNK):
        if mode == "correlation":
            chosen = rules.choose(priority, used, CHUNK, batch * CHUNK)
        else:
            chosen = allocation.choose(rules, priority, used, batch, mode == "innovation", skip_known_span)
        used[chosen] = True
        selection.extend(int(j) for j in chosen)
        planned = [(j, rules.branches[j]) for j in chosen]
        t = perf_counter()
        values, work = executor.execute([b for _, b in planned], base)
        generation_ms += (perf_counter() - t) * 1000
        operations += work
        generated += values.shape[1]
        kept = []
        for index, block in split_roots(planned, values):
            valid, ratios = novelty.add(block)
            if provenance is not None:
                provenance.append((rules.branches[index], block, valid))
            if projection is not None:
                projection["rootOrder"].append(index)
            kept.append(valid)
            allocation.update(index, ratios)
            family = rules.branches[index].family[0]
            family_roots[family] = family_roots.get(family, 0) + 1
            family_innovation[family] = family_innovation.get(family, 0.) + float(np.mean(ratios))
        matrix = np.column_stack((matrix, *kept))
        if observer_ms + (perf_counter() - start) * 1000 <= CAP_MS:
            capped = matrix
            capped_roots = (batch + 1) * CHUNK
            capped_independent = matrix.shape[1] - base.shape[1]
    innovations = novelty.q[:, novelty.initial_rank:]
    return matrix, capped, innovations, capped_independent, {
        "generated": generated, "retained": innovations.shape[1], "operations": operations,
        "roots": len(selection), "timedRoots": capped_roots, "generationMs": generation_ms,
        "expansionMs": (perf_counter() - start) * 1000, "familyRoots": family_roots,
        "familyInnovation": family_innovation, "selection": selection,
        "providerColumns": [int(block.shape[1]) for _, block, _ in (provenance or [])],
    }
