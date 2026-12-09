"""Regression contracts for PR #223 review corrections."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "ranking-study"))

from prod_anchors import paired_bootstrap_ci
from enhancement_operators import select_set_budgeted_policy
from incremental_space import solve_additive_coverage_mip, prod_driven_illumination_and_k_modes
from prod_enhancement_experiments import _k_expand_oed_interaction_orders
from goal_oed import build_pooled_target_factors


class PR223ReviewContracts(unittest.TestCase):
    def test_micro_bootstrap_resamples_hits_and_denominators_together(self):
        hits = np.array([1.0, 0.0, 0.0])
        gold = np.array([1.0, 9.0, 1.0])
        out = paired_bootstrap_ci(hits, gold, n_boot=1000, seed=13)
        rng = np.random.default_rng(13)
        idx = rng.integers(0, 3, size=(1000, 3))
        expected = (hits[idx].sum(axis=1) / gold[idx].sum(axis=1))
        self.assertAlmostEqual(out["mean"], 1.0 / 11.0)
        self.assertAlmostEqual(out["ciLow"], float(np.percentile(expected, 2.5)))
        self.assertAlmostEqual(out["ciHigh"], float(np.percentile(expected, 97.5)))

    def test_pooled_ray_is_one_column(self):
        z = np.array([[1., 0.], [0., 1.], [-1., 0.], [0., -1.]])
        class State:
            scores = np.array([[1., 0.], [0., 1.], [-1., 0.], [0., -1.]])
            hits = np.ones((4, 2))
        result = build_pooled_target_factors(z, State(), np.array([1., 1., 1., 1.]), np.ones(4))
        self.assertEqual(result["u_q"].shape, (2, 1))
        self.assertEqual(result["wqEffRank"], 1.0)

    def test_backfill_obeys_limit(self):
        scores = np.arange(30, 0, -1, dtype=float)
        sizes = np.ones(30, dtype=int)
        chosen = select_set_budgeted_policy(scores, sizes, 30, mode="rubber_band", lam=100., backfill=True, limit=5)
        self.assertLessEqual(len(chosen), 5)

    def test_interaction_cells_share_fixed_oed_space_and_relevance_definition(self):
        n = 12
        scores = np.linspace(3., -2., n)
        delta = np.sin(np.arange(n))
        z = np.column_stack([np.sin(np.arange(n)), np.cos(np.arange(n))])
        u_q = np.array([[1.], [0.]])
        tie = np.arange(n)
        fallback = np.arange(n)
        x, y, xy = _k_expand_oed_interaction_orders(scores, delta, z, u_q, 5, tie, fallback)
        np.testing.assert_array_equal(x, np.lexsort((tie, -(scores + delta))))
        r_orig = __import__("set_volume_dpp").map_relevance(scores, "exp_temp", 1.0)
        r_k = __import__("set_volume_dpp").map_relevance(scores + delta, "exp_temp", 1.0)
        y_expected = __import__("goal_oed").select_oed(z, r_orig, 5, criterion="Goal", u_q=u_q, gamma=0.25, fallback_order=fallback)["order"]
        xy_expected = __import__("goal_oed").select_oed(z, r_k, 5, criterion="Goal", u_q=u_q, gamma=0.25, fallback_order=fallback)["order"]
        np.testing.assert_array_equal(y, y_expected)
        np.testing.assert_array_equal(xy, xy_expected)
        self.assertEqual(z.shape[0], n)

    def test_random_k_uses_unselected_provider_columns_with_exact_budget(self):
        n, d, extra = 8, 67, 6
        rng = np.random.default_rng(333)
        vals = rng.normal(size=(n, d))
        added = rng.normal(size=(n, extra))
        expanded = np.column_stack([vals, added])
        e_cols = added[:, :2]
        class State:
            scores = rng.normal(size=(n, 2))
            hits = np.ones((n, 2))
        out = prod_driven_illumination_and_k_modes(
            np.arange(n, dtype=float), vals, expanded, e_cols, State(), np.arange(n, dtype=float),
            np.array([0, 1]), np.arange(n), np.ones(d), expansion_providers=[0, 1],
            provider_columns=[2, 2, 2], seed=33,
        )
        random_cols = out["expand/random_K_column_indices"]
        adaptive_cols = np.array([0, 1])
        self.assertEqual(len(random_cols), e_cols.shape[1])
        self.assertTrue(np.all(random_cols >= 4))
        self.assertFalse(np.array_equal(random_cols, adaptive_cols))
        self.assertEqual(out["expand/random_K_adaptive_columns"], e_cols.shape[1])
        self.assertGreater(float(np.linalg.norm(out["expand/random_K"] - out["expand/adaptive_K"])), 1e-9)
        out_again = prod_driven_illumination_and_k_modes(
            np.arange(n, dtype=float), vals, expanded, e_cols, State(), np.arange(n, dtype=float),
            np.array([0, 1]), np.arange(n), np.ones(d), expansion_providers=[0, 1],
            provider_columns=[2, 2, 2], seed=33,
        )
        np.testing.assert_array_equal(random_cols, out_again["expand/random_K_column_indices"])
        np.testing.assert_array_equal(out["expand/random_K_provider_indices"], out_again["expand/random_K_provider_indices"])

    def test_mip_keeps_reachable_gold_outside_top250(self):
        n = 260
        base = np.zeros(n)
        base[:250] = np.linspace(2., 1., 250)
        x = np.zeros((n, 1))
        x[-1, 0] = 1.
        cover = np.zeros((n, 1), dtype=bool)
        cover[-1, 0] = True
        result = solve_additive_coverage_mip(base, x, cover, k=1, w_bound=5., time_limit=5.)
        self.assertEqual(result["coverage"], 1)


if __name__ == "__main__":
    unittest.main()
