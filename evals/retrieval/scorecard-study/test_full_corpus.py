from itertools import product
import unittest

import numpy as np

from effective_rank import OLD
from full_corpus import COARSE, DEFAULT_PROFILE, DIRECTIONS, FINE, full_profiles, threshold_counts


class FullCorpusTests(unittest.TestCase):
    def test_coarse_signals_can_be_removed_and_reweighted_independently(self):
        weights = full_profiles()
        self.assertEqual(weights.shape[1], 44)
        self.assertEqual(DIRECTIONS[-3:], COARSE)
        np.testing.assert_array_equal(weights[0], 0)
        default = np.r_[np.ones(OLD), np.zeros(len(FINE) - OLD)]
        np.testing.assert_array_equal(weights[DEFAULT_PROFILE], np.r_[default, 1, 1, 1])
        matching = {tuple(row[-3:]) for row in weights if np.array_equal(row[:len(FINE)], default)}
        self.assertTrue(set(product((0, 1), repeat=3)).issubset(matching))
        for i in range(3):
            expected = [1, 1, 1]
            expected[i] = 4
            self.assertIn(tuple(expected), matching)

    def test_coverage_audit_tracks_new_and_missing_gold_identities(self):
        old = {"id": "test", "goldCount": 3, "features": [[0], [0]], "matches": [[0], [1]], "order": [0, 1]}
        full = {**old, "matches": [[2], [1]]}
        self.assertEqual(threshold_counts(full, old, [0, 1]), [2, 2, 2, 2, 2, 1, 1])


if __name__ == "__main__":
    unittest.main()
