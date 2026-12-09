import unittest

import numpy as np

from local_qkv_readout import choose_bundle
from query_region import Region, centered_target, interval_cover, merge_intervals, orthogonal_basis, overlap, project
from query_region_replay import menu_witnesses, summarize_menu


class QueryRegionTest(unittest.TestCase):
    def test_increment_matches_joint_pseudoinverse(self):
        rng = np.random.default_rng(222)
        x, y, m = (rng.normal(size=(24, k)) for k in (5, 4, 3))
        x -= x.mean(axis=0)
        y -= y.mean(axis=0)
        _, m = centered_target(m, np.ones(m.shape, dtype=bool))
        old = orthogonal_basis(np.column_stack((x, x[:, 0])))
        e = orthogonal_basis(y - project(old, y))
        combined = np.column_stack((x, y))
        expected = combined @ (np.linalg.pinv(combined) @ m)
        np.testing.assert_allclose(project(old, m) + project(e, m), expected, atol=1e-12)
        np.testing.assert_allclose(project(old, m) + project(e[:, :0], m), project(old, m))
        rotate, _ = np.linalg.qr(rng.normal(size=(5, 5)))
        change = np.diag([1., 2., 3., 4., 5.]) @ rotate
        np.testing.assert_allclose(project(orthogonal_basis(x @ change), m), project(old, m), atol=1e-12)

    def test_mask_is_not_a_match_and_negative_mass_is_excess(self):
        raw = np.array([[1., 123.], [-2., 1.], [2., 1.]])
        mask = np.array([[True, False], [True, True], [True, True]])
        mean, centered = centered_target(raw, mask)
        np.testing.assert_allclose(mean, [1. / 3, 1.])
        self.assertEqual(centered[0, 1], 0.)
        region = Region(raw, mask, np.ones(2), np.ones(2))
        m, h = overlap(region, raw)
        np.testing.assert_array_equal(h, [[1, 0], [0, 1], [1, 1]])
        np.testing.assert_allclose(m["coverage"], [.5, .5, 1.])
        np.testing.assert_allclose(m["iou"], [.5, .25, 2. / 3.])
        np.testing.assert_allclose(m["excess"], [0, 2, 1])
        self.assertNotEqual(m["iou"][1], m["axisIoU"][1])

    def test_signed_center_and_missing(self):
        x = np.array([[-2.], [-1.5], [2.]])
        region = Region(x, np.array([[False], [True], [True]]), np.array([-2.]), np.ones(1), location=True)
        measured, _ = overlap(region, x)
        np.testing.assert_allclose(measured["coverage"], [0, .5, 0])

    def test_duplicate_and_complementary_coverage_under_budget(self):
        hit = np.array([[1., 0.], [1., 0.], [0., 1.], [0., .5]])
        ids = np.arange(len(hit))
        chosen = choose_bundle(hit, ids, np.full(len(hit), 5), limit=4, budget=10, weights=np.array([.5, .5]))
        np.testing.assert_array_equal(chosen, [0, 2])
        exact = interval_cover([(0., .5), (.5, 1.), (0., .5)], (0., 1.))
        self.assertEqual(exact, 1.)
        self.assertEqual(merge_intervals([(0., .5), (.8, .9)]), [(0., .5), (.8, .9)])
        self.assertGreater(exact, max(.5, .5))  # Same-cell maximum loses complementary halves.

    def test_unavailable_region_does_not_supply_tie_order_witnesses(self):
        coverage = np.arange(24, dtype=float)
        gold = (coverage == 23)[:, None]
        witnesses = menu_witnesses({"terms": {"coverage": coverage}}, np.arange(24), gold)
        self.assertNotIn(frozenset({"time"}), witnesses)
        result = summarize_menu([("demo", 1, witnesses)])
        by_group = {tuple(r["groups"]): r["unionLabels"] for r in result["menus"]}
        self.assertEqual(by_group[("time",)], 0)
        self.assertEqual(by_group[("terms", "time")], 1)
        self.assertEqual(result["zeroLossTaskRank"], 1)


if __name__ == "__main__":
    unittest.main()
