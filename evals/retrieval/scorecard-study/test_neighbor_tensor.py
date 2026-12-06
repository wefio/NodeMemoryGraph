import unittest

import numpy as np

from neighbor_tensor import exact_shells, neighborhood_axes, padded_neighbors, replay_prefixes, score_shell
from neighborhood import normalized_terms
from scorecards import profile_prefixes


class NeighborTensorTests(unittest.TestCase):
    def test_hops_partition_a_diamond_with_cycles_and_an_isolated_candidate(self):
        graph = [[1, 2], [0, 3], [0, 3], [1, 2, 4], [3], []]
        shells = exact_shells(graph)
        self.assertEqual([layer[0] for layer in shells], [[1, 2], [3], [4], []])
        self.assertEqual([layer[5] for layer in shells], [[], [], [], []])
        for i in range(len(graph)):
            reached = [j for layer in shells for j in layer[i]]
            self.assertEqual(len(set(reached)), len(reached))
            self.assertNotIn(i, reached)

    def test_masked_neighbor_axis_preserves_where_complementary_terms_occur(self):
        observed = {"lengths": [4, 4, 4, 4],
                    "frequencies": [[0, 0], [4, 0], [0, 4], [0, 0]],
                    "neighbors": [[1, 2], [0], [0], []]}
        terms = normalized_terms(observed)
        packed = padded_neighbors(observed["neighbors"])
        scores, count = score_shell(terms, packed)
        reversed_scores, _ = score_shell(terms, packed[:, ::-1])
        np.testing.assert_allclose(scores, reversed_scores)
        np.testing.assert_array_equal(count, [2, 1, 1, 0])
        ring, pooled, mean, maximum, per_term = scores
        self.assertGreater(pooled[0], mean[0])
        self.assertGreater(per_term[0], maximum[0])
        self.assertEqual(pooled[1], mean[1])
        self.assertEqual(ring[3], 0)
        np.testing.assert_allclose(neighborhood_axes(observed)[0]["joint"], pooled)

    def test_batch_offsets_replay_original_input_ties(self):
        coeffs = np.array([[3, 0], [2, 2], [2, 3], [0, 0]], dtype=float)
        curves = np.array([[1, 0], [1, 1], [1, 0]], dtype=float)
        added = np.array([0, 1, 1, 0], dtype=float)
        weights = np.array([[1, 0], [1, 1], [1, 2]], dtype=float)
        base = curves @ coeffs.T
        actual = replay_prefixes(base, weights[:, 1, None] * added)
        expected = profile_prefixes(np.column_stack((coeffs, added)),
                                    np.column_stack((curves, np.ones(3))), weights, cutoff=3)
        np.testing.assert_array_equal(actual, expected)


if __name__ == "__main__":
    unittest.main()
