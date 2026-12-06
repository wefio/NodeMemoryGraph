"""NMG matching (Q) and evaluation kernels (K) for an offline response (V)."""
import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components, shortest_path


class OffsetMatch:
    """Component-local signed source offsets. Missing entries point to a zero row."""

    def __init__(self, graph, ordinals):
        size = graph.shape[0]
        _, labels = connected_components(graph, directed=False)
        self.size = size
        groups = [np.flatnonzero(labels == key) for key in np.unique(labels)]
        groups = [ids for ids in groups if len(ids) > 1]
        for ids in groups:
            order = sorted(ordinals[i] for i in ids if ordinals[i] is not None)
            edges = graph[ids][:, ids].tocoo()
            assert len(order) == len(ids) and order[-1] - order[0] == len(ids) - 1
            assert len(order) == len(set(order)) and all(
                abs(ordinals[ids[i]] - ordinals[ids[j]]) == 1 for i, j in zip(edges.row, edges.col))
        radius = max((len(ids) - 1 for ids in groups), default=0)
        self.offsets = np.arange(-radius, radius + 1)
        self.indices = np.full((size, len(self.offsets)), size, dtype=int)
        self.indices[:, radius] = np.arange(size)
        for ids in groups:
            positions = np.asarray([ordinals[i] for i in ids])
            self.indices[ids[:, None], positions[None, :] - positions[:, None] + radius] = ids
        self.mask = self.indices != size

    def gather(self, channels):
        """Q returns [candidate, signed offset, channel]."""
        return np.pad(channels, ((0, 1), (0, 0)))[self.indices]

    def evaluate(self, matched, kernels, normalize):
        """K contracts a batch of signed offset/channel kernels."""
        size = matched.shape[0]
        flat = kernels.reshape(len(kernels), -1)
        values = matched.reshape(size, -1) @ flat.T
        normalizers = self.mask @ np.abs(kernels).sum(axis=2).T
        scale = np.where(np.asarray(normalize)[None, :], normalizers, 1)
        return np.divide(values, scale, out=np.zeros_like(values), where=scale > 0)

    def compile(self, kernels, normalize):
        """Fuse the mask, offset lookup and bank weights into sparse contractions."""
        count, _, channels = kernels.shape
        blocks = []
        for number, kernel in enumerate(kernels):
            root, offset, channel = np.nonzero(self.mask[:, :, None] & (kernel != 0))
            value = kernel[offset, channel]
            if normalize[number]:
                normalizer = np.bincount(root, weights=np.abs(value), minlength=self.size)
                value = value / normalizer[root]
            blocks.append((root * count + number, self.indices[root, offset] * channels + channel, value))
        rows, columns, values = (np.concatenate(part) for part in zip(*blocks, strict=True))
        return csr_matrix((values, (rows, columns)), shape=(self.size * count, self.size * channels))


KERNEL_NAMES = ("past8", "future8", "gaussian3", "gaussian12", "exponential20",
                "signedTurn16", "componentVector", "pastLexFutureVector")


def kernel_bank(offsets):
    dist = np.abs(offsets)
    past, future = offsets < 0, offsets > 0
    active = dist > 0
    zeros = np.zeros_like(offsets)
    lexical_vector = (
        (past & (dist <= 8), zeros), (future & (dist <= 8), zeros),
        (active * np.exp(-0.5 * (dist / 3) ** 2), zeros),
        (active * np.exp(-0.5 * (dist / 12) ** 2), zeros),
        (active * np.exp(-dist / 20), zeros),
        (np.sign(offsets) * (dist <= 16), zeros), (zeros, active),
        (past * np.exp(-dist / 8), future * np.exp(-dist / 8)),
    )
    return np.asarray(lexical_vector, dtype=float).transpose(0, 2, 1)


def relation_kernel(relations, signals, channel_weights):
    """Q gathers one response plane per relation; K mixes relation and channel."""
    planes = np.stack([op @ signals for op in relations], axis=1)
    return np.einsum("irc,brc->ib", planes, channel_weights)


def distance_reference(graph):
    return shortest_path(graph, directed=False, unweighted=True)


def ring_bank(offsets):
    radius = abs(offsets)
    return np.stack([radius == 4, radius == 8, radius == 16, radius > 16])[:, :, None].astype(float)
