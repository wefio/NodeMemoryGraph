"""Unit tests for direction navigation layers L1/L2/L3 and store-grouped CV."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import __init__  # noqa: F401
from direction_layers import (
    assign_store_folds,
    evaluate_direction_layers_cv,
    order_with_sup_delta,
    sup_scale_delta,
)
from common import rank_descending


class TestDirectionLayers(unittest.TestCase):
    def test_sup_scale_and_zero_recovery(self) -> None:
        rng = np.random.default_rng(22503)
        base = rng.normal(0.0, 1.0, size=30)
        raw = rng.normal(0.0, 5.0, size=30)
        tie = np.arange(30, dtype=np.int64)

        d0 = sup_scale_delta(raw, 0.0)
        self.assertTrue(np.allclose(d0, 0.0))
        ord0 = order_with_sup_delta(base, raw, 0.0, tie)
        self.assertTrue(np.array_equal(ord0, rank_descending(base, tie)))

        for alpha in (0.1, 0.25, 1.5):
            d = sup_scale_delta(raw, alpha)
            self.assertLessEqual(float(np.max(np.abs(d))), alpha + 1e-12)

    def test_store_grouped_cv_and_separable_signal(self) -> None:
        rng = np.random.default_rng(22504)
        # Create 10 synthetic stores (2 corpora x 5 users), 4 queries each -> signal sits in feature 0
        records = []
        for u in range(10):
            corpus = "corpA" if u < 5 else "corpB"
            for q in range(4):
                n = 25
                base = np.linspace(1.5, -1.5, n) + rng.normal(0.0, 0.1, size=n)
                z = rng.normal(0.0, 0.5, size=(n, 6))
                gold = np.zeros((n, 1), dtype=bool)
                # Place gold candidate near rank 15..22 with strong positive z[:, 0]
                gold_idx = 20
                gold[gold_idx, 0] = True
                z[gold_idx, 0] = 3.0
                records.append(
                    {
                        "corpus": corpus,
                        "userId": f"user_{u}",
                        "categoryKey": f"{corpus}:typeA",
                        "baseC": (base - base.mean()) / max(1e-6, base.std()),
                        "ZPool": z.astype(np.float32),
                        "goldPool": gold,
                        "tieOrder": np.arange(n, dtype=np.int64),
                        "nGold": 1,
                        "l3DeltasPool": {"offset_resp": z[:, 0], "rank_norm": rng.normal(size=n)},
                    }
                )

        folds = assign_store_folds(records, n_folds=5)
        # Verify each store maps to exactly one fold
        by_store = {}
        for rec, f in zip(records, folds):
            st = (rec["corpus"], rec["userId"])
            if st in by_store:
                self.assertEqual(by_store[st], int(f))
            by_store[st] = int(f)

        cv_res = evaluate_direction_layers_cv(
            records,
            alphas=(0.0, 0.5, 2.0, float("inf")),
            n_folds=5,
            k=5,
            l3_ops=("offset_resp", "rank_norm"),
        )
        # At alpha=0, L1_global_cv matches anchor; at alpha=2.0, L1 learns positive weight on z[:,0]
        r0 = cv_res["curves"]["0"]["L1_global_cv"]["microR@20"]
        r2 = cv_res["curves"]["2"]["L1_global_cv"]["microR@20"]
        self.assertGreater(r2, r0)
        self.assertEqual(cv_res["curves"]["0"]["L3_best_cv"]["microR@20"], r0)

        # Nested CV cannot exceed test-selected max over (arm, alpha) on outer CV curves
        ordered_aks = ("0", "0.5", "2", "inf")
        max_curve = max(
            cv_res["curves"][ak][arm]["microR@20"]
            for ak in ordered_aks
            for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
        )
        nested_micro = cv_res["nestedSelected"]["microR@20"]
        self.assertLessEqual(nested_micro, max_curve + 1e-12)
        self.assertEqual(len(cv_res["perQueryHits"]["nested_cv"]), len(records))

        # Same-amplitude nestedSelectedByAlpha invariants
        by_alpha = cv_res["nestedSelectedByAlpha"]
        self.assertAlmostEqual(by_alpha["0"]["microR@20"], r0, places=12)
        self.assertAlmostEqual(by_alpha["inf"]["microR@20"], nested_micro, places=12)
        for idx, ak in enumerate(ordered_aks):
            cap_max = max(
                cv_res["curves"][a][arm]["microR@20"]
                for a in ordered_aks[: idx + 1]
                for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
            )
            self.assertLessEqual(by_alpha[ak]["microR@20"], cap_max + 1e-12)

        # When alphas == (0.0,), nested_cv recovers the anchor exactly
        cv_zero = evaluate_direction_layers_cv(
            records, alphas=(0.0,), n_folds=5, k=5, l3_ops=("offset_resp", "rank_norm")
        )
        self.assertAlmostEqual(cv_zero["nestedSelected"]["microR@20"], r0, places=12)


if __name__ == "__main__":
    unittest.main()
