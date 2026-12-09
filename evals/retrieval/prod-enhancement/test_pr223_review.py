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
from incremental_space import solve_additive_coverage_mip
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
