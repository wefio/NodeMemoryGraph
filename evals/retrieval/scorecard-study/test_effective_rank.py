from fractions import Fraction
from itertools import product
import unittest

import numpy as np

from dynamic_selection import select
from effective_rank import DIRECTIONS, OLD, profiles, greedy
from effective_rank_opt import Study


class EffectiveRankTests(unittest.TestCase):
    def test_menu_contains_baseline_and_every_pair(self):
        weights, base = profiles()
        self.assertEqual(weights.shape[1], len(DIRECTIONS))
        np.testing.assert_array_equal(weights[0], 0)
        np.testing.assert_array_equal(weights[1, :OLD], 1)
        np.testing.assert_array_equal(weights[1, OLD:], 0)
        pairs = (weights[:base] != 0).sum(axis=1) == 2
        self.assertEqual(pairs.sum(), len(DIRECTIONS) * (len(DIRECTIONS) - 1) // 2)
        self.assertLess(base, len(weights))

    def test_stateful_replay_matches_existing_greedy(self):
        base = np.array([[3, 2, 2, 1], [0, 1, 1, 0], [1, 0, 0, 0]], dtype=float)
        link = np.eye(4, k=2, dtype=bool) | np.eye(4, k=-2, dtype=bool)
        overlap = np.eye(4, k=1) + np.eye(4, k=-1)
        weights = np.array([[0, 0], [1, 0], [0, 1], [1, 1]], dtype=float)
        bank = np.broadcast_to(base[:, None], (3, len(weights), 4)).copy()
        np.testing.assert_array_equal(greedy(bank, weights, link, overlap), select(base, link, overlap, weights))

    def test_rank_against_exhaustive_search(self):
        masks = np.array([0, 1, 2, 4, 8, 3, 12, 12], dtype=np.uint64)
        # Equal scores can hit different labels. The second label on q0
        # can be supplied by either conjunction, but never by a singleton.
        labels = np.asarray([
            [[1, 0], [1, 0], [1, 0], [0, 0], [0, 0], [1, 1], [1, 1], [1, 1]],
            [[0, 0], [1, 0], [0, 1], [0, 0], [0, 0], [1, 0], [1, 0], [0, 1]],
            [[0, 0], [0, 0], [0, 0], [0, 0], [1, 0], [0, 0], [1, 0], [1, 0]],
        ], dtype=bool)
        packed = np.packbits(labels, axis=2)
        study = Study(labels.sum(axis=2), masks, np.array([0, 0, 1]), np.array([2, 2, 1]), tuple("abcd"))
        self.assertEqual(study.ablate(1 << 1, packed)["unreachableLabels"], 0)
        self.assertEqual(study.ablate(1 << 3, packed)["affectedQueries"], 1)
        for epsilon in (Fraction(0), Fraction(1, 16), Fraction(1, 8), Fraction(1, 2), Fraction(1)):
            feasible = [sum(bits) for bits in product((0, 1), repeat=4)
                        if study.loss(sum(bit << i for i, bit in enumerate(bits))) <= epsilon * study.denominator]
            result = study.solve(epsilon, packed, 10)
            self.assertEqual((result["lower"], result["upper"]), (min(feasible), min(feasible)))

    def test_recall_and_evidence_identity_can_differ(self):
        labels = np.array([[[0, 0], [1, 0], [0, 1]]], dtype=bool)
        study = Study(labels.sum(axis=2), np.array([0, 1, 2], dtype=np.uint64),
                      np.array([0]), np.array([2]), ("a", "b"))
        packed = np.packbits(labels, axis=2)
        self.assertEqual(study.ablate(1, packed)["loss"], 0)
        self.assertEqual(study.ablate(1, packed)["unreachableLabels"], 1)
        result = study.solve(Fraction(0), packed, 10)
        self.assertEqual((result["lower"], result["upper"], result["witnessUnreachableLabels"]), (1, 1, 1))

    def test_projected_support_varies_by_query(self):
        # The same two-column profile can be replayed with just a on q0
        # and just b on q1. A globally retained set must still cover both.
        hits = np.array([[0, 1], [0, 1]])
        masks = np.array([[0, 1], [0, 2]], dtype=np.uint64)
        study = Study(hits, masks, np.array([0, 0]), np.array([1, 1]), ("a", "b"))
        packed = np.packbits(hits[:, :, None], axis=2)
        self.assertEqual(study.score(1), 0.5)
        self.assertEqual(study.ablate(2, packed)["affectedQueries"], 1)
        self.assertEqual(study.solve(Fraction(0), packed, 10)["lower"], 2)
        self.assertEqual(study.solve(Fraction(1, 2), packed, 10)["upper"], 1)

    def test_budget_just_below_a_rational_threshold(self):
        hits = np.column_stack((np.zeros(3, dtype=int), np.eye(3, dtype=int)))
        masks = np.array([0, 1, 2, 4], dtype=np.uint64)
        study = Study(hits, masks, np.zeros(3, dtype=int), np.ones(3, dtype=int), ("a", "b", "c"))
        packed = np.packbits(hits[:, :, None], axis=2)
        epsilon = Fraction(2, 3) - Fraction(1, 100_000_000)
        result = study.solve(epsilon, packed, 10)
        self.assertEqual((result["lower"], result["upper"]), (2, 2))


if __name__ == "__main__":
    unittest.main()
