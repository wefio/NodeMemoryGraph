import unittest

import numpy as np

from adaptive_qkv import Branch, LANE_IDS
from local_qkv_readout import (beam_responses, boundary_leverage, branch_weights, choose_bundle,
                               property_residual, response_correction)
from qkv_factor import CHANNELS


class LocalQkvReadoutTest(unittest.TestCase):
    def test_signed_source_mass_and_duplicate_control(self):
        base = np.zeros((4, 67))
        first, second = LANE_IDS[:2]
        base[:, first] = [1, 0, 0, 0]
        base[:, second] = [0, 1, 1, 0]
        child = np.array([[0.], [0.], [1.], [0.]])
        branch = Branch("expr", None, CHANNELS[:2], ("fixture",))
        root = (branch, child, child)
        for source, mass in ((first, 2.), (second, -3.)):
            ray = np.zeros(67)
            ray[source] = mass
            x, w = branch_weights(base, [root], ray, "distinct")
            y, v = branch_weights(base, [root, root], ray, "distinct")
            self.assertAlmostEqual(w.sum(), mass)
            self.assertTrue((w[w != 0] * mass > 0).all())
            np.testing.assert_allclose(x @ w, y @ v)
            y0, v0 = branch_weights(base, [root, root], ray, "raw")
            self.assertFalse(np.allclose(x @ w, y0 @ v0))

    def test_inactive_source_weight_still_conserved(self):
        base = np.zeros((2, 67))
        ray = np.linspace(-1, 3, 67)
        x, w = branch_weights(base, [], ray, "independent")
        np.testing.assert_array_equal(w, ray)
        np.testing.assert_array_equal(x @ w, np.zeros(2))

    def test_unobserved_pool_coordinates_are_neutral(self):
        memory = np.array([[1., 0.], [2., 50.], [3., -50.]])
        available = np.array([[1, 0], [1, 1], [1, 1]], dtype=bool)
        target, residual = property_residual(np.array([3., 500.]), memory, available, np.array([1., 0., 0.]))
        np.testing.assert_allclose(residual, [1., 0.])
        np.testing.assert_allclose(target, np.sqrt(1.5) * np.array([-1., 0., 1.]))

    def test_covariance_correction_can_reverse_rank(self):
        old = np.array([.30, .31, -.61])
        innovation = np.cross(old, np.ones(3))
        innovation /= np.linalg.norm(innovation)
        target = np.array([1., -1., 0.])
        delta = response_correction(innovation[:, None], target, old, orthogonal=True)
        squared = response_correction(innovation[:, None], target, old, orthogonal=False)
        np.testing.assert_allclose(delta, squared)
        self.assertAlmostEqual(old @ delta, 0.)
        self.assertGreater(old[0] + delta[0], old[1] + delta[1])

    def test_boundary_uses_opposing_anchor(self):
        old = np.array([10., 2., 1., -10.])
        frame = np.array([[0.], [0.], [1.], [1.]])
        local = boundary_leverage(old, np.arange(4), frame, 2)
        self.assertGreater(local[1], local[0])
        self.assertGreater(local[2], local[3])
        np.testing.assert_allclose(boundary_leverage(old, np.arange(4), frame, 4), 0)

    def test_complementary_beams_and_hard_budget(self):
        scores = np.array([[1., 0.], [.9, 0.], [0., 1.], [0., 0.]])
        order = np.argsort(-scores, axis=0, kind="stable")
        responses = beam_responses(scores, order, 2)
        sizes = np.array([6, 4, 4, 2])
        fallback = np.arange(4)
        chosen = choose_bundle(responses, fallback, sizes, limit=4, budget=10)
        np.testing.assert_array_equal(chosen, [0, 2])
        penalized = choose_bundle(responses, fallback, sizes, limit=4, budget=10, elastic=True)
        self.assertEqual(penalized[0], 2)
        self.assertLessEqual(sizes[penalized].sum(), 10)
        self.assertEqual(len(set(penalized)), len(penalized))


if __name__ == "__main__":
    unittest.main()
