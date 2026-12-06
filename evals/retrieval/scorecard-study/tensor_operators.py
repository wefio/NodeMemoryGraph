"""Sparse content maps, relation contractions and label-free set optimization."""
from dataclasses import dataclass
from time import perf_counter

import numpy as np
from scipy.sparse import csr_matrix, eye
from scipy.sparse.csgraph import shortest_path
from scipy.sparse.linalg import spsolve

from neighborhood import B, K1, saturate, transitions

ALPHA = 0.5
DISTANCES = (4, 8, 16)


def row_mean(mask, isolate=False):
    matrix = csr_matrix(mask, dtype=float)
    counts = np.asarray(matrix.sum(axis=1)).ravel()
    if isolate:
        matrix += eye(len(counts), format="csr").multiply((counts == 0)[:, None])
    return csr_matrix(matrix.multiply(1 / np.maximum(counts, 1)[:, None]))


def group_relation(labels):
    """Mean over an actual stored session or node, including the candidate itself."""
    labels = np.asarray(labels)
    mask = (labels[:, None] == labels) & (labels[:, None] >= 0)
    return row_mean(mask, isolate=True)


def time_relation(days):
    """Nearest distinct observed day on each side, within a fixed 30-day radius."""
    time = np.array([np.nan if day is None else day for day in days], dtype=float)
    offsets = time[None, :] - time[:, None]
    before = np.where((offsets < 0) & (offsets >= -30), offsets, -np.inf)
    after = np.where((offsets > 0) & (offsets <= 30), offsets, np.inf)
    mask = ((offsets == before.max(axis=1, keepdims=True))
            | (offsets == after.min(axis=1, keepdims=True)))
    return row_mean(mask, isolate=True)


def transform(matrix, function):
    result = matrix.copy()
    result.data = function(result.data)
    return result


def sparse_bytes(*matrices):
    return sum(m.data.nbytes + m.indices.nbytes + m.indptr.nbytes for m in matrices)


def term_max(values, edge_root, shape):
    """Sparse max over edges sharing a root, independently for each term."""
    entries = values.tocoo()
    if not entries.nnz:
        return csr_matrix(shape, dtype=float)
    keys = edge_root[entries.row] * shape[1] + entries.col
    order = np.argsort(keys, kind="stable")
    sorted_keys = keys[order]
    starts = np.r_[0, np.flatnonzero(np.diff(sorted_keys)) + 1]
    buckets = sorted_keys[starts]
    best = np.maximum.reduceat(entries.data[order], starts)
    return csr_matrix((best, (buckets // shape[1], buckets % shape[1])), shape=shape)


@dataclass
class Neighbors:
    mean: csr_matrix
    pooled: csr_matrix
    max_term: csr_matrix
    edge_terms: csr_matrix
    edge_root: np.ndarray

    def project(self, weights, direct):
        best = np.zeros(len(direct))
        np.maximum.at(best, self.edge_root, self.edge_terms @ weights)
        return np.column_stack((self.pooled @ weights, direct + self.mean @ weights,
                                direct + self.max_term @ weights, direct + best))


def neighbor_maps(x, turn):
    graph = turn.tocoo()
    physical = graph.row != graph.col
    root, neighbor = graph.row[physical], graph.col[physical]
    edge = csr_matrix(x[neighbor])
    # The difference vanishes off the neighbor's sparse support.
    indicator = transform(edge, np.ones_like)
    center = csr_matrix(x[root].multiply(indicator))
    gain = csr_matrix(transform(center + edge, saturate) - transform(center, saturate))
    gain.eliminate_zeros()
    incidence = csr_matrix((graph.data[physical], (root, np.arange(len(root)))),
                           shape=(x.shape[0], len(root)))
    pooled_tf = x + (incidence @ edge)
    return Neighbors(csr_matrix(incidence @ gain), transform(pooled_tf, saturate),
                     term_max(gain, root, x.shape), gain, root)


def csr_counts(rows, dimensions):
    counts = np.asarray([len(row) for row in rows], dtype=np.int32)
    entries = [(i, v) for row in rows for i, v in row]
    terms, frequencies = zip(*entries) if entries else ([], [])
    return csr_matrix((np.asarray(frequencies, dtype=float), terms, np.r_[0, counts.cumsum()]),
                      shape=(len(rows), dimensions))


class Content:
    def __init__(self, capture):
        started = perf_counter()
        self.raw = csr_counts(capture["frequencies"], capture["vocabularySize"])
        self.length = np.asarray(self.raw.sum(axis=1)).ravel()
        self.df = np.asarray(self.raw.getnnz(axis=0))
        norm = 1 - B + B * self.length / max(1e-9, self.length.mean())
        self.tf = csr_matrix(self.raw.multiply(1 / norm[:, None]))
        self.x = transform(self.tf, saturate)
        turn, _ = transitions(capture["turn"])
        self.relations = {"turn": turn, "session": group_relation(capture["session"]),
                          "node": group_relation(capture["node"]), "time": time_relation(capture["day"])}
        distance = shortest_path(turn, directed=False, unweighted=True)
        self.diameter = int(distance[np.isfinite(distance)].max())
        ring_masks = [distance == h for h in DISTANCES]
        ring_masks.append((distance > DISTANCES[-1]) & np.isfinite(distance))
        self.rings = [row_mean(mask) for mask in ring_masks]
        self.neighbors = neighbor_maps(self.tf, turn)
        self.turn_content = csr_matrix(turn @ self.x)
        self.queries = dict(capture["queries"])
        self.build_ms = (perf_counter() - started) * 1e3
        self.sparse_bytes = sparse_bytes(
            self.raw, self.tf, self.x, self.turn_content, *self.relations.values(), *self.rings,
            self.neighbors.mean, self.neighbors.pooled, self.neighbors.max_term, self.neighbors.edge_terms,
        ) + self.neighbors.edge_root.nbytes

    def weights(self, ids):
        present = np.asarray([i for i in ids if i >= 0], dtype=int)
        df = self.df[present]
        idf = np.log1p((len(self.length) - df + 0.5) / (df + 0.5))
        weights = np.zeros(self.raw.shape[1])
        weights[present] = idf / max(1e-9, 2 * (K1 + 1) * idf.sum())
        return weights

    def aligned_query(self, row):
        ids = self.queries[row["id"]]
        order = np.asarray(row["idOrder"], dtype=int)
        inv = np.argsort(order)
        recorded = row["neighborhood"]
        assert np.array_equal(self.length, np.asarray(recorded["lengths"])[order]), row["id"]
        expected = np.asarray(recorded["frequencies"])[order]
        assert expected.shape == (self.raw.shape[0], len(ids)), row["id"]
        present = np.asarray(ids) >= 0
        assert not np.any(expected[:, ~present]), row["id"]
        if np.any(present):
            columns = np.asarray(ids)[present]
            assert np.array_equal(self.raw[:, columns].toarray(), expected[:, present]), row["id"]
        turn = self.relations["turn"]
        counts = np.diff(turn.indptr) - (turn.diagonal() != 0)
        assert np.array_equal(counts, np.asarray([len(n) for n in recorded["neighbors"]])[order]), row["id"]
        edges = [(i, j) for i, adjacent in enumerate(recorded["neighbors"]) for j in adjacent]
        if edges:
            left, right = np.asarray(edges).T
            assert np.all(turn[inv[left], inv[right]] > 0), row["id"]
        return self.weights(ids), order, inv


def diffuse(operator, values, alpha=ALPHA, tolerance=1e-10, probes=()):
    """Normalized Neumann series and a rigorous infinity-norm tail bound."""
    assert 0 <= alpha < 1
    z = (1 - alpha) * np.asarray(values, dtype=float)
    result = z.copy()
    bound = alpha * float(np.max(np.abs(values)))
    iteration = 0
    snapshots = {}
    while True:
        if iteration in probes:
            snapshots[iteration] = (result.copy(), bound)
        if bound <= tolerance and iteration >= max(probes, default=0):
            break
        z = alpha * (operator @ z)
        result += z
        bound *= alpha
        iteration += 1
    return result, bound, iteration, snapshots


def solve_diffusion(operator, values, alpha=ALPHA):
    return spsolve(eye(operator.shape[0], format="csc") - alpha * operator.tocsc(), (1 - alpha) * values)


def truncated_diffusion(operator, values, steps, alpha=ALPHA):
    term = (1 - alpha) * np.asarray(values, dtype=float)
    total = term.copy()
    for _ in range(steps):
        term = alpha * (operator @ term)
        total += term
    return total


def local_diffusion(operator, values, targets, steps, alpha=ALPHA):
    """Truncated series on the directed dependency closure of the target rows."""
    targets = np.asarray(targets, dtype=int)
    closure = set(map(int, targets))
    frontier = closure.copy()
    for _ in range(steps):
        frontier = {int(j) for i in frontier
                    for j in operator.indices[operator.indptr[i]:operator.indptr[i + 1]]} - closure
        closure.update(frontier)
    ids = np.asarray(sorted(closure), dtype=int)
    restricted = operator[ids][:, ids]
    # Preserve original edge weights. Normalizing restricted rows changes scores.
    answer = truncated_diffusion(restricted, np.asarray(values)[ids], steps, alpha)
    return answer[np.searchsorted(ids, targets)], len(ids)


def safe_top_k(scores, error, k):
    """A uniform bound proves membership whenever the adjusted residual cannot close the margin."""
    if k >= len(scores):
        return True
    head = np.partition(scores, len(scores) - k - 1)[-k - 1:]
    first, second = np.partition(head, 1)[:2]
    return second - first > 2 * error


def feedback(content, weights, direct, beta=0.25):
    norm = np.linalg.norm(weights)
    if norm == 0:
        return direct.copy()
    pooled = content.x.T @ direct
    magnitude = np.linalg.norm(pooled)
    if magnitude == 0:
        return direct.copy()
    revised = (1 - beta) * weights + beta * pooled * norm / magnitude
    return content.x @ revised


def objective(ids, scores, duplicate, terms, weights, coverage, penalty):
    return (scores[ids].sum() + coverage * (weights @ terms[ids].any(axis=0))
            - penalty * duplicate[np.ix_(ids, ids)].sum() / 2)


def exchange(seed, scores, duplicate, terms, term_weights, coverage, penalty, budget):
    """Improve a fixed-size set by the best positive single swap."""
    selected = np.asarray(seed, dtype=int).copy()
    if len(selected) == len(scores):
        return selected, 0
    for edit in range(budget):
        neighbors = duplicate[:, selected].sum(axis=1)
        remaining = terms[selected].sum(axis=0) - terms[selected]
        uncovered_weights = (remaining == 0) * term_weights[None, :]
        added = terms @ uncovered_weights.T
        removed = (uncovered_weights * terms[selected]).sum(axis=1)
        gain = (scores[:, None] - scores[selected] + coverage * (added - removed)
                - penalty * (neighbors[:, None] - duplicate[:, selected] - neighbors[selected]))
        gain[selected, :] = -np.inf
        new, replaced = np.unravel_index(gain.argmax(), gain.shape)
        if gain[new, replaced] <= 1e-12:
            return selected, edit
        selected[replaced] = new
    return selected, budget
