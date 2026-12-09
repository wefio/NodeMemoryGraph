"""Candidate-space observations route lazy QKV responses back to their generators."""
from dataclasses import dataclass
from functools import lru_cache
from time import perf_counter

import numpy as np

from brightness_graph import K, prepare, unit
from direction_search import cut_rivals, rival_projection
from qkv_factor import CHANNELS, Plan, ancestry, generate
from qkv_factor_replay import STATIC_NAMES
from shared_property_space import compute_relation_and_interactions


ROOTS = 16
CHUNK = 4
PHASE = 8
CAP_MS = 20
MODES = ("random", "A", "forward", "reverse", "joint")
LANE_IDS = tuple(STATIC_NAMES.index(n) for n in CHANNELS)


@dataclass(frozen=True)
class Branch:
    kind: str
    expression: object
    leaves: tuple
    family: tuple
    side: int = 0


def leaves(expr):
    if expr.op == "input":
        return (expr.params[0],)
    return tuple(sorted({n for arg in expr.args for n in leaves(arg)}))


@lru_cache(maxsize=180)
def catalogue(radius):
    branches = []
    for graph in dict.fromkeys(generate()):
        source = leaves(graph)
        tags = ancestry(graph)
        side = 0
        if graph.op == "offset":
            side = {"past": -1, "future": 1, "signed": 0}[graph.params[0]]
        family = (graph.op, source, tuple(sorted(t for t in tags if t.startswith("A:"))), side)
        branches.append(Branch("expr", graph, source, family, side))
    for delta in sorted(range(-radius, radius + 1), key=lambda d: (abs(d), d)):
        if delta:
            side = 1 if delta > 0 else -1
            for lane, name in enumerate(CHANNELS):
                branches.append(Branch("tap", (delta, lane), (name,), ("tap", name, side, abs(delta).bit_length()), side))
    return (*branches, Branch("shared", None, (CHANNELS[0], *CHANNELS[2:]), ("shared",)))


def scale_columns(raw):
    lo = raw.min(axis=0)
    scale = np.ptp(raw, axis=0)
    valid = scale > 1e-12
    u = np.divide(raw - lo, scale, out=np.zeros_like(raw), where=valid)
    return u, valid


def readout(raw):
    """Use the same column-normalized tensor-IDF readout in every arm."""
    u, active = scale_columns(raw)
    weight = np.log((len(u) + 1.) / (1. + u.sum(axis=0))) * active
    return u, u @ unit(weight), active


def route_signature(raw, directions):
    """Translate U-coordinate directions, then measure normalized covariance."""
    u, _ = scale_columns(raw)
    x = u - u.mean(axis=0)
    signature = x @ directions.T
    return unit(x.T) @ unit(signature.T).T


def observe(raw, rels, m, q, mask, ids):
    base, forward, _, legacy, basis, _, _, _, state, _ = prepare(raw, rels, m, q, mask, ids)
    z, anchor = legacy["z_sub"], legacy["w0_sub"]
    order = ids[np.argsort(-(base["s_p90"] / (1 + state.hits.sum(axis=1)))[ids], kind="stable")]
    targets = order[:min(3, len(z))]
    rival = cut_rivals(z, anchor, ids)[targets]
    reverse = rival_projection(z, anchor, state.conditional[targets], targets, rival) @ basis
    return {"A": base["a_vec"][None], "forward": forward["b_bank"], "reverse": reverse,
            "joint": np.vstack((forward["b_bank"], reverse))}


class Rules:
    def __init__(self, branches):
        self.branches = branches
        self.source = np.zeros((len(branches), len(CHANNELS)), dtype=float)
        self.side = np.array([b.side for b in branches])
        addresses = {"turn": "turnVector", "time": "timeVector", "session": "sessionVector", "node": "nodeVector"}
        self.address_rows = [STATIC_NAMES.index(name) for name in addresses.values()]
        self.address = np.zeros((len(branches), len(addresses)))
        _, bins = np.unique(np.array([str(b.family) for b in branches]), return_inverse=True)
        self.bins = bins
        for i, b in enumerate(branches):
            self.source[i, [CHANNELS.index(n) for n in b.leaves]] = 1
            tags = ancestry(b.expression) if b.kind == "expr" else set()
            matched = [j for j, name in enumerate(addresses) if f"A:{name}" in tags]
            if matched:
                self.address[i, matched] = 1 / len(matched)
        self.arity = self.source.sum(axis=1)

    def priority(self, signature):
        lane = signature[np.asarray(LANE_IDS)]
        # Averages over leaves avoid giving a branch weight merely for having more parents.
        alignment = (self.source @ abs(lane)) / self.arity[:, None]
        relation = self.address @ abs(signature[self.address_rows])
        handed = signature[STATIC_NAMES.index("future8")] - signature[STATIC_NAMES.index("past8")]
        return alignment * (1 + relation) * (1 + self.side[:, None] * handed[None, :] / 2)

    def choose(self, priority, used, count, sequence):
        remaining = ~used.copy()
        bins = np.bincount(self.bins[used], minlength=int(self.bins.max()) + 1)
        result = []
        for j in range(count):
            # Different residual directions take turns at proposing roots.
            benefit = priority[:, (sequence + j) % priority.shape[1]] / (1 + bins[self.bins])
            pick = int(np.argmax(np.where(remaining, benefit, -np.inf)))
            result.append(pick)
            remaining[pick] = False
            bins[self.bins[pick]] += 1
        return result


class Executor:
    def __init__(self, match, ids, relations, shared):
        self.match = match
        self.ids = ids
        self.inv = np.argsort(ids)
        self.relations = relations
        self.shared = shared

    def taps(self, branches, base):
        coordinates = np.array([b.expression for b in branches], dtype=int)
        column = coordinates[:, 0] + self.match.offsets[-1]
        positions = self.match.indices[np.ix_(self.inv, column)]
        sources = np.pad(base[np.ix_(self.ids, LANE_IDS)], ((0, 1), (0, 0)))
        return sources[positions, coordinates[:, 1]]

    def execute(self, chosen, base):
        blocks, operations = [], 0
        graphs = [b.expression for b in chosen if b.kind == "expr"]
        if graphs:
            source = dict(zip(STATIC_NAMES, base.T, strict=True))
            # Plan expects match UID order for signed offsets; use the same order for relations.
            source = {name: v[self.ids] for name, v in source.items()}
            block = Plan(graphs, self.match).execute(source, self.relations)[self.inv]
            blocks.append(block)
            nodes = set()
            work = list(graphs)
            while work:
                g = work.pop()
                if g not in nodes and g.op != "input":
                    nodes.add(g)
                    work.extend(g.args)
            operations += len(nodes)
        taps = [b for b in chosen if b.kind == "tap"]
        if taps:
            blocks.append(self.taps(taps, base))
            operations += len(taps)
        if any(b.kind == "shared" for b in chosen):
            rel = self.shared()
            blocks.append(np.column_stack((rel["r_core"], rel["r_cross"])))
            operations += 2
        return np.column_stack(blocks), operations


class Novelty:
    def __init__(self, raw):
        normalized, _ = scale_columns(raw)
        z = normalized - normalized.mean(axis=0)
        u, s, _ = np.linalg.svd(z, full_matrices=False)
        self.q = u[:, s > (s[0] * 1e-10 if len(s) else 0)]
        self.initial_rank = self.q.shape[1]

    def add(self, values):
        accepted, residual = [], []
        for j in range(values.shape[1]):
            x = values[:, j] - values[:, j].mean()
            denominator = np.linalg.norm(x)
            for _ in range(2):
                x -= self.q @ (self.q.T @ x)
            size = np.linalg.norm(x)
            ratio = size / denominator if denominator > 1e-12 else 0.
            residual.append(ratio)
            if ratio > 1e-8 and size > 1e-12:
                self.q = np.column_stack((self.q, x / size))
                accepted.append(j)
        return values[:, accepted], residual


def dense_novelty(initial, values):
    centered = values - values.mean(axis=0)
    norms = np.linalg.norm(centered, axis=0)
    residual = centered - initial.q @ (initial.q.T @ centered)
    return np.divide(np.linalg.norm(residual, axis=0), norms, out=np.zeros_like(norms), where=norms > 1e-12)


def stable_rank(x):
    """Sixteen power steps estimate the largest singular value of centered U."""
    z = x - x.mean(axis=0)
    if not np.any(z):
        return 0.
    # A fixed nonconstant seed avoids the centered all-ones null vector.
    v = np.random.default_rng(67).normal(size=z.shape[1])
    for _ in range(16):
        v = unit(z.T @ (z @ v))
    return float(np.sum(z * z) / max(1e-12, np.sum((z @ v) ** 2)))


def expand(base, rules, executor, directions, reobserve, mode, schedule, random_order, setup_ms=0.):
    start = perf_counter()
    used = np.zeros(len(rules.branches), dtype=bool)
    novelty = Novelty(base)
    matrix = available = base
    ops = generated = timed_ops = timed_roots = 0
    residuals, chosen_families = [], []
    elapsed_observe = 0.
    generation_ms = 0.
    if mode != "random":
        priority = rules.priority(route_signature(base, directions[mode]))
    for pos in range(0, ROOTS, CHUNK):
        if schedule == "phased" and pos == PHASE and mode != "random" and matrix.shape[1] > base.shape[1]:
            t = perf_counter()
            updated = reobserve(matrix)[mode]
            old = directions[mode]
            padded = np.pad(old, ((0, 0), (0, matrix.shape[1] - base.shape[1])))
            interleaved = np.stack((padded, updated), axis=1).reshape(-1, matrix.shape[1])
            priority = rules.priority(route_signature(matrix, interleaved))
            elapsed_observe += (perf_counter() - t) * 1000
        choice = (random_order[pos:pos + CHUNK] if mode == "random"
                  else rules.choose(priority, used, CHUNK, pos))
        used[choice] = True
        selected = [rules.branches[i] for i in choice]
        chosen_families.extend(str(b.family[0]) for b in selected)
        started_generation = perf_counter()
        raw, executed = executor.execute(selected, base)
        generation_ms += (perf_counter() - started_generation) * 1000
        generated += raw.shape[1]
        ops += executed
        valid, ratios = novelty.add(raw)
        residuals.extend(ratios)
        matrix = np.column_stack((matrix, valid))
        if setup_ms + (perf_counter() - start) * 1000 <= CAP_MS:
            available, timed_ops, timed_roots = matrix, ops, pos + CHUNK
    return matrix, available, {"generated": generated, "retained": matrix.shape[1] - base.shape[1],
                               "roots": ROOTS, "operations": ops, "timedOperations": timed_ops,
                               "timedRoots": timed_roots, "expansionMs": (perf_counter() - start) * 1000,
                               "generationMs": generation_ms,
                               "observeAgainMs": elapsed_observe, "residual": float(np.mean(residuals)),
                               "rank": novelty.q.shape[1], "rootsKinds": chosen_families}
