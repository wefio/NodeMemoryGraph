from datetime import date
import unittest

import numpy as np

from temporal import DAY_ZERO, cutoff_score, interval_features, query_grain, temporal_columns, token_features


class TemporalFeaturesTest(unittest.TestCase):
    def test_interval_lengths_and_asymmetric_coverage(self):
        endpoint, query, record = interval_features((10, 20), (12, 14))
        self.assertLess(endpoint, 1)
        self.assertEqual(query, 0.2)
        self.assertEqual(record, 1)
        self.assertEqual(interval_features((10, 20), (20, 21))[1:], (0, 0))

    def test_tbm25_exact_tokens_and_month_grain(self):
        start = date(2024, 2, 1).toordinal() - DAY_ZERO
        q = (start, start + 29)
        docs = [[(start + 5, start + 6)], [q, q], [(start - 1, start + 3)], []]
        self.assertEqual(query_grain(q), "month")
        exact, rare = token_features(q, docs)
        np.testing.assert_array_equal(exact, [0, 1, 0, 0])
        grain, scores = token_features(q, docs, "month")
        np.testing.assert_array_equal(grain, [1, 1, 0, 0])
        self.assertGreater(scores[0], 0)
        self.assertLess(scores[0], scores[1])
        self.assertGreater(rare[1], scores[1])
        np.testing.assert_array_equal(scores[2:], [0, 0])

    def test_cutoff_uses_direction_and_does_not_invent_missing_dates(self):
        self.assertEqual(cutoff_score("before", (11, 12), (10, 14)), 0.25)
        self.assertEqual(cutoff_score("after", (11, 12), (10, 14)), 0.5)
        self.assertEqual(cutoff_score("asOf", (11, 12), (10, 14)), 0.5)
        scope, columns = temporal_columns({
            "query": {"kind": "after", "interval": (11, 12)},
            "candidates": [{"event": None, "mentions": []}, {"event": (13, 14), "mentions": []}],
        })
        self.assertEqual(scope, "after")
        np.testing.assert_array_equal(columns["event.cutoff"], [0, 1])
        self.assertTrue(all(not np.any(v) for a, v in columns.items() if a != "event.cutoff"))


if __name__ == "__main__":
    unittest.main()
