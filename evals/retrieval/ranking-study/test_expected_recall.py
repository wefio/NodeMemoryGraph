"""Unit tests verifying algebraic, submodular, small-alpha, and budget properties of expected_recall."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from expected_recall import (
    exact_expected_recall,
    select_expected_recall,
    select_expected_recall_budgeted,
)


class ExpectedRecallTests(unittest.TestCase):
    def test_incremental_matches_direct_product_and_strict_submodularity(self) -> None:
        rng = np.random.default_rng(777)
        a_mat = rng.uniform(0.0, 0.9, size=(50, 12))
        p_vec = rng.dirichlet(np.ones(12))

        for alpha in (0.1, 0.5, 1.0):
            out = select_expected_recall(a_mat, p_vec, 20, alpha=alpha, track_memory=True)
            prev = 0.0
            for step in range(20):
                cur = exact_expected_recall(a_mat, p_vec, out["selected"][: step + 1], alpha=alpha)
                self.assertAlmostEqual(cur - prev, out["gains"][step], places=12)
                self.assertGreaterEqual(out["gains"][step], -1e-12)
                if step > 0:
                    # Strictly decreasing greedy marginal gains under submodular maximization
                    self.assertLessEqual(out["gains"][step], out["gains"][step - 1] + 1e-12)
                prev = cur
            self.assertGreater(out["peakBytes"], 0)

        # Explicit subset diminishing returns: F(A + {e}) - F(A) >= F(B + {e}) - F(B) for A subset B
        sub_a = [0, 2, 4]
        sub_b = [0, 2, 4, 6, 8]
        elem = 11
        g_a = exact_expected_recall(a_mat, p_vec, sub_a + [elem]) - exact_expected_recall(a_mat, p_vec, sub_a)
        g_b = exact_expected_recall(a_mat, p_vec, sub_b + [elem]) - exact_expected_recall(a_mat, p_vec, sub_b)
        self.assertGreaterEqual(g_a + 1e-12, g_b)

    def test_small_alpha_limit_converges_to_linear_expected_utility(self) -> None:
        rng = np.random.default_rng(888)
        a_mat = rng.uniform(0.0, 1.0, size=(35, 8))
        p_vec = rng.dirichlet(np.ones(8))

        alpha = 1e-6
        out = select_expected_recall(a_mat, p_vec, 15, alpha=alpha)
        lin_utility = a_mat @ p_vec
        expected_order = np.argsort(-lin_utility, kind="stable")[:15]
        np.testing.assert_array_equal(out["selected"], expected_order)
        f_val = exact_expected_recall(a_mat, p_vec, out["selected"], alpha=alpha)
        self.assertAlmostEqual(f_val / alpha, float(lin_utility[out["selected"]].sum()), places=4)

    def test_duplicate_zero_gain_after_perfect_cover(self) -> None:
        p_vec = np.array([0.7, 0.3], dtype=np.float64)
        a_mat = np.array(
            [
                [1.0, 0.0],  # item 0 covers need 0 completely
                [1.0, 0.0],  # exact duplicate of item 0
                [0.0, 0.8],  # item 2 covers need 1
            ],
            dtype=np.float64,
        )
        out = select_expected_recall(a_mat, p_vec, 3, alpha=1.0)
        np.testing.assert_array_equal(out["selected"], np.array([0, 2, 1]))
        self.assertAlmostEqual(out["gains"][0], 0.7, places=12)
        self.assertAlmostEqual(out["gains"][1], 0.24, places=12)
        self.assertAlmostEqual(out["gains"][2], 0.0, places=12)

    def test_budget_stop_vs_backfill(self) -> None:
        rng = np.random.default_rng(999)
        a_mat = rng.uniform(0.0, 1.0, size=(40, 10))
        p_vec = rng.dirichlet(np.ones(10))
        r_fb = a_mat @ p_vec
        sizes = rng.integers(200, 420, size=40)

        out_stop = select_expected_recall_budgeted(a_mat, p_vec, r_fb, sizes, 4096, mode="rubber_band", lam=0.8, backfill=False)
        out_back = select_expected_recall_budgeted(a_mat, p_vec, r_fb, sizes, 4096, mode="rubber_band", lam=0.8, backfill=True)
        self.assertLessEqual(out_stop["usedChars"], 4096)
        self.assertLessEqual(out_back["usedChars"], 4096)
        self.assertGreaterEqual(len(out_back["chosen"]), len(out_stop["chosen"]))


if __name__ == "__main__":
    unittest.main()
