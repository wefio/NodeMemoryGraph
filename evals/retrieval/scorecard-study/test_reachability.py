"""Focused controls for the fixed-prefix certificates and dominance bounds."""
from fractions import Fraction
import unittest

import numpy as np

from prefix_lp import decide, prefix_region
from reachability import componentwise_blocked, exact_order, possible_candidates


class ReachabilityTest(unittest.TestCase):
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
