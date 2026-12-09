"""Unit tests verifying algebraic, Sherman-Morrison equivalence, invariance, and budget bounds for goal_oed."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from goal_oed import exact_a_opt, exact_c_opt, exact_goal_oed, select_oed, select_oed_budgeted
from set_volume_dpp import map_relevance, transform_space


class GoalOedTests(unittest.TestCase):
    def test_sherman_morrison_matches_exact_matrix_inv_for_A_C_and_Goal(self) -> None:
        rng = np.random.default_rng(77)
        z = transform_space(rng.normal(size=(60, 18)), "unit_norm")
        r = map_relevance(rng.normal(size=60), "min_max_01") + 0.1
        d = z.shape[1]
        u_q = rng.normal(size=(d, 4))
        c_vec = rng.normal(size=d)
        c_vec /= np.linalg.norm(c_vec)
        gamma = 0.25

        # 1. A-optimal exact match
        out_a = select_oed(z, r, 15, "A", gamma=gamma, track_memory=True)
        prev = 0.0
        for step in range(15):
            cur = exact_a_opt(z, r, out_a["selected"][: step + 1], gamma=gamma)
            self.assertAlmostEqual(cur - prev, out_a["gains"][step], places=10)
            prev = cur
        self.assertGreater(out_a["peakBytes"], 0)

        # 2. C-optimal exact match
        out_c = select_oed(z, r, 15, "C", gamma=gamma, c_vec=c_vec)
        prev = 0.0
        for step in range(15):
            cur = exact_c_opt(z, r, out_c["selected"][: step + 1], c_vec, gamma=gamma)
            self.assertAlmostEqual(cur - prev, out_c["gains"][step], places=10)
            prev = cur

        # 3. Goal-OED exact match
        out_g = select_oed(z, r, 15, "Goal", gamma=gamma, u_q=u_q)
        prev = 0.0
        for step in range(15):
            cur = exact_goal_oed(z, r, out_g["selected"][: step + 1], u_q, gamma=gamma)
            self.assertAlmostEqual(cur - prev, out_g["gains"][step], places=10)
            prev = cur

    def test_goal_reduces_identically_to_A_and_C(self) -> None:
        rng = np.random.default_rng(99)
        z = transform_space(rng.normal(size=(45, 14)), "unit_norm")
        r = map_relevance(rng.normal(size=45), "exp_temp", temp=1.0)
        d = z.shape[1]
        c_vec = rng.normal(size=d)
        c_vec /= np.linalg.norm(c_vec)

        out_a = select_oed(z, r, 15, "A", gamma=0.5)
        out_gi = select_oed(z, r, 15, "Goal", gamma=0.5, u_q=np.eye(d))
        np.testing.assert_array_equal(out_a["selected"], out_gi["selected"])
        np.testing.assert_allclose(out_a["gains"], out_gi["gains"], atol=1e-11)

        out_c = select_oed(z, r, 15, "C", gamma=0.5, c_vec=c_vec)
        out_gc = select_oed(z, r, 15, "Goal", gamma=0.5, u_q=c_vec[:, None])
        np.testing.assert_array_equal(out_c["selected"], out_gc["selected"])
        np.testing.assert_allclose(out_c["gains"], out_gc["gains"], atol=1e-11)

    def test_orthogonal_rotation_invariance_and_monotonicity(self) -> None:
        rng = np.random.default_rng(123)
        z = transform_space(rng.normal(size=(40, 10)), "unit_norm")
        r = map_relevance(rng.normal(size=40), "softplus")
        u_q = rng.normal(size=(10, 3))
        q_rot, _ = np.linalg.qr(rng.normal(size=(10, 10)))

        out1 = select_oed(z, r, 12, "Goal", gamma=0.25, u_q=u_q)
        out2 = select_oed(z @ q_rot, r, 12, "Goal", gamma=0.25, u_q=q_rot.T @ u_q)
        np.testing.assert_array_equal(out1["selected"], out2["selected"])
        np.testing.assert_allclose(out1["gains"], out2["gains"], atol=1e-11)

        for crit in ("D", "A", "E_full", "E_sub", "C", "Goal"):
            res = select_oed(z, r, 12, crit, gamma=0.25, u_q=u_q, c_vec=u_q[:, 0])
            self.assertTrue(np.all(res["gains"] >= -1e-12))

    def test_budgeted_oed_stop_vs_backfill(self) -> None:
        rng = np.random.default_rng(404)
        z = transform_space(rng.normal(size=(35, 12)), "unit_norm")
        r = map_relevance(rng.normal(size=35), "min_max_01") + 0.05
        u_q = rng.normal(size=(12, 3))
        sizes = rng.integers(200, 450, size=35)

        out_stop = select_oed_budgeted(z, r, sizes, 4096, "Goal", gamma=0.25, u_q=u_q, mode="rubber_band", lam=0.8, backfill=False)
        out_back = select_oed_budgeted(z, r, sizes, 4096, "Goal", gamma=0.25, u_q=u_q, mode="rubber_band", lam=0.8, backfill=True)
        self.assertLessEqual(out_stop["usedChars"], 4096)
        self.assertLessEqual(out_back["usedChars"], 4096)
        self.assertGreaterEqual(len(out_back["chosen"]), len(out_stop["chosen"]))


if __name__ == "__main__":
    unittest.main()
