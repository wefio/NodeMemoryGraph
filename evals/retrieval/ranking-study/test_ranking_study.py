"""Unit tests for PR #222 ranking-function study operators and mathematical invariants."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import rank_descending
from pooling_and_tidf import active_unit_columns, cov_dedup_weights, pool_statistics
from property_factorization import classify_69_directions
from residual_budget_selection import (
    batch_tensor_budget_selection,
    budgeted_residual_selection,
    dynamic_residual_order,
    potential_value,
    solve_unsupervised_mip_selection,
)
from weight_regions import lp_chebyshev_margin


class RankingStudyTests(unittest.TestCase):
    """Verify operator contracts, invariances, budget bounds, and solvers."""

    def test_factorization_covers_all_69_directions(self) -> None:
        info = classify_69_directions()
        self.assertEqual(info["directions69RoleCounts"]["reduce_eval"], 69)
        self.assertEqual(info["generated216RoleCounts"]["total"], 216)
        self.assertTrue(info["sampleFactorizations"]["past8"]["relation_match"])
        self.assertTrue(info["sampleFactorizations"]["past8"]["address_only"])

    def test_zero_channel_and_permutation_invariance(self) -> None:
        rng = np.random.default_rng(7)
        mat = rng.uniform(0.0, 2.0, size=(30, 8))
        u0, z0, act0 = active_unit_columns(mat)
        self.assertTrue(np.all(act0))
        w0 = np.log((len(u0) + 1.0) / (u0.sum(axis=0) + 1.0))
        s0 = z0 @ cov_dedup_weights(z0, w0, ridge=0.25)

        mat_zero = np.column_stack((mat, np.zeros((30, 4))))
        uz, zz, actz = active_unit_columns(mat_zero)
        self.assertEqual(int(actz.sum()), 8)
        wz = np.log((len(uz) + 1.0) / (uz.sum(axis=0) + 1.0))
        sz = zz @ cov_dedup_weights(zz, wz, ridge=0.25)
        self.assertLess(float(np.max(np.abs(s0 - sz))), 1e-12)

        perm = rng.permutation(8)
        up, zp, _ = active_unit_columns(mat[:, perm])
        wp = np.log((len(up) + 1.0) / (up.sum(axis=0) + 1.0))
        sp = zp @ cov_dedup_weights(zp, wp, ridge=0.25)
        self.assertLess(float(np.max(np.abs(s0 - sp))), 1e-12)

    def test_duplicate_channel_inflation_vs_cov_dedup(self) -> None:
        rng = np.random.default_rng(11)
        x = rng.normal(size=(40, 4))
        _, z0, _ = active_unit_columns(x)
        w0 = np.ones(4)
        s_base_naive = z0 @ w0
        s_base_dedup = z0 @ cov_dedup_weights(z0, w0, ridge=1e-4)

        x_dup = np.column_stack((x, np.tile(x[:, [0]], (1, 6))))
        _, zd, _ = active_unit_columns(x_dup)
        wd = np.ones(10)
        corr_naive = float(np.corrcoef(s_base_naive, zd @ wd)[0, 1])
        corr_dedup = float(np.corrcoef(s_base_dedup, zd @ cov_dedup_weights(zd, wd, ridge=1e-4))[0, 1])
        self.assertGreater(corr_dedup, 0.999)
        self.assertGreater(corr_dedup, corr_naive + 0.05)

    def test_global_shift_df_invariance(self) -> None:
        rng = np.random.default_rng(19)
        mat = rng.uniform(0.0, 1.0, size=(25, 3))
        rolled = np.roll(mat, shift=5, axis=0)
        s_orig = pool_statistics(mat, mat)
        s_roll = pool_statistics(rolled, rolled)
        self.assertTrue(np.allclose(s_orig["dfDiscrete"], s_roll["dfDiscrete"]))
        self.assertTrue(np.allclose(s_orig["dfCont"], s_roll["dfCont"]))

    def test_chebyshev_margin_convexity_and_positive_scaling(self) -> None:
        x = np.array([[2.0, 1.0], [1.5, 2.0], [0.2, 0.3], [0.1, 0.1]])
        margin, w = lp_chebyshev_margin(x, np.array([0, 1]), np.array([2, 3]), lower=-1.0)
        self.assertIsNotNone(w)
        self.assertGreater(margin, 0.5)
        # Positive diagonal scaling preserves unconstrained pairwise order
        scaled = x * np.array([[5.0, 0.2]])
        w_scaled = w / np.array([5.0, 0.2])
        self.assertTrue(np.array_equal(rank_descending(x @ w), rank_descending(scaled @ w_scaled)))

    def test_rubber_band_potentials_monotone_and_bounded(self) -> None:
        for kind in ("linear", "quadratic", "log_barrier", "piecewise_linear"):
            vals = potential_value(kind, np.array([0.0, 0.5, 0.9, 1.0]))
            self.assertTrue(np.all(np.isfinite(vals)))
            self.assertTrue(np.all(np.diff(vals) >= 0.0))
        # Convex increments strictly increase for quadratic, log_barrier, and piecewise_linear near end
        for kind in ("quadratic", "log_barrier", "piecewise_linear"):
            inc_low = potential_value(kind, 0.2) - potential_value(kind, 0.1)
            inc_high = potential_value(kind, 0.9) - potential_value(kind, 0.8)
            self.assertGreater(inc_high, inc_low)

    def test_dynamic_residual_and_mip_vs_greedy_budget(self) -> None:
        base = np.array([5.0, 4.9, 1.0, 0.5])
        # Candidates 0 and 1 are duplicates covering term 0; candidate 2 uniquely covers rare term 1!
        cov = np.array([[1.0, 0.0], [1.0, 0.0], [0.0, 1.0], [0.0, 0.0]])
        q_w = np.array([0.2, 0.8])
        sizes = np.array([600, 600, 600, 600])
        adj = np.zeros((4, 4))
        jac = np.array([[0.0, 1.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0]])

        ord_dyn = dynamic_residual_order(base, cov, q_w, adj, jac, limit=4, beta_res=0.8, beta_red=0.5)
        # First pick should be 0 (or 2), and second should diversify away from duplicate 1!
        self.assertIn(2, ord_dyn[:2])

        b_norm = (base - base.min()) / (base.max() - base.min())
        sel_mip, obj_mip = solve_unsupervised_mip_selection(b_norm, cov, q_w, sizes.astype(float), 1200, beta_res=0.5, lam=0.2)
        sel_gre = budgeted_residual_selection(b_norm, cov, q_w, sizes, jac, 1200, potential_kind="linear", lam=0.2, alpha_sat=1.0, beta_res=0.5, beta_red=0.0)
        sel_bat = batch_tensor_budget_selection(b_norm, cov, q_w, sizes, 1200, beta_res=0.5, lam=0.2)
        self.assertLessEqual(int(sizes[sel_mip].sum()), 1200)
        self.assertLessEqual(int(sizes[sel_gre].sum()), 1200)
        self.assertLessEqual(int(sizes[sel_bat].sum()), 1200)
        y_gre = np.minimum(1.0, cov[sel_gre].sum(axis=0))
        obj_gre = float((b_norm[sel_gre] - 0.2 * (sizes[sel_gre] / 1200)).sum() + 0.5 * (q_w @ y_gre))
        self.assertGreaterEqual(obj_mip + 1e-6, obj_gre)


if __name__ == "__main__":
    unittest.main()
