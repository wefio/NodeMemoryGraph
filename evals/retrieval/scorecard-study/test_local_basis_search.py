"""Unit tests for local orthonormal basis weight search and cone projection."""
from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import scipy.optimize

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from algebraic_basis import factor_block
from effective_rank import OLD, STATIC
from local_basis_search import (
    STATIC_DIM,
    aggregate_results,
    build_local_basis,
    default_static_weights,
    evaluate_query,
    map_cone_weights,
    map_unconstrained_weights,
    static_planes,
)
from tensor_budget import Kernel, build_kernel, grouped_planes
from unified_tensor import NAMES


def synthetic_query(seed: int = 123, n_cand: int = 36, n_gold: int = 4) -> tuple:
    rng = np.random.default_rng(seed)
    matrix = rng.standard_normal((n_cand, STATIC))
    # Inject exact linear dependency (e.g. col 15 = 0.5 * col 1 + 0.25 * col 2) and one dead column.
    matrix[:, 15] = 0.5 * matrix[:, 1] + 0.25 * matrix[:, 2]
    matrix[:, 16] = 0.0
    additive = rng.standard_normal((n_cand, STATIC_DIM - STATIC))
    curves = np.ones((26, 5), dtype=np.float64)
    curves[:, 1:] = rng.uniform(0.1, 1.0, size=(26, 4))
    links = np.zeros((n_cand, n_cand), dtype=np.uint8)
    overlap = np.zeros((n_cand, n_cand), dtype=np.float64)
    gold = np.zeros((n_cand, n_gold), dtype=bool)
    for g_idx in range(n_gold):
        gold[g_idx * 3, g_idx] = True
        gold[g_idx * 3 + 1, g_idx] = True
    return matrix, additive, links, overlap, curves, gold, np.uint64(0)


class LocalBasisSearchTest(unittest.TestCase):
    def test_static_planes_matches_grouped_planes(self) -> None:
        rng = np.random.default_rng(7)
        matrix = rng.standard_normal((40, STATIC))
        additive = rng.standard_normal((40, STATIC_DIM - STATIC))
        weights_58 = rng.standard_normal((12, STATIC_DIM))

        weights_60 = np.zeros((12, len(NAMES)), dtype=np.float64)
        weights_60[:, :STATIC] = weights_58[:, :STATIC]
        weights_60[:, STATIC + 2 :] = weights_58[:, STATIC:]

        got = static_planes(weights_58, matrix, additive)
        expected = grouped_planes(weights_60, matrix, additive)
        np.testing.assert_allclose(got, expected, rtol=1e-12, atol=1e-12)

    def test_local_basis_and_cone_mappings(self) -> None:
        matrix, additive, _, _, curves, _, _ = synthetic_query(seed=99)
        c_q, sigma, vt_full, active, rank = build_local_basis(matrix, additive, curves)

        self.assertFalse(active[16])
        self.assertGreater(rank, 10)
        self.assertLess(rank, 58)
        self.assertEqual(c_q.shape, (rank, STATIC_DIM))

        # Exact right-inverse property for unconstrained mapping: C_q (C_q^+ z) == z.
        rng = np.random.default_rng(11)
        z = rng.standard_normal((8, rank))
        w_unc = map_unconstrained_weights(sigma, vt_full, z)
        self.assertTrue(np.any(w_unc < 0))
        np.testing.assert_allclose(w_unc @ c_q.T, z, rtol=1e-10, atol=1e-10)

        # Positive feasible vector must map cleanly through NNLS onto the same C_q w.
        w_pos = rng.uniform(0.1, 2.0, size=(5, STATIC_DIM))
        w_pos[:, ~active] = 0.0
        z_in_cone = w_pos @ c_q.T
        w_cone = map_cone_weights(c_q, active, z_in_cone)
        self.assertTrue(np.all(w_cone >= 0.0))
        np.testing.assert_allclose(w_cone @ c_q.T, z_in_cone, rtol=1e-8, atol=1e-8)

        # Restricted NNLS matches full-column NNLS in C_q score coordinates.
        w_full, _ = scipy.optimize.nnls(c_q, z[0])
        w_act = map_cone_weights(c_q, active, z[:1])[0]
        np.testing.assert_allclose(c_q @ w_act, c_q @ w_full, rtol=1e-9, atol=1e-9)

        # Verify centered factor M_q reconstruction error matches U_q C_q.
        x_mat = np.column_stack((matrix, additive))
        xc = x_mat - x_mat.mean(axis=0, keepdims=True)
        _, rx = np.linalg.qr(xc, mode="reduced")
        _, m_factor = factor_block(rx, curves.T)
        u_q, _, _ = np.linalg.svd(m_factor[:, active], full_matrices=False)
        np.testing.assert_allclose(u_q[:, :rank] @ c_q, m_factor, rtol=1e-10, atol=1e-10)

    def test_end_to_end_kernel_and_aggregation(self) -> None:
        w_def = default_static_weights()
        self.assertEqual(int(w_def.sum()), OLD + 3)

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            library = build_kernel(Path(tmp), "g++")
            kernel = Kernel(library)
            rng = np.random.default_rng(2026)
            rec0 = evaluate_query(kernel, synthetic_query(seed=1), rng, budgets=(10, 30))
            rec1 = evaluate_query(kernel, synthetic_query(seed=2), rng, budgets=(10, 30))
            rec0["corpus"] = "corpus_a"
            rec1["corpus"] = "corpus_b"

            # Baseline reconstruction must preserve exact hit counts on synthetic queries.
            np.testing.assert_array_equal(rec0["baseline"][1], rec0["baseline"][0])
            np.testing.assert_array_equal(rec0["baseline"][2], rec0["baseline"][0])
            np.testing.assert_array_equal(rec1["baseline"][1], rec1["baseline"][0])
            np.testing.assert_array_equal(rec1["baseline"][2], rec1["baseline"][0])

            out = aggregate_results(
                [{"records": [rec0]}, {"records": [rec1]}],
                ["corpus_a", "corpus_b"],
                budgets=(10, 30),
            )
            self.assertEqual(out["baselineCheck"]["maxAbsCountDiffCone"], 0)
            self.assertEqual(out["baselineCheck"]["maxAbsCountDiffUnconstrained"], 0)

            for arm in out["arms"].values():
                for b_prev, b_next in (("10", "30"),):
                    for k in ("5", "10", "20", "50", "100", "200"):
                        self.assertGreaterEqual(
                            arm["budgets"][b_next]["oracle"][k],
                            arm["budgets"][b_prev]["oracle"][k],
                        )
                        self.assertGreaterEqual(
                            arm["budgets"][b_next]["reachableLabels"][k],
                            arm["budgets"][b_prev]["reachableLabels"][k],
                        )

            d30_20 = out["decompositions"]["30"]["20"]
            self.assertAlmostEqual(
                d30_20["coordGainVsPos_pp"] + d30_20["coneBoundaryGain_pp"],
                d30_20["totalLocalGainVsPos_pp"],
                places=12,
            )


if __name__ == "__main__":
    unittest.main()
