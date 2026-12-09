"""Unit tests for PR #223 Round 2 lightweight P+{O,B,L,R} combo & length-aware budgets."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import prod_anchors  # noqa: E402,F401
from lightweight_combo import (
    ALL_SUBSETS,
    OPS,
    combine_signals,
    score_and_order_subset,
    select_length_aware_budget,
    subset_label,
)
from prod_anchors import production_scalar_anchor


class LightweightComboTests(unittest.TestCase):
    def test_zero_recovery_and_16_subsets_determinism(self) -> None:
        self.assertEqual(len(ALL_SUBSETS), 16)
        self.assertEqual(subset_label(()), "P")
        self.assertEqual(subset_label(OPS), "P+Offset+Bidir+LowRank+RankNorm")

        rng = np.random.default_rng(22320)
        n = 40
        features = rng.normal(size=(n, 5))
        curves = rng.uniform(0.0, 1.0, size=(26, 5))
        used = np.zeros(n, dtype=bool)
        order_ref = np.empty(n, dtype=np.int64)
        for k in range(25):
            sc = features @ curves[k]
            sc[used] = -np.inf
            w = int(np.argmax(sc))
            used[w] = True
            order_ref[k] = w
        rem = np.flatnonzero(~used)
        order_ref[25:] = rem[np.argsort(-(features[rem] @ curves[25]))]

        anchor_info = production_scalar_anchor(features, curves, order_ref)
        signals = {op: rng.normal(size=n) for op in OPS}

        s_empty, ord_empty = score_and_order_subset(signals, (), anchor_info, order_ref, np.arange(n), alpha=0.15)
        np.testing.assert_array_equal(ord_empty, order_ref)
        np.testing.assert_allclose(s_empty, anchor_info["s_eff"])

        s_zero, ord_zero = score_and_order_subset(signals, OPS, anchor_info, order_ref, np.arange(n), alpha=0.0)
        np.testing.assert_array_equal(ord_zero, order_ref)
        np.testing.assert_allclose(s_zero, anchor_info["s_eff"])

        # orth_z must produce finite exact alpha * std(s_eff) magnitude
        d_orth = combine_signals(signals, OPS, anchor_info["s_eff"], alpha=0.15, mode="orth_z")
        self.assertAlmostEqual(float(np.std(d_orth)), 0.15 * float(np.std(anchor_info["s_eff"])), places=6)

    def test_length_aware_budget_modes_and_bounds(self) -> None:
        scores = np.array([10.0, 9.0, 8.9, 8.8, 8.7], dtype=np.float64)
        order = np.array([0, 1, 2, 3, 4], dtype=np.int64)
        sizes = np.array([800, 500, 200, 200, 200], dtype=np.int64)

        static_sel = select_length_aware_budget(scores, order, sizes, budget=650, mode="static_pack")
        self.assertEqual(static_sel.tolist(), [1])  # skips 800, takes 500, stops because 500+200 > 650

        # len_power beta=1.0 packs 3 shorter high-value items cleanly within budget 650
        dense_sel = select_length_aware_budget(scores, order, sizes, budget=650, mode="len_power", beta=1.0)
        self.assertLessEqual(int(sizes[dense_sel].sum()), 650)
        self.assertEqual(set(dense_sel.tolist()), {2, 3, 4})

        # Equal-length monotonicity preserves score ordering under beta > 0
        eq_sizes = np.array([250, 250, 250, 250, 250], dtype=np.int64)
        eq_sel = select_length_aware_budget(scores, order, eq_sizes, budget=500, mode="len_power", beta=0.5)
        self.assertEqual(eq_sel.tolist(), [0, 1])

        # head_then_density protects fitting top-3 items inside budget 1000
        head_sel = select_length_aware_budget(scores, order, sizes, budget=1000, mode="head_then_density", beta=1.0, head_protect=1)
        self.assertIn(0, head_sel.tolist())
        self.assertLessEqual(int(sizes[head_sel].sum()), 1000)


if __name__ == "__main__":
    unittest.main()
