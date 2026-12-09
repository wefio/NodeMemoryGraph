"""Unit tests for spherical unit-norm optimization, Riemannian gradients, and adaptive gating."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import __init__  # noqa: F401
from adaptive_alpha_direction import (
    GATE_OPS,
    adaptive_alpha_value,
    build_basis_directions_matrix,
    calibrate_adaptive_alpha_gate,
    evaluate_adaptive_alpha_curve,
    fit_qadapt_gate,
    qadapt_gate_loss_and_grad,
)
from common import rank_descending
from direction_layers import _prepare_pairwise_records, score_order_hits
from spherical_optimizer import (
    fit_spherical_aligned,
    normalize_unit_sphere,
    order_with_mode,
    prepare_centered_pairwise,
    select_and_fit_spherical,
    spherical_loss_and_grad,
    transform_response,
)


def _make_synthetic_records(seed: int = 22601, n_stores: int = 8, q_per_store: int = 4) -> list[dict]:
    rng = np.random.default_rng(seed)
    recs = []
    for u in range(n_stores):
        corp = "corpA" if u < n_stores // 2 else "corpB"
        for q in range(q_per_store):
            n, d = 24, 6
            base = np.linspace(1.5, -1.5, n) + rng.normal(0.0, 0.1, size=n)
            z = rng.normal(0.0, 0.8, size=(n, d))
            gold = np.zeros((n, 1), dtype=bool)
            gold[18, 0] = True
            z[18, 0] = 2.8
            l3 = {op: rng.normal(size=n) for op in GATE_OPS}
            l3["offset_resp"] = z[:, 0].copy()
            recs.append(
                {
                    "corpus": corp,
                    "userId": f"u_{u}",
                    "queryId": f"q_{u}_{q}",
                    "categoryKey": f"{corp}:cat0",
                    "baseC": (base - base.mean()) / max(1e-6, base.std()),
                    "ZPool": z.astype(np.float32),
                    "goldPool": gold,
                    "tieOrder": np.arange(n, dtype=np.int64),
                    "nGold": 1,
                    "nPool": n,
                    "hasTemporalQuery": bool(q % 2 == 0),
                    "nQueryTerms": 3 + q,
                    "l3DeltasPool": l3,
                }
            )
    return recs


class TestSphericalNavigation(unittest.TestCase):
    def test_micro_recall_bootstrap_resamples_hits_and_gold_counts(self) -> None:
        from spherical_navigation_experiments import _paired_micro_recall_bootstrap_ci

        ci = _paired_micro_recall_bootstrap_ci(
            np.array([1, 0], dtype=np.float64), np.array([1, 9], dtype=np.float64), n_boot=1000, seed=22610
        )
        self.assertAlmostEqual(ci["mean"], 0.1)
        self.assertLess(ci["ciLow"], ci["mean"])
        self.assertGreater(ci["ciHigh"], ci["mean"])
        self.assertNotAlmostEqual(ci["mean"], np.mean([1.0, 0.0]))

    def test_already_transformed_adaptive_response_is_scaled_without_recentering(self) -> None:
        rec = _make_synthetic_records(seed=22611, n_stores=1, q_per_store=1)[0]
        rec["baseC"] = np.zeros(24)
        transformed = np.linspace(0.2, 0.9, 24)
        hits = evaluate_adaptive_alpha_curve(
            [rec], [transformed], alpha_max=0.8, b0=0.0, b1=0.0,
            mode="clip", tau=1.0, response_is_transformed=True
        )
        expected_order = rank_descending(0.4 * transformed, rec["tieOrder"])
        expected_hits = score_order_hits(expected_order, rec["goldPool"], k=20)[0]
        self.assertEqual(hits, [expected_hits])

    def test_tau_override_survives_missing_inner_validation(self) -> None:
        recs = _make_synthetic_records(seed=22612, n_stores=1, q_per_store=1)
        prior = np.ones(6, dtype=np.float64)
        with patch("spherical_optimizer.select_lambda_and_fit", return_value=(prior, 1e-2)), patch(
            "spherical_optimizer.fit_spherical_aligned", side_effect=lambda records, alpha, mode, **kwargs: kwargs["w_init"]
        ) as fit:
            result = select_and_fit_spherical(
                recs, 1.0, "tanh", w_prior=prior, use_prior_grid=True,
                tau_override=0.37, max_iter=1
            )
        self.assertEqual(result["tau"], 0.37)
        self.assertEqual(fit.call_args.kwargs["tau"], 0.37)

    def test_scale_invariance_and_box_constraints(self) -> None:
        rng = np.random.default_rng(22602)
        z = rng.normal(size=(30, 8))
        w = rng.normal(size=8)
        for mode in ("sup", "lp:16", "tanh", "clip"):
            for alpha in (0.0, 0.25, 1.0, 2.5):
                d_base = transform_response(z, w, alpha, mode=mode, tau=0.8)
                self.assertLessEqual(float(np.max(np.abs(d_base))), alpha + 1e-12)
                for c in (0.1, 1.0, 7.3):
                    d_scaled = transform_response(z, c * w, alpha, mode=mode, tau=0.8)
                    self.assertTrue(np.allclose(d_base, d_scaled, atol=1e-12, rtol=1e-12))

    def test_riemannian_analytic_gradients_match_finite_difference(self) -> None:
        recs = _make_synthetic_records(seed=22603, n_stores=4, q_per_store=2)
        prep = prepare_centered_pairwise(recs)
        rng = np.random.default_rng(22604)
        v = normalize_unit_sphere(rng.normal(size=6)) * 1.17
        w_prior = normalize_unit_sphere(rng.normal(size=6))
        eps = 1e-6

        for mode in ("tanh", "lp:16"):
            f0, g_ana = spherical_loss_and_grad(
                v, prep, alpha=1.2, mode=mode, tau=0.75, w_prior=w_prior, prior_gamma=0.05, radial_reg=1e-4
            )
            g_num = np.zeros_like(v)
            for j in range(len(v)):
                dp = np.zeros_like(v)
                dp[j] = eps
                fp, _ = spherical_loss_and_grad(
                    v + dp, prep, alpha=1.2, mode=mode, tau=0.75, w_prior=w_prior, prior_gamma=0.05, radial_reg=1e-4
                )
                fm, _ = spherical_loss_and_grad(
                    v - dp, prep, alpha=1.2, mode=mode, tau=0.75, w_prior=w_prior, prior_gamma=0.05, radial_reg=1e-4
                )
                g_num[j] = (fp - fm) / (2.0 * eps)
            max_err = float(np.max(np.abs(g_ana - g_num)))
            self.assertLess(max_err, 1e-5, f"Gradient mismatch for {mode}: {max_err}")
            self.assertTrue(np.isfinite(f0))

        # Verify QAdapt_gate analytic gradient wrt W matches finite differences
        w_l1 = normalize_unit_sphere(rng.normal(size=6))
        prep_g = [
            (build_basis_directions_matrix(r, w_l1), r["baseC"], np.flatnonzero(r["goldPool"].any(axis=1)), np.flatnonzero(~r["goldPool"].any(axis=1)))
            for r in recs
        ]
        phi_mat = np.column_stack([np.ones(len(recs)), rng.normal(size=(len(recs), 5))])
        wg = rng.normal(0.0, 0.2, size=(len(GATE_OPS) + 1) * 6)
        _, gw_ana = qadapt_gate_loss_and_grad(wg, prep_g, phi_mat, alpha=1.0, mode="tanh", tau=0.8, lam=0.05)
        gw_num = np.zeros_like(wg)
        for j in range(len(wg)):
            dp = np.zeros_like(wg)
            dp[j] = eps
            fp, _ = qadapt_gate_loss_and_grad(wg + dp, prep_g, phi_mat, alpha=1.0, mode="tanh", tau=0.8, lam=0.05)
            fm, _ = qadapt_gate_loss_and_grad(wg - dp, prep_g, phi_mat, alpha=1.0, mode="tanh", tau=0.8, lam=0.05)
            gw_num[j] = (fp - fm) / (2.0 * eps)
        self.assertLess(float(np.max(np.abs(gw_ana - gw_num))), 1e-5)

    def test_zero_alpha_recovery_and_adaptive_bounds(self) -> None:
        recs = _make_synthetic_records(seed=22605, n_stores=6, q_per_store=3)
        w = fit_spherical_aligned(recs, alpha=1.5, mode="tanh", tau=0.5, max_iter=25)
        self.assertAlmostEqual(float(np.linalg.norm(w)), 1.0, places=9)

        for r in recs:
            ord0 = order_with_mode(r["baseC"], r["ZPool"], w, alpha=0.0, mode="tanh", tie_order=r["tieOrder"])
            self.assertTrue(np.array_equal(ord0, rank_descending(r["baseC"], r["tieOrder"])))
            aq = adaptive_alpha_value(0.5, alpha_max=1.5, b0=1.0, b1=2.0)
            self.assertGreaterEqual(aq, 0.0)
            self.assertLessEqual(aq, 1.5 + 1e-12)
            self.assertEqual(adaptive_alpha_value(0.5, alpha_max=0.0, b0=1.0, b1=2.0), 0.0)

        raw_deltas = [r["ZPool"] @ w for r in recs]
        b0, b1, _ = calibrate_adaptive_alpha_gate(recs, raw_deltas, alpha_max=1.5, mode="sup")
        hits_zero = evaluate_adaptive_alpha_curve(recs, raw_deltas, alpha_max=0.0, b0=b0, b1=b1, mode="sup")
        anchor_hits = [score_order_hits(rank_descending(r["baseC"], r["tieOrder"]), r["goldPool"], k=20)[0] for r in recs]
        self.assertEqual(hits_zero, anchor_hits)

        model = fit_qadapt_gate(recs, w, alpha=1.0, mode="tanh", tau=1.0, max_iter=15)
        self.assertEqual(model["W"].shape, (len(GATE_OPS) + 1, 6))

        # Smoke test full multi-worker _evaluate_suite pipeline to guarantee alpha=0 & CV wiring
        from spherical_navigation_experiments import _evaluate_suite
        recs_s = _make_synthetic_records(seed=22606, n_stores=10, q_per_store=2)
        suite_out = _evaluate_suite(recs_s, "smoke", "SMOKE", workers=2)
        self.assertEqual(suite_out["nestedSameBudgetAll"]["0"]["microR@20"], suite_out["anchor"]["microR@20"])
        self.assertIn("4", suite_out["curves"])


if __name__ == "__main__":
    unittest.main()
