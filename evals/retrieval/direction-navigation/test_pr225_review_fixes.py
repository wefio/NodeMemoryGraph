"""Regression tests for PR #225 navigation review fixes."""
from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import __init__  # noqa: F401
import direction_navigation_experiments as experiments


class TestNavigationReviewFixes(unittest.TestCase):
    def test_gap_uses_same_cap_nested_selection(self) -> None:
        bounds = {
            "poolCeiling": {"microR@20": 1.0},
            "R_box": {ak: {"microR@20": 0.8} for ak in experiments.ALPHA_KEYS},
            "R_slot": {ak: {"microR@20": 0.9} for ak in experiments.ALPHA_KEYS},
        }
        mip = {ak: {"microR@20": 0.7, "dualUpperMicroR@20": 0.75} for ak in experiments.ALPHA_KEYS}
        deployable = {ak: {"microR@20": 0.6, "arm": "L1_global_cv"} for ak in experiments.ALPHA_KEYS}
        nested_all = {"microR@20": 0.4}
        nested_caps = {ak: {"microR@20": 0.7 if ak == "0" else 0.1 + i * 0.01} for i, ak in enumerate(experiments.ALPHA_KEYS)}

        gaps = experiments._compute_three_gaps(bounds, mip, deployable, nested_all, nested_caps)

        self.assertAlmostEqual(gaps["0"]["R_nestedDeployable"], nested_caps["0"]["microR@20"])
        self.assertAlmostEqual(gaps["0.25"]["navigationGapNested"], 0.7 - nested_caps["0.25"]["microR@20"])
        self.assertAlmostEqual(gaps["inf"]["R_nestedDeployableOverall"], 0.4)

    def test_mip_separable_slot_is_not_failure_if_deployable_recovers(self) -> None:
        rec = {
            "corpus": "en", "userId": "u", "queryId": "q", "categoryKey": "en:c",
            "nPool": 21, "nGold": 1,
            "goldPool": np.vstack([np.zeros((20, 1), dtype=bool), np.ones((1, 1), dtype=bool)]),
            "slotInfo": [{"slotIdx": 0, "inFullCorpus": True, "inPool": True,
                          "bestOrderRefRank": 21, "bestSEffRank": 21, "minAlphaSlot": 0.0}],
        }
        layers = {"perQueryHits": {
            **{arm: {"0.25": [1], "inf": [1]} for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")},
            "nested_cv": [1],
        }, "perQuerySlotHits": {
            arm: {"0.25": [[True]], "inf": [[True]]}
            for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
        }}
        mip_rows = [
            {"space": "Q_full67", "qIdx": 0, "alphaKey": ak, "slotCovered": [True]}
            for ak in ("0.25", "inf")
        ]
        with tempfile.TemporaryDirectory() as tmp:
            result = experiments._log_slot_failures([rec], layers, Path(tmp) / "failures.jsonl", mip_rows)
        tax = result["n1MissedSlotTaxonomy"]
        self.assertEqual(tax["alpha025"]["spaceSeparableNavFailed"], 0)
        self.assertEqual(tax["alphaInf"]["spaceSeparableNavFailed"], 0)

    def test_mip_separable_slot_is_failure_if_no_deployable_arm_recovers(self) -> None:
        rec = {
            "corpus": "en", "userId": "u", "queryId": "q", "categoryKey": "en:c",
            "nPool": 21, "nGold": 1,
            "goldPool": np.vstack([np.zeros((20, 1), dtype=bool), np.ones((1, 1), dtype=bool)]),
            "slotInfo": [{"slotIdx": 0, "inFullCorpus": True, "inPool": True,
                          "bestOrderRefRank": 21, "bestSEffRank": 21, "minAlphaSlot": 0.0}],
        }
        layers = {"perQueryHits": {
            **{arm: {"0.25": [0], "inf": [0]} for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")},
            "nested_cv": [0],
        }, "perQuerySlotHits": {
            arm: {"0.25": [[False]], "inf": [[False]]}
            for arm in ("L1_global_cv", "L2_category_cv", "L3_best_cv")
        }}
        mip_rows = [
            {"space": "Q_full67", "qIdx": 0, "alphaKey": ak, "slotCovered": [True]}
            for ak in ("0.25", "inf")
        ]
        with tempfile.TemporaryDirectory() as tmp:
            result = experiments._log_slot_failures([rec], layers, Path(tmp) / "failures.jsonl", mip_rows)
        tax = result["n1MissedSlotTaxonomy"]
        self.assertEqual(tax["alpha025"]["spaceSeparableNavFailed"], 1)
        self.assertEqual(tax["alphaInf"]["spaceSeparableNavFailed"], 1)


if __name__ == "__main__":
    unittest.main()
