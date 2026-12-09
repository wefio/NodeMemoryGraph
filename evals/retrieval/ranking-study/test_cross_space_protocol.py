"""Unit tests verifying the 4-metric geometry contract and dimension-agnostic A+B across arbitrary D."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np
from scipy.sparse import csr_matrix

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from cross_space_protocol import evaluate_ab_on_any_space, measure_space_geometry


class CrossSpaceProtocolTests(unittest.TestCase):
    """Verify 4 mandatory geometry numbers and dimension-agnostic A+B execution."""

    def test_four_metric_hierarchy_and_exact_rank(self) -> None:
        rng = np.random.default_rng(17)
        base = rng.normal(size=(20, 5))
        # Build 12-D matrix: 5 independent cols + 3 exact linear combos + 4 constant zero cols
        combos = base @ rng.normal(size=(5, 3))
        zeros = np.ones((20, 4)) * 7.0
        mat = np.column_stack((base, combos, zeros))

        geom = measure_space_geometry(mat)
        self.assertEqual(geom["rawCoordCount"], 12)
        self.assertEqual(geom["activeCoordCount"], 8)
        self.assertEqual(geom["localLinearRank"], 5)
        self.assertGreaterEqual(geom["rawCoordCount"], geom["activeCoordCount"])
        self.assertGreaterEqual(geom["activeCoordCount"], geom["localLinearRank"])

    def test_wide_matrix_gram_svd_rank_when_d_gt_n(self) -> None:
        rng = np.random.default_rng(31)
        latent = rng.normal(size=(10, 4))
        wide = latent @ rng.normal(size=(4, 150))
        geom = measure_space_geometry(wide)
        self.assertEqual(geom["rawCoordCount"], 150)
        self.assertEqual(geom["activeCoordCount"], 150)
        self.assertEqual(geom["localLinearRank"], 4)

    def test_dimension_agnostic_ab_runs_Across_arbitrary_d(self) -> None:
        rng = np.random.default_rng(99)
        n = 16
        gold = np.zeros((n, 2), dtype=bool)
        gold[0, 0] = True
        gold[1, 1] = True
        sizes = np.full(n, 500, dtype=np.int64)
        turn = csr_matrix(np.eye(n, dtype=np.float64))
        m16 = rng.normal(size=(n, 16))
        q16 = rng.normal(size=16)
        qk16 = np.ones(16)

        for d in (58, 67, 203, 500):
            raw = rng.uniform(0.0, 1.0, size=(n, d))
            out = evaluate_ab_on_any_space(
                raw, gold, sizes, turn, m16, q16, qk16, seed=7, run_mip=False
            )
            self.assertEqual(out["geometry"]["rawCoordCount"], d)
            self.assertEqual(out["geometry"]["activeCoordCount"], d)
            self.assertLessEqual(out["geometry"]["localLinearRank"], min(n - 1, d))
            self.assertIn("A_plus_multiB_roundRobin", out["arms"])


if __name__ == "__main__":
    unittest.main()
