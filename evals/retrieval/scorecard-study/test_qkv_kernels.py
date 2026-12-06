import unittest

import numpy as np
from scipy.sparse import csr_matrix

from qkv_kernels import OffsetMatch, distance_reference, relation_kernel, ring_bank, kernel_bank
from tensor_operators import row_mean


class QkvKernelsTest(unittest.TestCase):
    def test_gaps_isolation_and_shells(self):
        # Same ordinals may appear in different disconnected sessions.
        graph = csr_matrix([[0, 1, 0, 0, 0], [1, 0, 1, 0, 0], [0, 1, 0, 0, 0],
                            [0, 0, 0, 0, 0], [0, 0, 0, 0, 0]])
        match = OffsetMatch(graph, [10, 11, 12, 11, 14])
        x = np.arange(1, 6, dtype=float)[:, None]
        distances = distance_reference(graph)
        bank = np.stack([abs(match.offsets) == d for d in (1, 2, 4)])[:, :, None]
        actual = match.evaluate(match.gather(x), bank, [True] * 3)
        compiled = match.compile(bank, [True] * 3)
        np.testing.assert_allclose((compiled @ x.ravel()).reshape(len(x), 3), actual)
        expected = np.column_stack([row_mean(distances == d) @ x for d in (1, 2, 4)])
        np.testing.assert_allclose(actual, expected)
        self.assertEqual(ring_bank(match.offsets).shape, (4, 5, 1))
        self.assertEqual(kernel_bank(match.offsets).shape, (8, 5, 2))
        self.assertFalse(np.any(match.mask[3, [0, 1, 3, 4]]))
        self.assertFalse(np.allclose(row_mean(graph, True) @ (row_mean(graph, True) @ x), expected[:, 1:2]))

    def test_signed_batch_and_generalized_relation(self):
        identity = csr_matrix(np.eye(3))
        swap = identity[::-1]
        x = np.arange(6, dtype=float).reshape(3, 2)
        np.testing.assert_allclose(relation_kernel([identity, swap], x, np.array([[[1, 0], [0, -1]]])),
                                   (x[:, 0] - x[::-1, 1])[:, None])
        with self.assertRaises(AssertionError):
            OffsetMatch(swap, [0, 1, 2])
