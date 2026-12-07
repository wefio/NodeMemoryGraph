"""Unit tests verifying algebraic, complexity, anti-leakage, and dimension-agnostic invariants of bidirectional ray retrieval."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np
from scipy import sparse

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from bidirectional_ray import (
    analytic_omega_brightness,
    build_bidir_subspace_basis,
    build_space_common_base,
    compute_reverse_residuals,
    reverse_spectral_directions,
    score_bidirectional_bundle,
    sparse_addr_propagation,
)


def _synthetic_fixture(n: int = 45, d: int = 67, seed: int = 42):
    rng = np.random.default_rng(seed)
    raw = rng.uniform(0.0, 1.0, size=(n, d))
    raw[:, ::11] = 3.5  # Deliberate constant inactive columns to test active masking
    m16 = rng.normal(size=(n, 16))
    q16 = rng.normal(size=16)
    qk16 = np.ones(16, dtype=np.float64)
    qk16[12:] = 0.0
    # Sparse symmetric turn/time/session graphs with deliberate diagonal self-loops to verify diag strip
    tri = sparse.random(n, n, density=0.12, random_state=rng, format="csr")
    turn = ((tri + tri.T) + sparse.eye(n, format="csr")).tocsr()
    time_rel = sparse.random(n, n, density=0.10, random_state=rng, format="csr")
    sess_rel = sparse.random(n, n, density=0.15, random_state=rng, format="csr")
    rels = {"turn": turn, "time": time_rel, "session": sess_rel}
    return raw, m16, q16, qk16, rels


class BidirectionalRayTests(unittest.TestCase):
    def test_exact_loo_matches_quadratic_bruteforce_and_self_leak(self) -> None:
        raw, m16, q16, qk16, _ = _synthetic_fixture(n=50, d=64, seed=7)
        base = build_space_common_base(raw)
        rev = compute_reverse_residuals(base["u"], base["act"], base["s_a"], m16, q16, qk16)

        n = len(raw)
        # Explicit O(N^2 D) brute-force pairwise cosine matrix for strict differential verification
        gram = rev.r_hat @ rev.r_hat.T
        off_diag = 1.0 - np.eye(n)
        brute_top = (off_diag * rev.g_top[None, :] * gram).sum(axis=1) / (1.0 - rev.g_top)
        brute_low = (off_diag * rev.g_low[None, :] * gram).sum(axis=1) / (1.0 - rev.g_low)
        brute_unif = (off_diag * (1.0 / n) * gram).sum(axis=1) / (1.0 - 1.0 / n)

        np.testing.assert_allclose(rev.loo_top, brute_top, atol=1e-12)
        np.testing.assert_allclose(rev.loo_low, brute_low, atol=1e-12)
        np.testing.assert_allclose(rev.loo_unif, brute_unif, atol=1e-12)

        # Self-leakage strictly dominates (or equals on zero vectors) both unnormalized and mean LOO
        hat_sq = np.sum(rev.r_hat * rev.r_hat, axis=1)
        loo_unnorm = rev.ctrl_rev_self_leak - rev.g_top * hat_sq
        self.assertTrue(np.all(rev.ctrl_rev_self_leak >= loo_unnorm - 1e-12))
        self.assertTrue(np.all(rev.ctrl_rev_self_leak >= rev.loo_top * (1.0 - rev.g_top) - 1e-12))

    def test_permutation_invariance_across_all_arms(self) -> None:
        raw, m16, q16, qk16, rels = _synthetic_fixture(n=40, d=81, seed=13)
        res1 = score_bidirectional_bundle(raw, rels, m16, q16, qk16)

        rng = np.random.default_rng(99)
        perm = rng.permutation(len(raw))
        inv_perm = np.argsort(perm)
        rels_p = {k: v[np.ix_(perm, perm)].tocsr() for k, v in rels.items()}
        res2 = score_bidirectional_bundle(raw[perm], rels_p, m16[perm], q16, qk16)

        for arm in (
            "2_simple_addr_pool",
            "3_common_A",
            "4_forward_AB",
            "5_pure_reverse_loo",
            "6_reverse_svd_pool",
            "7_bidir_joint",
            "8_bidir_addr_prop",
            "ctrl_rev_self_leak",
            "ctrl_rev_raw_norm",
            "ctrl_rev_raw_density",
        ):
            np.testing.assert_allclose(
                res1["scores"][arm],
                res2["scores"][arm][inv_perm],
                atol=1e-9,
                err_msg=f"Permutation invariance failed on {arm}",
            )

    def test_dimension_agnostic_and_inactive_column_immunity(self) -> None:
        for dim in (58, 67, 81, 203, 500):
            raw, m16, q16, qk16, rels = _synthetic_fixture(n=36, d=dim, seed=100 + dim)
            res = score_bidirectional_bundle(raw, rels, m16, q16, qk16)
            for arm, vec in res["scores"].items():
                self.assertEqual(len(vec), 36, f"{arm} length mismatch for D={dim}")
                self.assertTrue(np.all(np.isfinite(vec)), f"Non-finite values in {arm} for D={dim}")
            self.assertGreater(res["rev_spec"]["r_eff"], 0)
            self.assertLessEqual(res["addr"]["maxAbs"], 1.0 + 1e-12)

            # Adding pure constant inactive columns must not alter any score
            raw_padded = np.column_stack((raw, np.full((36, 17), 42.0)))
            res_pad = score_bidirectional_bundle(raw_padded, rels, m16, q16, qk16)
            for arm in ("5_pure_reverse_loo", "6_reverse_svd_pool", "7_bidir_joint", "8_bidir_addr_prop"):
                np.testing.assert_allclose(res["scores"][arm], res_pad["scores"][arm], atol=1e-10)

    def test_sparse_propagation_cap_and_zero_degree_stability(self) -> None:
        rng = np.random.default_rng(5)
        n = 30
        base = rng.normal(0.0, 5.0, size=n)
        base[0] = 1e6  # Extreme outlier hub candidate
        s_a = rng.normal(size=n)
        rels = {
            "turn": sparse.eye(n, format="csr"),  # Pure self-loops -> zero neighbors after diag removal
            "time": sparse.csr_matrix((n, n)),
            "session": sparse.csr_matrix((n, n)),
        }
        out = sparse_addr_propagation(base, rels, s_a)
        self.assertTrue(np.allclose(out["prop"], 0.0))
        self.assertLessEqual(out["maxAbs"], 1.0)

    def test_analytic_omega_brightness_monotonic_in_margin(self) -> None:
        raw, m16, q16, qk16, _ = _synthetic_fixture(n=55, d=58, seed=21)
        base = build_space_common_base(raw)
        rev = compute_reverse_residuals(base["u"], base["act"], base["s_a"], m16, q16, qk16)
        rev_spec = reverse_spectral_directions(base["u"], rev.r_foc, rev.g_top, base["act"], base["w_tidf"])
        sub_basis = build_bidir_subspace_basis(base["a_vec"], np.zeros((0, 58)), rev_spec["b_rev"], max_dim=8)
        om = analytic_omega_brightness(base["u"], base["a_vec"], sub_basis, k_top=20)
        self.assertTrue(np.all((om["brightness"] >= 0.0) & (om["brightness"] <= 1.0)))
        # Pushing a non-top candidate strictly along a_vec increases its brightness
        u_boost = base["u"].copy()
        idx_low = int(np.argmin(om["brightness"]))
        u_boost[idx_low] += 1.5 * base["a_vec"]
        om2 = analytic_omega_brightness(u_boost, base["a_vec"], sub_basis, k_top=20)
        self.assertGreater(om2["brightness"][idx_low], om["brightness"][idx_low])


if __name__ == "__main__":
    unittest.main()
