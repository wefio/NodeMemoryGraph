"""Unit tests for Stage 1 joint-reachability MIP and Stage 2 rank operators."""
from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from effective_rank import STATIC
from joint_reachability import (
    AUX_DIM,
    STATIC_DIM,
    compute_rank_operators,
    label_reachable_alone,
    solve_coverage_mip,
    tail_features,
    to_kernel_weights,
)
from local_basis_search import evaluate_weight_batch
from tensor_budget import KS, Kernel, build_kernel, encode


class JointReachabilityTest(unittest.TestCase):
    def test_toy_joint_infeasible_until_aux_max(self) -> None:
        # Candidates: A=(1,0), B=(0,1), C=D=(0.5,0.5). Only A covers label 0; B covers label 1.
        xn = np.asarray(
            [
                [1.0, 0.0],
                [0.0, 1.0],
                [0.5, 0.5],
                [0.5, 0.5],
            ],
            dtype=np.float64,
        )
        cover = np.asarray(
            [
                [True, False],
                [False, True],
                [False, False],
                [False, False],
            ],
            dtype=bool,
        )

        for lower in (0.0, -1.0):
            joint = solve_coverage_mip(xn, cover, k=2, lower=lower, time_limit=10.0)
            self.assertTrue(joint["optimal"])
            self.assertEqual(joint["coverage_incumbent"], 1)
            self.assertEqual(joint["upper_bound_int"], 1)
            self.assertTrue(label_reachable_alone(xn, cover[:, 0], k=2, lower=lower, time_limit=10.0))
            self.assertTrue(label_reachable_alone(xn, cover[:, 1], k=2, lower=lower, time_limit=10.0))

        # Append max(f1, f2): A=1.0, B=1.0, C=D=0.5 -> both A and B fit in top-2 simultaneously.
        aux_max = np.max(xn, axis=1, keepdims=True)
        xn_aug = np.hstack((xn, aux_max))
        for lower in (0.0, -1.0):
            joint_aug = solve_coverage_mip(xn_aug, cover, k=2, lower=lower, time_limit=10.0)
            self.assertTrue(joint_aug["optimal"])
            self.assertEqual(joint_aug["coverage_incumbent"], 2)
            self.assertEqual(joint_aug["upper_bound_int"], 2)

    def test_flat_curve_mip_matches_kernel_replay(self) -> None:
        rng = np.random.default_rng(42)
        n_cand = 32
        matrix = rng.standard_normal((n_cand, STATIC))
        additive = rng.standard_normal((n_cand, STATIC_DIM - STATIC))
        curves = np.ones((26, 5), dtype=np.float64)
        links = np.zeros((n_cand, n_cand), dtype=np.uint8)
        overlap = np.zeros((n_cand, n_cand), dtype=np.float64)

        gold = np.zeros((n_cand, 3), dtype=bool)
        gold[0, 0] = True
        gold[1, 1] = True
        gold[2, 2] = True

        xn, active, scale = tail_features(matrix, additive, curves)
        k = 5
        k_idx = KS.index(k)
        g_bits = encode(gold)

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            kernel = Kernel(build_kernel(Path(tmp), "g++"))
            for lower in (0.0, -1.0):
                mip_res = solve_coverage_mip(xn, gold, k=k, lower=lower, time_limit=10.0)
                self.assertIsNotNone(mip_res["w_active"])
                w58 = to_kernel_weights(mip_res["w_active"], active, scale)
                if lower == 0.0:
                    self.assertTrue(np.all(w58 >= -1e-12))
                hits = evaluate_weight_batch(
                    kernel, matrix, additive, curves, links, overlap, g_bits, w58[None, :]
                )[0]
                kc = int(hits[k_idx]).bit_count()
                self.assertEqual(kc, mip_res["coverage_incumbent"])

    def test_rank_operators_shape_range_and_constant_columns(self) -> None:
        rng = np.random.default_rng(7)
        n_cand = 25
        matrix = rng.standard_normal((n_cand, STATIC))
        additive = rng.standard_normal((n_cand, STATIC_DIM - STATIC))
        # Zero/constant columns across semantic family [39, 49..52].
        matrix[:, 0] = 3.14
        for sem_col in (39, 49, 50, 51, 52):
            additive[:, sem_col - STATIC] = 0.0

        aux, eta = compute_rank_operators(matrix, additive)
        self.assertEqual(aux.shape, (n_cand, AUX_DIM))
        self.assertEqual(eta.shape, (AUX_DIM,))
        # Semantic family (index 3 -> famSem) is completely constant -> 0 and NaN eta.
        self.assertTrue(np.all(aux[:, 3] == 0.0))
        self.assertTrue(np.isnan(eta[3]))
        # Active families lie in (0, 1/(61)] for non-empty reciprocal ranks.
        for active_idx in (0, 1, 2, 4, 5, 6):
            self.assertTrue(np.all(aux[:, active_idx] > 0.0))
            self.assertTrue(np.all(aux[:, active_idx] <= 1.0 / 61.0 + 1e-12))
            self.assertFalse(np.isnan(eta[active_idx]))
            self.assertGreaterEqual(eta[active_idx], 0.0)
            self.assertLessEqual(eta[active_idx], 1.0)


if __name__ == "__main__":
    unittest.main()
