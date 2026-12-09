"""Unit tests verifying algebraic, numerical, submodularity, invariance, and complexity properties of set_volume_dpp."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from adaptive_qkv import Novelty, scale_columns
from set_volume_dpp import (
    OrthogonalResidualOperator,
    adaptive_gamma_from_dispersion,
    exact_raw_dpp_logdet,
    exact_reg_logdet,
    exact_sep_logdet,
    map_relevance,
    select_mmr,
    select_raw_dpp,
    select_reg_logdet_budgeted,
    select_reg_logdet_chol,
    select_reg_logdet_sm,
    select_sep_rel_div,
    set_geometry_stats,
    transform_space,
)


class SetVolumeDppTests(unittest.TestCase):
    def test_sm_chol_and_exact_slogdet_equivalence(self) -> None:
        rng = np.random.default_rng(2026)
        raw = rng.normal(size=(80, 32))
        z = transform_space(raw, "unit_norm")
        r = map_relevance(rng.normal(size=80), "exp_temp", temp=1.0)

        out_sm = select_reg_logdet_sm(z, r, 20, track_memory=True)
        out_ch = select_reg_logdet_chol(z, r, 20, track_memory=True)

        np.testing.assert_array_equal(out_sm["selected"], out_ch["selected"])
        np.testing.assert_allclose(out_sm["gains"], out_ch["gains"], atol=1e-11)

        # Verify step-by-step against direct slogdet computation
        cum = 0.0
        chosen: list[int] = []
        for step, idx in enumerate(out_sm["selected"]):
            chosen.append(int(idx))
            exact = exact_reg_logdet(z, r, chosen)
            self.assertAlmostEqual(exact - cum, out_sm["gains"][step], places=10)
            cum = exact
        self.assertGreater(out_sm["peakBytes"], 0)

    def test_reg_logdet_monotone_submodular_vs_raw_dpp_nonmonotone(self) -> None:
        # 1. Verify monotonicity & diminishing returns of F_reg on correlated candidate sets
        rng = np.random.default_rng(7)
        z = transform_space(rng.normal(size=(30, 12)), "unit_norm")
        r = map_relevance(rng.normal(size=30), "exp_temp", temp=0.7)

        a = [0, 1, 2]
        b = [0, 1, 2, 3, 4]  # A subset of B
        elem = 7
        gain_a = exact_reg_logdet(z, r, a + [elem]) - exact_reg_logdet(z, r, a)
        gain_b = exact_reg_logdet(z, r, b + [elem]) - exact_reg_logdet(z, r, b)
        self.assertGreaterEqual(gain_a, -1e-12)
        self.assertGreaterEqual(gain_b, -1e-12)
        self.assertGreaterEqual(gain_a + 1e-11, gain_b)

        # 2. Construct explicit counterexample where raw DPP F(S) = log det(L_S) DECREASES on unit vectors
        # For two nearly collinear unit vectors with r_i = 1, det(L_S) = 1 - rho^2 < 1 => log det < 0.
        z_counter = np.array([[1.0, 0.0], [0.99, np.sqrt(1.0 - 0.99 ** 2)]], dtype=np.float64)
        r_counter = np.array([1.0, 1.0], dtype=np.float64)
        f1 = exact_raw_dpp_logdet(z_counter, r_counter, [0])
        f2 = exact_raw_dpp_logdet(z_counter, r_counter, [0, 1])
        self.assertAlmostEqual(f1, 0.0, places=12)
        self.assertLess(f2, -2.0)  # Strictly negative marginal gain violates monotonicity!

    def test_sep_rel_div_woodbury_matches_exact_slogdet(self) -> None:
        rng = np.random.default_rng(19)
        z = transform_space(rng.normal(size=(40, 16)), "unit_norm")
        r = map_relevance(rng.normal(size=40), "min_max_01")
        out = select_sep_rel_div(z, r, 15, theta=0.5, eps=1e-3, stop_on_nonpos=False)

        prev = 0.0
        for step in range(len(out["selected"])):
            cur = exact_sep_logdet(z, r, out["selected"][: step + 1], theta=0.5, eps=1e-3)
            self.assertAlmostEqual(cur - prev, out["gains"][step], places=10)
            prev = cur

    def test_unified_operator_parity_with_novelty_on_property_axis(self) -> None:
        rng = np.random.default_rng(33)
        base = rng.normal(size=(50, 20))
        extra = np.column_stack((base[:, :3], rng.normal(size=(50, 5)), 2.0 * base[:, 0] - base[:, 1]))

        nov = Novelty(base)
        op = OrthogonalResidualOperator.from_property_matrix(base)
        np.testing.assert_allclose(np.abs(op.basis), np.abs(nov.q), atol=1e-12)

        kept_nov, ratios_nov = nov.add(extra)
        kept_op, ratios_op = op.add_property_columns(extra)
        np.testing.assert_allclose(ratios_op, ratios_nov, atol=1e-12)
        np.testing.assert_allclose(kept_op, kept_nov, atol=1e-12)

    def test_duplicates_zero_vectors_low_rank_and_orthogonal_invariance(self) -> None:
        rng = np.random.default_rng(91)
        x = rng.normal(size=(24, 6))
        x_aug = np.vstack((x, x[:3], np.zeros((2, 6))))  # exact duplicates + exact zeros
        r = np.linspace(0.5, 2.0, len(x_aug))

        # Raw DPP must terminate cleanly without NaNs or Inf when rank <= 6 is exhausted
        dpp_out = select_raw_dpp(x_aug, r, 20, backfill=False)
        self.assertTrue(dpp_out["singularStopped"])
        self.assertLessEqual(len(dpp_out["selected"]), 6)
        self.assertGreater(exact_raw_dpp_logdet(x_aug, r, dpp_out["selected"]), float("-inf"))

        # Regularized log-det remains strictly finite even on duplicate + zero rows
        sm_out = select_reg_logdet_sm(x_aug, r, 15)
        self.assertEqual(len(sm_out["selected"]), 15)
        self.assertTrue(np.all(np.isfinite(sm_out["gains"])))

        # Orthogonal rotation invariance Q on coordinate axis
        q_rot, _ = np.linalg.qr(rng.normal(size=(6, 6)))
        x_rot = x_aug @ q_rot
        sm_rot = select_reg_logdet_sm(x_rot, r, 15)
        np.testing.assert_array_equal(sm_out["selected"], sm_rot["selected"])
        np.testing.assert_allclose(sm_out["gains"], sm_rot["gains"], atol=1e-11)

        stats = set_geometry_stats(x_aug, r, sm_out["selected"])
        self.assertLessEqual(stats["effRank"], 6.0 + 1e-6)

    def test_budget_stop_vs_backfill_and_mmr_stability(self) -> None:
        rng = np.random.default_rng(108)
        z = transform_space(rng.normal(size=(35, 10)), "unit_norm")
        r = map_relevance(rng.normal(size=35), "softplus")
        sizes = rng.integers(180, 420, size=35)

        out_stop = select_reg_logdet_budgeted(z, r, sizes, 4096, mode="rubber_band", lam=1.2, backfill=False)
        out_back = select_reg_logdet_budgeted(z, r, sizes, 4096, mode="rubber_band", lam=1.2, backfill=True)
        self.assertLessEqual(out_stop["usedChars"], 4096)
        self.assertLessEqual(out_back["usedChars"], 4096)
        self.assertGreaterEqual(len(out_back["chosen"]), len(out_stop["chosen"]))

        mmr_out = select_mmr(z, r, 20, theta=0.65)
        self.assertEqual(len(np.unique(mmr_out["order"])), 35)

    def test_gamma_continuous_transition_and_small_gamma_limit(self) -> None:
        rng = np.random.default_rng(314)
        z = transform_space(rng.normal(size=(40, 12)), "unit_norm")
        r = map_relevance(rng.normal(size=40), "min_max_01") + 0.05

        # 1. Exact equivalence across SM, Cholesky, and slogdet for any gamma > 0
        for g in (1e-4, 0.05, 1.0, 10.0):
            out_sm = select_reg_logdet_sm(z, r, 15, gamma=g)
            out_ch = select_reg_logdet_chol(z, r, 15, gamma=g)
            np.testing.assert_array_equal(out_sm["selected"], out_ch["selected"])
            np.testing.assert_allclose(out_sm["gains"], out_ch["gains"], atol=1e-11)
            self.assertAlmostEqual(float(np.sum(out_sm["gains"])), exact_reg_logdet(z, r, out_sm["selected"], gamma=g), places=10)

        # 2. Small gamma limit: order matches pure relevance r^2 ||z||^2 == r^2, and F_gamma / gamma -> sum r^2
        tiny = select_reg_logdet_sm(z, r, 20, gamma=1e-6)
        rel_order = np.argsort(-r, kind="stable")[:20]
        np.testing.assert_array_equal(tiny["selected"], rel_order)
        f_tiny = exact_reg_logdet(z, r, tiny["selected"], gamma=1e-6)
        self.assertAlmostEqual(f_tiny / 1e-6, float(np.sum((r[tiny["selected"]]) ** 2)), places=3)

        # 3. Effective rank / diversity increases and cosine decreases smoothly as gamma grows
        st_small = set_geometry_stats(z, r, select_reg_logdet_sm(z, r, 15, gamma=1e-4)["selected"], gamma=1e-4)
        st_large = set_geometry_stats(z, r, select_reg_logdet_sm(z, r, 15, gamma=10.0)["selected"], gamma=10.0)
        self.assertGreaterEqual(st_large["effRank"], st_small["effRank"] - 1e-6)
        self.assertLessEqual(st_large["meanCos"], st_small["meanCos"] + 1e-6)

        g_ad = adaptive_gamma_from_dispersion(z, r, top_k=15, gamma_min=0.01, gamma_max=0.50)
        self.assertGreaterEqual(g_ad, 0.01)
        self.assertLessEqual(g_ad, 0.50)


if __name__ == "__main__":
    unittest.main()
