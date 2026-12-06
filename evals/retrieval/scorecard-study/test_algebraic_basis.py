import unittest

import numpy as np

from algebraic_basis import (
    STATIC_CURVE_GROUP,
    factor_block,
    global_analysis_for_space,
    local_rank_and_loo,
)
from certify_basis import float_row_to_scaled_ints, symbolic_identities


class AlgebraicBasisTests(unittest.TestCase):
    def test_khatri_rao_gram_matches_hadamard_gram(self):
        rng = np.random.default_rng(7)
        x = rng.normal(size=(40, 58))
        xc = x - x.mean(axis=0, keepdims=True)
        curves = rng.normal(size=(5, 20))
        _, rx = np.linalg.qr(xc, mode="reduced")
        _, factor = factor_block(rx, curves)

        gx = xc.T @ xc
        gb = curves @ curves.T
        expected = gx * gb[np.ix_(STATIC_CURVE_GROUP, STATIC_CURVE_GROUP)]
        np.testing.assert_allclose(factor.T @ factor, expected, atol=1e-11, rtol=0)

    def test_local_rank_and_loo_detects_exact_circuit_and_zero_column(self):
        rng = np.random.default_rng(11)
        a = rng.normal(size=(30,))
        b = rng.normal(size=(30,))
        c = a + b
        z = np.zeros(30)
        d = rng.normal(size=(30,))
        mat = np.column_stack((a, b, c, z, d))
        active, r8, r10, r12, eta, dep = local_rank_and_loo(mat)
        self.assertEqual(active.tolist(), [True, True, True, False, True])
        self.assertEqual((r8, r10, r12), (3, 3, 3))
        self.assertEqual(dep.tolist(), [True, True, True, False, False])
        self.assertLess(eta[2], 1e-11)
        self.assertGreater(eta[4], 0.5)

    def test_global_analysis_finds_zero_col_nullspace_and_conic_redundancy(self):
        rng = np.random.default_rng(23)
        x0 = rng.normal(size=(40,))
        x1 = rng.normal(size=(40,))
        x2 = rng.normal(size=(40,))
        x_mid = 0.5 * x0 + 0.5 * x1
        x_zero = np.zeros(40)
        cols = np.column_stack((x0, x1, x2, x_mid, x_zero))
        _, r_mat = np.linalg.qr(cols, mode="reduced")
        gram = cols.T @ cols
        res = global_analysis_for_space(r_mat, gram, gram, "Synth", names=("a", "b", "c", "mid", "zero"))
        self.assertEqual(res["zeroGlobalCols"], ["zero"])
        self.assertEqual(res["globalRank"], 3)
        self.assertEqual(res["extremeRaysCount"], 3)
        self.assertEqual([c["name"] for c in res["conicRedundant"]], ["mid"])
        self.assertLess(res["conicRedundant"][0]["l2Err"], 1e-12)

    def test_symbolic_identities_and_dyadic_scaling(self):
        ids = symbolic_identities()
        self.assertTrue(all(ids.values()))
        ints, shift = float_row_to_scaled_ints(np.array([0.5, -0.125, 0.0, 1.0]))
        self.assertEqual(shift, 3)
        self.assertEqual(ints, [4, -1, 0, 8])


if __name__ == "__main__":
    unittest.main()
