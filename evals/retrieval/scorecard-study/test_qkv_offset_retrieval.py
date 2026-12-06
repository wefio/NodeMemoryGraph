import unittest

import numpy as np
from scipy.sparse import csr_matrix

from qkv_factor_replay import candidate_rank
from qkv_kernels import OffsetMatch
from qkv_offset_retrieval import (ARMS, BASE, SHARED, bounds, get_state, normalize, offsets_at,
                                  prefix_witness, sampled_weights, sparse_scores)


class OffsetRetrievalTest(unittest.TestCase):
    def test_radius_gather_keeps_candidate_order_and_isolate(self):
        adjacency = csr_matrix([[0, 1, 0, 0], [1, 0, 1, 0], [0, 1, 0, 0], [0, 0, 0, 0]])
        match = OffsetMatch(adjacency, [0, 1, 2, 0])
        ids = np.array([2, 1, 3, 0])
        taps, offsets = offsets_at(match, np.arange(1, 5)[:, None], ids, 1)
        np.testing.assert_array_equal(offsets, [-1, 1])
        np.testing.assert_array_equal(taps, [[0, 0], [1, 3], [0, 2], [2, 0]])

    def test_shared_profiles_have_identical_scores_for_nested_dictionaries(self):
        rng = np.random.default_rng(221)
        values = rng.normal(size=(35, BASE + 12))
        extended, active = normalize(values)
        baseline, base_active = normalize(values[:, :BASE])
        state = get_state(55, SHARED + 8, extended.shape[1])
        for domain in ("cone", "real"):
            a, w = sampled_weights(base_active, np.arange(BASE), 0, state, domain, SHARED)
            b, v = sampled_weights(active, np.arange(extended.shape[1]), 0, state, domain, SHARED)
            np.testing.assert_array_equal(a, b)
            np.testing.assert_array_equal(w, v)
            np.testing.assert_allclose(sparse_scores(baseline, a, w), sparse_scores(extended, b, v))
            self.assertTrue(np.all(abs(w) <= 1))
            if domain == "cone":
                self.assertTrue(np.all(w >= 0))

    def test_mip_witness_accepts_short_separated_prefix_and_rejects_ties(self):
        gold = np.zeros((22, 2), dtype=bool)
        gold[[0, 1], [0, 1]] = True
        scores = np.zeros((22, 2))
        scores[0, 0] = 2
        ids = np.arange(22)
        rank = candidate_rank(scores, ids)
        self.assertEqual(prefix_witness(scores[:, :1], rank[:1], gold), 1)
        self.assertEqual(prefix_witness(scores[:, 1:], rank[1:], gold), 0)

    def test_bounds_transfer_only_from_contained_dictionaries(self):
        rows = {arm: {"lowerBound": 0, "upper_bound_int": 5} for arm in ARMS}
        rows["prior62"]["lowerBound"] = 1
        rows["menu203"]["lowerBound"] = 4
        rows["radius4"]["lowerBound"] = 2
        rows["radius32"]["lowerBound"] = 3
        bounds(rows, 5)
        self.assertEqual([rows[a]["lowerBound"] for a in ARMS], [1, 4, 2, 2, 3, 3, 3])


if __name__ == "__main__":
    unittest.main()
