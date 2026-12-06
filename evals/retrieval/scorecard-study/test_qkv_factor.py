import unittest

import numpy as np
from scipy.sparse import csr_matrix

from qkv_factor import Plan, declared_graphs, expression, generate
from qkv_factor_replay import candidate_rank, character_rank, compare_cols
from qkv_kernels import OffsetMatch
from qkv_offset_span import measures, scatter_gram, tap_columns


class FactorTest(unittest.TestCase):
    def setUp(self):
        self.a = expression("input", params=("vector",))
        self.b = expression("input", params=("event.queryCoverage",))
        graph = csr_matrix([[0, 1, 0, 0], [1, 0, 1, 0], [0, 1, 0, 0], [0, 0, 0, 0]])
        self.match = OffsetMatch(graph, [0, 1, 2, 0])

    def test_type_and_symbolic_canonicalization(self):
        self.assertEqual(expression("multiply", self.a, self.b), expression("multiply", self.b, self.a))
        self.assertEqual(expression("max", self.a, self.a), self.a)
        self.assertNotEqual(expression("subtract", self.a, self.b), expression("subtract", self.b, self.a))
        self.assertEqual(expression("subtract", self.a, self.a).op, "zero")
        with self.assertRaises(ValueError):
            expression("input", params=("dynamic.link",))
        with self.assertRaises(ValueError):
            expression("saturate", self.a, params=(0,))
        self.assertLess(len(set(generate())), len(generate()))
        self.assertEqual(len(declared_graphs()), 69)

    def test_fused_signed_and_normalized_offsets(self):
        graphs = [expression("offset", x, params=(side, "full", normalize))
                  for x in (self.a, self.b) for side, normalize in (("past", True), ("signed", False))]
        plan = Plan(graphs, self.match)
        channels = {"vector": np.array([2., 4., 8., 99.]), "event.queryCoverage": np.arange(4.)}
        values = plan.execute(channels, {})
        np.testing.assert_allclose(values[:, 0], [0, 2, 3, 0])
        np.testing.assert_allclose(values[:, 1], [12, 6, -6, 0])
        weights = np.array([[1., 2.], [-3., 5.]])
        fused = plan.fuse_offsets(weights)
        observed = fused @ np.concatenate([channels["vector"], channels["event.queryCoverage"]])
        np.testing.assert_allclose(observed, values @ weights.T.ravel())

    def test_ray_equivalence_preserves_orientation(self):
        a = np.array([1., 2.])
        self.assertEqual(compare_cols(np.column_stack((a, 2 * a, -a, 0 * a))),
                         {0: [0], 1: [0, 1], 2: [2]})

    def test_subgraph_without_offsets(self):
        plan = Plan([expression("max", self.a, self.b)], self.match)
        result = plan.execute({"vector": np.arange(4), "event.queryCoverage": np.ones(4)}, {})
        np.testing.assert_array_equal(result[:, 0], [1, 1, 2, 3])

    def test_complete_dictionary_keeps_signed_taps_and_cross_channel_rank(self):
        a = np.array([2., 4., 8., 99.])
        sources = np.column_stack((a, 2 * a))
        taps = tap_columns(self.match, sources)
        np.testing.assert_array_equal(taps[1], [0, 0, 2, 4, 8, 16, 0, 0])
        np.testing.assert_array_equal(taps[3], np.zeros(8))
        gram = np.zeros((8, 8))
        scatter_gram(gram, taps, np.arange(8))
        self.assertEqual(measures(gram)["rank"]["1e-06"], 3)
        np.testing.assert_allclose(gram[::2, ::2] * 4, gram[1::2, 1::2])

    def test_character_budget_packs_atomic_statements_in_order(self):
        gold = np.eye(4, dtype=bool)
        order = candidate_rank(np.array([[2.], [3.], [2.], [1.]]), np.array([2, 1, 0, 3]))
        np.testing.assert_array_equal(order, [[1, 2, 0, 3]])
        np.testing.assert_array_equal(character_rank(order, gold, np.array([4, 9, 3, 2]), 5),
                                      [[False, False, True, True]])
        np.testing.assert_array_equal(character_rank(order, gold, np.array([4, 9, 3, 0]), 3),
                                      [[False, False, True, True]])


if __name__ == "__main__":
    unittest.main()
