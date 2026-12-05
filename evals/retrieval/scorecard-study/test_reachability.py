"""Focused controls for the fixed-prefix certificates and dominance bounds."""
from fractions import Fraction
import unittest

import numpy as np

from geometry import geometry_counts, ranks_from_scores
from scorecards import profile_prefixes
from widening import measure_cohort, profile_sets
from prefix_lp import decide, prefix_region
from reachability import componentwise_blocked, exact_order, possible_candidates


class ReachabilityTest(unittest.TestCase):
    def test_wider_positive_box_can_turn_a_blocked_direction_into_a_witness(self):
        components = np.tile([1.0, 1.0, 0.0], (21, 1))
        components[-1] = [0.8, 0.0, 0.3]
        curves = np.ones((20, 3))
        profiles = np.array([[1.0, 1.0], [0.25, 4.0], [1.0, 16.0]])
        frame = curves, profiles, [np.arange(n) for n in (1, 2, 3, 3)]
        gold = np.zeros((21, 1), dtype=bool)
        gold[-1, 0] = True
        hits = gold[profile_prefixes(components, curves, profiles)].any(axis=1)
        np.testing.assert_array_equal(
            hits, gold[profile_prefixes(components, curves, profiles, groups=np.array([0, 1, 1]))].any(axis=1),
        )
        levels, axis = measure_cohort(components, frame, hits, gold, np.array([True]))
        self.assertEqual([len(witnessed) for _, witnessed, _ in levels], [0, 1, 1, 1])
        self.assertEqual([int(upper.sum()) for upper, _, _ in levels], [0, 1, 1, 1])
        self.assertEqual(axis.tolist(), [[False], [True]])
        layouts = profile_sets(np.ones((20, 5)))
        self.assertTrue(all(np.all(frame[1][ids[0]] == 1) for frame in layouts.values() for ids in frame[2]))

    def test_split_terms_can_lift_dominance_and_supply_replay_witness(self):
        components = np.tile([1.0, 0.75, 0.25], (21, 1))
        components[-1] = [1, 0.1, 0.8]
        gold = np.zeros((21, 1), dtype=bool)
        gold[-1, 0] = True
        curves = np.ones((20, 3))
        grouped = np.column_stack((components[:, 0], components[:, 1:].sum(axis=1)))
        self.assertTrue(componentwise_blocked(grouped, np.array([20]))[0])
        profiles = np.array([[0.5, 1.5]])
        prefix = ranks_from_scores(components @ (curves * [1, 0.5, 1.5]).T)
        self.assertEqual(prefix[0], 20)
        counts, cases = geometry_counts(
            components, curves, profiles, np.array([prefix]), gold, np.array([True]),
        )
        self.assertEqual(counts, {
            "cohort": 1, "dominanceEscaped": 1, "stableDominanceEscaped": 1,
            "boxScreenSurvivors": 1, "witnessedEvidence": 1,
        })
        self.assertEqual(cases[0]["witnessProfile"], 0)

    def test_exact_tie_uses_input_order(self):
        a = np.zeros((21, 5))
        b = np.ones((20, 5))
        self.assertEqual(exact_order(a, b, np.ones(4)), list(range(20)))
        self.assertEqual(decide(prefix_region(a, b, [0]))["status"], "feasible")
        proof = decide(prefix_region(a, b, [1]))["certificate"]
        self.assertEqual(proof["kind"], "no-positive-margin")
        self.assertEqual(Fraction(proof["rhs"]), 0)
        self.assertGreater(Fraction(proof["marginCoefficient"]), 0)

    def test_local_preference_can_conflict_with_full_prefix(self):
        a = np.array([[-1.2, 1, 0, 0, 0], [0, 0, 0, 0, 0], [.8, -1, 0, 0, 0]])
        b = np.ones((20, 5))
        self.assertEqual(decide(prefix_region(a, b, [0, 2], last_only=True))["status"], "feasible")
        proof = decide(prefix_region(a, b, [0, 2]))["certificate"]
        self.assertEqual(proof["kind"], "closed-farkas")
        self.assertLess(Fraction(proof["rhs"]), 0)
        self.assertTrue(proof["irreducibleClosedSupport"])
        self.assertEqual({r["row"][0] for r in proof["support"]}, {0, 1})

    def test_twenty_robust_outrankers_exclude_candidate(self):
        a = np.zeros((22, 5))
        a[:20, 0] = 1
        a[20, 0] = 2
        self.assertEqual(possible_candidates(a, np.ones((20, 5)), [20, 21]).tolist(), [True, False])
        self.assertEqual(componentwise_blocked(a, [20, 21]).tolist(), [False, True])

    def test_box_endpoint_certificate_uses_exact_rational_rows(self):
        a = np.array([[2, 0, 0, 0, 0], [0, 1, 0, 0, 0]])
        proof = decide(prefix_region(a, np.ones((20, 5)), [1]))["certificate"]
        self.assertLess(Fraction(proof["rhs"]), 0)
        self.assertTrue(proof["irreducibleClosedSupport"])
        self.assertEqual({r["row"][0] for r in proof["support"]}, {-1, 0})


if __name__ == "__main__":
    unittest.main()
