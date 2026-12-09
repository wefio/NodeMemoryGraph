"""Unit tests for PR #222 Round 3 common + residual directions and rubber-band ablations."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np
from scipy.sparse import csr_matrix

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from residual_directions import (
    DIM_81,
    ablate_rubber_band,
    aggregate_multi_direction_scores,
    build_label_free_common_directions,
    build_unified_81,
    generate_pooled_directions,
    score_multi_directions,
    select_multi_direction_dynamic,
)


class ResidualDirectionTests(unittest.TestCase):
    """Verify 81-D decomposition, zero-gap property map, permutation invariance, and rubber-band budget."""

    def _make_inputs(self, seed: int = 123):
        rng = np.random.default_rng(seed)
        n = 12
        values58 = rng.uniform(0.0, 1.0, size=(n, 58))
        r_core = rng.uniform(0.0, 1.0, size=(n, 23))
        m_std = rng.normal(size=(n, 4, 4))
        m_mask = np.ones((n, 4, 4), dtype=np.float64)
        q_std = rng.normal(size=(1, 4, 4))
        q_mask = np.ones((1, 4, 4), dtype=np.float64)
        curves = np.ones((26, 5), dtype=np.float64)
        turn = csr_matrix(np.eye(n, dtype=np.float64))
        rel = {
            "r_core": r_core,
            "m_std_4x4": m_std,
            "m_mask": m_mask,
            "q_std_4x4": q_std,
            "q_mask": q_mask,
        }
        return values58, rel, curves, turn

    def test_unified_81_inactive_zeroing_and_common_directions(self) -> None:
        values58, rel, curves, _ = self._make_inputs()
        values58[:, 17] = 3.5  # Constant inactive channel
        us = build_unified_81(values58, rel)
        self.assertEqual(us.u81.shape, (12, DIM_81))
        self.assertFalse(us.active[17])
        self.assertTrue(np.all(us.u81[:, 17] == 0.0))

        commons = build_label_free_common_directions(us, curves)
        for name, vec in commons.items():
            self.assertEqual(vec.shape, (DIM_81,), name)
            self.assertEqual(vec[17], 0.0, name)
            self.assertAlmostEqual(float(np.linalg.norm(vec)), 1.0, places=6, msg=name)

    def test_zero_mask_property_gap_zeroes_b3_projection(self) -> None:
        values58, rel, curves, turn = self._make_inputs()
        rel["q_mask"][:] = 0.0  # All query properties masked off -> delta_M must be strictly zero
        us = build_unified_81(values58, rel)
        commons = build_label_free_common_directions(us, curves)
        pooled = generate_pooled_directions(us, turn, commons["A_tidf"])
        self.assertTrue(np.allclose(pooled["delta_m_pa"], 0.0))
        self.assertTrue(np.allclose(pooled["b_second_pass"][2], 0.0))

    def test_candidate_permutation_invariance_end_to_end(self) -> None:
        values58, rel, curves, turn = self._make_inputs(seed=7)
        perm = np.random.default_rng(99).permutation(len(values58))

        us0 = build_unified_81(values58, rel)
        c0 = build_label_free_common_directions(us0, curves)
        p0 = generate_pooled_directions(us0, turn, c0["A_tidf"])
        s0, _ = score_multi_directions(us0.u81, c0["A_tidf"], p0["b_second_pass"], gamma=0.5)

        rel_p = {
            "r_core": rel["r_core"][perm],
            "m_std_4x4": rel["m_std_4x4"][perm],
            "m_mask": rel["m_mask"][perm],
            "q_std_4x4": rel["q_std_4x4"],
            "q_mask": rel["q_mask"],
        }
        turn_p = turn[np.ix_(perm, perm)]
        us1 = build_unified_81(values58[perm], rel_p)
        c1 = build_label_free_common_directions(us1, curves)
        p1 = generate_pooled_directions(us1, turn_p, c1["A_tidf"])
        s1, _ = score_multi_directions(us1.u81, c1["A_tidf"], p1["b_second_pass"], gamma=0.5)

        self.assertTrue(np.allclose(s0[perm], s1, atol=1e-10))

    def test_multi_direction_linear_decomp_and_selection(self) -> None:
        values58, rel, curves, turn = self._make_inputs(seed=55)
        us = build_unified_81(values58, rel)
        c = build_label_free_common_directions(us, curves)
        p = generate_pooled_directions(us, turn, c["A_tidf"])
        s_mat, _ = score_multi_directions(us.u81, c["A_tidf"], p["b_second_pass"], gamma=0.5)

        # Verify exact bilinearity: <u, A + gamma * B_j> == <u, A> + gamma * <u, B_j>
        s_direct = us.u81 @ c["A_tidf"] + 0.5 * (us.u81 @ p["b_second_pass"][0])
        self.assertTrue(np.allclose(s_mat[:, 1], s_direct, atol=1e-12))

        aggs = aggregate_multi_direction_scores(s_mat)
        self.assertIn("multi_round_robin", aggs)
        self.assertIn("multi_union_rrf", aggs)

        cov = np.eye(len(values58), 3, dtype=np.float64)
        q_w = np.array([0.5, 0.3, 0.2])
        jac = np.zeros((len(values58), len(values58)), dtype=np.float64)
        sizes = np.full(len(values58), 400, dtype=np.int64)

        sel_ord = select_multi_direction_dynamic(s_mat, cov, q_w, jac, limit=12)
        self.assertEqual(len(sel_ord), len(values58))
        self.assertEqual(set(sel_ord.tolist()), set(range(len(values58))))

        sel_bud = select_multi_direction_dynamic(s_mat, cov, q_w, jac, sizes=sizes, budget=1200)
        self.assertLessEqual(int(sizes[sel_bud].sum()), 1200)

    def test_rubber_band_6_step_ablation_budget_and_elastic_stop(self) -> None:
        base = np.array([3.0, 2.5, 1.0, -5.0, -6.0, -7.0])
        cov = np.array([[1, 0], [0, 1], [0, 0], [0, 0], [0, 0], [0, 0]], dtype=np.float64)
        q_w = np.array([0.5, 0.5])
        sizes = np.array([500, 500, 500, 500, 500, 500], dtype=np.int64)
        jac = np.zeros((6, 6), dtype=np.float64)

        res = ablate_rubber_band(base, cov, q_w, sizes, jac, budget=2500, lam=0.45)
        self.assertEqual(len(res), 6)
        for name, sel in res.items():
            self.assertLessEqual(int(sizes[sel].sum()), 2500, name)
        # Elastic stop skips deeply negative net-utility items (-5, -6, -7) that greedy packs up to budget
        self.assertLess(len(res["rb6_plus_elastic_stop"]), len(res["rb5_plus_redundancy"]))


if __name__ == "__main__":
    unittest.main()
