"""Unit tests for PR #223 Round 3 internal operator removal, continuous replacement, & simplification."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import prod_anchors  # noqa: E402,F401
from replacement_ablation import align_to_target, replay_internal_production, verify_and_extract_groups


class ReplacementAblationTests(unittest.TestCase):
    def test_14_component_to_5_group_reconstruction_and_alignment(self) -> None:
        rng = np.random.default_rng(22330)
        comps = rng.normal(size=(30, 14))
        feats = np.column_stack((
            comps[:, 0] + comps[:, 1],
            comps[:, 2:7].sum(axis=1),
            comps[:, 7],
            comps[:, 8:11].sum(axis=1),
            comps[:, 11:14].sum(axis=1),
        ))
        chk = verify_and_extract_groups(feats, comps)
        self.assertLess(chk["maxErr"], 1e-12)

        g = rng.normal(loc=5.0, scale=2.5, size=30)
        f = feats[:, 3]
        aligned = align_to_target(g, f)
        self.assertAlmostEqual(float(np.mean(aligned)), float(np.mean(f)), places=11)
        self.assertAlmostEqual(float(np.std(aligned)), float(np.std(f)), places=11)

        # Constant target -> constant aligned output equal to mu(f)
        const_f = np.full(30, 1.25)
        aligned_c = align_to_target(g, const_f)
        np.testing.assert_allclose(aligned_c, const_f, atol=1e-12)

    def test_static_curve_fast_path_equals_25slot_replay(self) -> None:
        rng = np.random.default_rng(22331)
        feats = rng.normal(size=(45, 5))
        c0 = rng.uniform(0.1, 1.0, size=(1, 5))
        curves_const = np.repeat(c0, 26, axis=0)
        tie = np.arange(45, dtype=np.int64)
        fast_ord = replay_internal_production(feats, curves_const, tie, tie, is_identity=False)

        # Explicit 25-slot greedy replay with the identical constant curve
        used = np.zeros(45, dtype=bool)
        slow_ord = np.empty(45, dtype=np.int64)
        for k in range(25):
            sc = feats @ curves_const[k]
            cand = np.flatnonzero(~used)
            pick = int(cand[np.lexsort((tie[cand], -sc[cand]))[0]])
            used[pick] = True
            slow_ord[k] = pick
        rem = np.flatnonzero(~used)
        slow_ord[25:] = rem[np.lexsort((tie[rem], -(feats[rem] @ curves_const[25])))]
        np.testing.assert_array_equal(fast_ord, slow_ord)


if __name__ == "__main__":
    unittest.main()
