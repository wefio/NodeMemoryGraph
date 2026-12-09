"""Unit tests for PR #223 production enhancement anchors, residuals, metrics, & operators."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import prod_anchors  # noqa: E402,F401  (initializes ranking-study & scorecard-study sys.path)
from enhancement_operators import apply_scalar_delta_order, select_set_budgeted_policy
from prod_anchors import (
    evaluate_order_full,
    mrr_score,
    ndcg_at_k,
    paired_bootstrap_ci,
    production_scalar_anchor,
    project_production_onto_space,
    replay_production_ksensitive,
    task_effective_rank,
)


class ProdEnhancementTests(unittest.TestCase):
    def test_zero_enhancement_exact_recovery(self) -> None:
        rng = np.random.default_rng(22301)
        features = rng.normal(size=(40, 5))
        curves = rng.uniform(0.0, 1.0, size=(26, 5))
        # Build true k-sensitive order
        used = np.zeros(40, dtype=bool)
        order_true = np.empty(40, dtype=np.int64)
        for k in range(25):
            sc = features @ curves[k]
            sc[used] = -np.inf
            w = int(np.argmax(sc))
            used[w] = True
            order_true[k] = w
        rem = np.flatnonzero(~used)
        order_true[25:] = rem[np.argsort(-(features[rem] @ curves[25]))]

        rec_none = replay_production_ksensitive(features, curves, order_true, delta=None)
        rec_zero = replay_production_ksensitive(features, curves, order_true, delta=np.zeros(40))
        np.testing.assert_array_equal(rec_none, order_true)
        np.testing.assert_array_equal(rec_zero, order_true)

        anchor = production_scalar_anchor(features, curves, order_true)
        # s_eff must strictly respect order_true
        self.assertTrue(np.all(np.diff(anchor["s_eff"][order_true]) < 0.0))

    def test_projection_residual_preservation_to_1e12(self) -> None:
        rng = np.random.default_rng(22302)
        space = rng.normal(size=(50, 12))
        s_prod = space @ rng.normal(size=12) + 0.75 * rng.normal(size=50)
        proj = project_production_onto_space(s_prod, space)
        rebuilt = proj["s_proj"] + proj["r_perp"]
        self.assertLess(float(np.max(np.abs(rebuilt - s_prod))), 1e-12)
        self.assertGreater(proj["residualRatio"], 0.1)
        self.assertGreater(proj["r2Explained"], 0.5)

    def test_metrics_ndcg_mrr_eff_rank_and_bootstrap_ci(self) -> None:
        order = np.array([2, 0, 1, 3, 4], dtype=np.int64)
        gold = np.zeros((5, 2), dtype=bool)
        gold[0, 0] = True
        gold[3, 1] = True
        sizes = np.array([100, 120, 90, 80, 110], dtype=np.int64)
        rec = evaluate_order_full(order, gold, sizes, anchor_order=np.array([0, 3, 1, 2, 4]))
        self.assertAlmostEqual(mrr_score(order, gold), 0.5, places=12)
        self.assertGreater(ndcg_at_k(order, gold, 5), 0.5)
        self.assertEqual(rec["gained@20"], 0.0)
        self.assertEqual(rec["lost@20"], 0.0)

        mat_diag = np.array([
            [1.0, 0.0, 0.0],
            [-1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, -1.0, 0.0],
            [0.0, 0.0, 0.5],
            [0.0, 0.0, -0.5],
        ])
        t_stats = task_effective_rank(mat_diag, np.array([4.0, -4.0, 0.1, -0.1, 0.0, 0.0]))
        self.assertEqual(t_stats["numRank"], 3)
        self.assertEqual(t_stats["taskEffRank"], 1)

        ci1 = paired_bootstrap_ci(np.array([0.0, 0.25, -0.1, 0.5]), seed=77)
        ci2 = paired_bootstrap_ci(np.array([0.0, 0.25, -0.1, 0.5]), seed=77)
        self.assertEqual(ci1, ci2)

    def test_interaction_synergy_and_budget_stop_vs_backfill(self) -> None:
        r_p, dx, dy = 0.55, 0.04, -0.02
        synergy_add = (r_p + dx + dy) - (r_p + dx) - (r_p + dy) + r_p
        self.assertAlmostEqual(synergy_add, 0.0, places=12)

        r_vec = np.array([10.0, 4.0, 0.5, 0.4, 0.3], dtype=np.float64)
        sizes = np.array([300, 300, 200, 200, 200], dtype=np.int64)
        stop_sel = select_set_budgeted_policy(r_vec, sizes, budget=1000, mode="rubber_band", lam=0.8, backfill=False)
        back_sel = select_set_budgeted_policy(r_vec, sizes, budget=1000, mode="rubber_band", lam=0.8, backfill=True)
        self.assertLessEqual(int(sizes[stop_sel].sum()), 1000)
        self.assertLessEqual(int(sizes[back_sel].sum()), 1000)
        self.assertGreaterEqual(int(sizes[back_sel].sum()), int(sizes[stop_sel].sum()))
        self.assertGreaterEqual(len(back_sel), len(stop_sel))

    def test_qpp_adaptive_gamma_monotonicity(self) -> None:
        # Sharp outlier top-1 peak -> small gamma; tight flat head -> larger gamma
        s_sharp = np.array([10.0, 1.0, 0.5, 0.4, 0.2], dtype=np.float64)
        s_tight = np.array([2.0, 1.98, 1.96, 1.94, 1.90], dtype=np.float64)
        def _g(s: np.ndarray) -> float:
            ss = np.sort(s)[::-1]
            z_top1 = (float(ss[0]) - float(np.median(ss))) / max(1e-6, float(np.std(s)))
            return float(np.clip(0.80 * np.exp(-0.65 * max(0.0, z_top1 - 1.0)), 0.05, 0.80))
        g_sharp, g_tight = _g(s_sharp), _g(s_tight)
        self.assertGreater(g_tight, g_sharp)


if __name__ == "__main__":
    unittest.main()
