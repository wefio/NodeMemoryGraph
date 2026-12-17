"""Run with the optional readout study dependencies."""
import unittest

import numpy as np

from readout_competition import FIXED, fit_gate, measure, predict


class ReadoutCompetitionTest(unittest.TestCase):
    def test_stable_cutoff_and_best_match_per_label(self):
        scores = np.ones(21)
        q = dict(y=scores, evidence=[[20, 0, 1], [], [20], [19]])
        hits, mrr, _ = measure(q, scores)
        self.assertEqual(hits.tolist(), [True, False, False, True])
        self.assertEqual(mrr, 1)
        with self.assertRaises(ValueError):
            measure(q, scores[:-1])

    def test_gate_needs_strict_gain_and_minimum_support(self):
        def row(high):
            return dict(signals=[int(high)], results={
                key: (np.array([key == ("anchor" if high else "full")]),)
                for key in FIXED
            })
        rows = [row(False)] * 20 + [row(True)] * 20
        # The first quartile already separates the two groups.
        self.assertEqual(fit_gate(rows), dict(signal=0, threshold=0., low="full", high="anchor"))
        self.assertEqual(fit_gate(rows[:-1])["high"], "full")
        self.assertEqual(fit_gate(rows[:20])["high"], "full")

    def test_clipping_and_upper_triangle_order(self):
        model = dict(mean=[1, 0], std=[1, 1], linear=[1, 2, 3], quad=[0, 0, 0, 1, 2, 3],
                     hidden=[[1, -1]], bias=[0], output=[2], intercept=1)
        result = predict(model, np.array([[7., 2.]]))
        self.assertEqual(result["linear"][0], 15)
        self.assertEqual(result["quad"][0], 44)
        self.assertAlmostEqual(result["tiny"][0], 1 + 2 * np.tanh(2))


if __name__ == "__main__":
    unittest.main()
