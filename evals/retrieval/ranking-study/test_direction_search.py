import unittest

import numpy as np

from common import rank_descending
from direction_search import (BATCH, COUNT, MODES, explore, rival_projection, round_robin,
                              select_directions)


class DirectionSearchTest(unittest.TestCase):
    def test_half_space_projection_and_already_feasible_point(self):
        z = np.array([[0., 0.], [2., 2.]])
        seed = np.array([[0., 0.], [0., 2.]])
        target = np.array([1, 1])
        rival = np.array([0, 0])
        anchor = np.array([-1., -1.])
        moved = rival_projection(z, anchor, seed, target, rival)
        np.testing.assert_allclose((moved + anchor) @ (z[1] - z[0]), [.001, .001])
        fixed = rival_projection(z, anchor, np.array([[2., 2.]]), target[:1], rival[:1])
        np.testing.assert_array_equal(fixed, [[2., 2.]])

    def test_shared_pilot_and_exact_batch_clock(self):
        rng = np.random.default_rng(222)
        z = rng.normal(size=(36, 3))
        ids = rng.permutation(len(z))
        noise = rng.normal(size=(COUNT // BATCH, BATCH, 3))
        utility = np.abs(z[:, 0])
        anchor = np.array([1., 0, 0])
        centers = np.eye(3)
        results = [explore(z, anchor, centers, utility, ids, noise, m) for m in MODES]
        for o in results:
            np.testing.assert_array_equal(o.hits[:, :BATCH], results[0].hits[:, :BATCH])
            np.testing.assert_array_equal(o.hits.sum(axis=0), np.full(COUNT, 20))
            for cap in (2, 5, 20):
                self.assertEqual(o.count(cap) % BATCH, 0)

    def test_readout_prefers_uncovered_utility_and_preserves_ray_orders(self):
        hits = np.array([[1, 1, 0], [1, 1, 0], [0, 0, 1]], dtype=bool)
        self.assertEqual(select_directions(hits, np.array([3., 2., 4.]), 2), [0, 2])
        scores = np.array([[3., 0.], [2., 2.], [0., 3.]])
        ids = np.array([2, 1, 0])
        ranked = round_robin(scores, ids)
        np.testing.assert_array_equal(ranked, [0, 2, 1])
        np.testing.assert_array_equal(round_robin(scores[:, :1], ids),
                                      rank_descending(scores[:, 0], np.argsort(ids)))

    def test_stagnating_reverse_search_returns_to_broad_proposals(self):
        z = np.arange(36., dtype=float).reshape(12, 3)
        noise = np.zeros((COUNT // BATCH, BATCH, 3))
        result = explore(z, np.ones(3), np.zeros((4, 3)), np.ones(12), np.arange(12), noise, "bidir")
        self.assertEqual(result.refined_batches, 2)
        self.assertEqual(result.fallback_batches, 5)


if __name__ == "__main__":
    unittest.main()
