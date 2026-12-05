import unittest

import numpy as np

from neighborhood import expand_output, score_neighborhoods


class NeighborhoodTest(unittest.TestCase):
    def test_overlapping_terms_induce_a_saturation_penalty(self):
        columns, degrees, _, _ = score_neighborhoods({
            "lengths": [4, 3, 1],
            "frequencies": [[2, 0], [1, 1], [0, 1]],
            "neighbors": [[1], [0], []],
        })
        np.testing.assert_array_equal(degrees, [1, 1, 0])
        self.assertLess(columns["residual"][0], 0)
        self.assertEqual(columns["residual"][2], 0)
        np.testing.assert_allclose(columns["residual"], columns["joint"] - columns["independent"], atol=1e-15)
        np.testing.assert_array_equal(columns["single"], columns["hop2"])
        np.testing.assert_array_equal(columns["arnoldi2"], np.zeros(3))

    def test_complementary_terms_create_no_cross_field_saturation_penalty(self):
        columns, _, novelty, rank = score_neighborhoods({
            "lengths": [2, 2],
            "frequencies": [[2, 0], [0, 2]],
            "neighbors": [[1], [0]],
        })
        self.assertEqual(rank, 0)
        np.testing.assert_array_equal(novelty, np.zeros(5))
        np.testing.assert_array_equal(columns["residual"], [0, 0])
        self.assertTrue(np.all(columns["joint"] > columns["single"]))

    def test_expansion_charges_the_same_budget_and_stops_at_one_hop(self):
        adjacency = [[1], [0, 2], [1, 3], [2], []]
        self.assertEqual(expand_output([0, 3, 4, 1, 2], adjacency, 1, budget=3), [0, 1, 3])
        self.assertEqual(expand_output([0, 3, 4, 1, 2], adjacency, 0, budget=3), [0, 3, 4])


if __name__ == "__main__":
    unittest.main()
