from pathlib import Path
import shutil
import tempfile
import unittest

import numpy as np

from effective_rank_opt import Study
from tensor_budget import BudgetStudy, KS, Kernel, build_kernel, canonical_supports, replay_budget, weight_menu
from unified_tensor import joint_profiles


def reference_masks(planes, curves, weights, links, overlap, gold):
    selected = []
    remaining = np.arange(len(gold))
    association = np.zeros(len(gold))
    duplicate = np.zeros(len(gold))
    for slot in range(min(25, len(gold))):
        values = curves[slot] @ planes + weights[0] * association - weights[1] * duplicate
        index = int(np.argmax(values[remaining]))
        winner = remaining[index]
        selected.append(winner)
        remaining = np.delete(remaining, index)
        association = np.maximum(association, links[winner])
        duplicate = np.maximum(duplicate, overlap[winner])
    tail = curves[25] @ planes + weights[0] * association - weights[1] * duplicate
    selected.extend(remaining[np.argsort(-tail[remaining], kind="stable")])
    return np.asarray([np.bitwise_or.reduce(gold[selected[:k]]) for k in KS])


def random_case():
    rnd = np.random.default_rng(19)
    size = 79
    planes = np.ascontiguousarray(rnd.integers(-16, 17, (8, 5, size)) / 8)
    curves = np.ascontiguousarray(np.column_stack((np.ones(26), rnd.integers(0, 9, (26, 4)) / 8)))
    weights = np.ascontiguousarray(rnd.integers(0, 5, (len(planes), 2)) / 4)
    links = np.ascontiguousarray(rnd.integers(0, 2, (size, size), dtype=np.uint8))
    overlap = np.ascontiguousarray(rnd.integers(0, 5, (size, size)) / 4)
    gold = np.zeros(size, dtype=np.uint64)
    gold[[0, 9, 17, 42, 78]] = [1, 2, 1, 4, 8]
    return planes, curves, weights, links, overlap, gold


class BudgetTests(unittest.TestCase):
    def test_nested_menu_retains_old_profiles_and_supports(self):
        old, _ = joint_profiles()
        menu = weight_menu()
        np.testing.assert_array_equal(menu[:len(old)], old)
        masks = {tuple(row) for row in old != 0}
        self.assertEqual({tuple(row) for row in menu != 0}, masks)

    def test_support_projection_merges_only_inactive_columns(self):
        supports = np.asarray([0, 1, 2, 3, 4, 5, 6, 7], dtype=np.uint64)
        canonical = canonical_supports(supports, np.uint64(5))
        np.testing.assert_array_equal(canonical, [0, 1, 0, 1, 4, 5, 4, 5])

    @unittest.skipUnless(shutil.which("g++"), "C++ compiler unavailable")
    def test_native_matches_serial_head_and_frozen_state_tail(self):
        args = random_case()
        planes, curves, weights, links, overlap, gold = args
        expected = np.vstack([reference_masks(p, curves, w, links, overlap, gold)
                              for p, w in zip(planes, weights, strict=True)])
        with tempfile.TemporaryDirectory() as directory:
            kernel = Kernel(build_kernel(Path(directory), "g++"))
            np.testing.assert_array_equal(kernel.replay_masks(*args), expected)
            hits = np.array([[0, 1, 1, 2], [0, 0, 1, 1], [0, 0, 0, 1]])
            common = (hits, np.array([0, 1, 2, 3], dtype=np.uint64),
                      np.array([0, 0, 1]), np.array([2, 1, 1]), ("a", "b"))
            faster = BudgetStudy(*common, kernel=kernel)
            direct = Study(*common)
            for retained in range(4):
                self.assertEqual(faster.loss(retained), direct.loss(retained))
            # The DLL must be released before Windows removes the temporary directory.
            if hasattr(kernel.library, "_handle"):
                import sys
                if sys.platform == "win32":
                    import _ctypes
                    _ctypes.FreeLibrary(kernel.library._handle)

    def test_saturation_skips_only_when_both_objectives_are_certified(self):
        class ProofKernel:
            def replay_masks(self, planes, *_):
                self.count += len(planes)
                return np.full((len(planes), len(KS)), 3, dtype=np.uint64)

        n = 4
        extracted = (np.zeros((n, 39)), np.zeros((n, 19)), np.zeros((n, n), dtype=np.uint8),
                     np.zeros((n, n)), np.ones((26, 5)), np.array([[True, True]] * n), 0)
        profiles = np.zeros((3, 60))
        reps = np.zeros(3, dtype=int)
        proof = ProofKernel()
        proof.count = 0
        best, reach, _, first = replay_budget(proof, extracted, profiles, reps, 1, 1, 0)
        new_best, new_reach, _, second = replay_budget(proof, extracted, profiles, reps, 1, 3, 1, (best, reach))
        self.assertEqual((first, second, proof.count), (1, 0, 1))
        np.testing.assert_array_equal((best, reach), (new_best, new_reach))


if __name__ == "__main__":
    unittest.main()
