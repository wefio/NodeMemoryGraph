import unittest

import numpy as np
from scipy.sparse import csr_matrix

from common import rank_descending
from brightness_graph import (Transport, competitive_brightness, incidence, membership,
                              select)
from qkv_offset_retrieval import prefix_witness


class BrightnessGraphTest(unittest.TestCase):
    def test_membership_mass_with_weighted_draws_and_id_ties(self):
        scores = np.array([[0., 4., 0.], [0., 0., 0.], [0., 3., 0.], [0., 2., 0.]])
        ids = np.array([2, 3, 1, 0])
        weights = np.array([.1, .3, .6])
        hits = incidence(scores, ids, k=2)
        self.assertTrue(np.array_equal(hits[:, 0], [False, False, True, True]))
        light, conditional = membership(hits, weights, np.arange(3.)[:, None])
        self.assertAlmostEqual(light.sum(), 2.)
        self.assertAlmostEqual(light[1], 0.)
        self.assertAlmostEqual(conditional[2, 0], 1.5)
        np.testing.assert_array_equal(incidence(scores, ids), np.ones_like(hits))

    def test_competitor_marking_and_mass_calibration(self):
        z = np.arange(45.).reshape(15, 3) / 10
        approx = competitive_brightness(z, np.array([0., 1., 0.]), k=5)
        self.assertAlmostEqual(approx.sum(), 5., places=4)
        self.assertTrue(np.all((approx >= 0) & (approx <= 1)))

    def test_transport_sparse_fusion_matches_bank_and_preserves_isolate(self):
        a = csr_matrix([[0., 1, 0], [1, 0, 0], [0, 0, 0]])
        b = csr_matrix([[0., 0, 2], [0, 0, 0], [0, 0, 0]])
        transport = Transport({"turn": a, "time": b, "session": csr_matrix(a.shape)})
        beams = np.array([[0., 1.], [1., 1.], [2., 0.]])
        np.testing.assert_allclose(transport.apply(beams), transport.reference(beams))
        np.testing.assert_allclose(transport.apply(beams)[-1], beams[-1])
        np.testing.assert_allclose(transport.apply(np.ones_like(beams)), np.ones_like(beams))

    def test_threshold_witness_uses_memory_id_tie_order(self):
        ids = np.array([2, 3, 1, 0])
        score = np.ones(4)
        np.testing.assert_array_equal(rank_descending(score, np.argsort(ids)), ids)
        gold = np.eye(4, dtype=bool)
        self.assertEqual(prefix_witness(score[:, None], ids[None], gold), 4)

    def test_budget_packs_until_no_fitting_items_remain(self):
        beam = np.array([[1., 0.], [1., 0.], [0., 1.]])
        order = select(beam, np.zeros((3, 0)), np.empty(0), np.array([3, 2, 2]),
                       np.arange(3), 4, elastic=True)
        np.testing.assert_array_equal(order, [1, 2])


if __name__ == "__main__":
    unittest.main()
