"""Focused controls for the fixed-prefix certificates and dominance bounds."""
from fractions import Fraction
import unittest

import numpy as np

from geometry import geometry_counts, ranks_from_scores
from local_axis import affine_scores, rank_affine, sweep
from scorecards import profile_prefixes
from widening import measure_cohort, profile_sets
from prefix_lp import decide, prefix_region
from reachability import componentwise_blocked, exact_order, possible_candidates


class ReachabilityTest(unittest.TestCase):
    def test_axis_sweep_visits_evidence_only_selected_at_an_exact_tie(self):
        atoms = list(sweep([[0, -1, 1]], [[1, 2, 0]], Fraction(0), Fraction(2)))
        self.assertEqual(
            [(a.lower, a.upper, a.prefix) for a in atoms],
            [(0, 0, [2]), (0, 1, [2]), (1, 1, [0]), (1, 2, [1]), (2, 2, [1])],
        )
        self.assertEqual(atoms[2].entering_tie, [1, 2, 0])

    def test_axis_sweep_tracks_a_change_after_earlier_winner_removal(self):
        a = np.array([[9, 0], [1, 0], [0, 1]], dtype=float)
        curves = np.ones((2, 2))
        intercepts, slopes = affine_scores(a, curves, coordinate=0)
        atoms = list(sweep(intercepts, slopes, Fraction(0), Fraction(2)))
        self.assertEqual(atoms[2].entering_tie, [2, 1, 2])
        self.assertEqual(rank_affine(intercepts, slopes, Fraction(1)), [0, 1])
        self.assertEqual(atoms[3].prefix, [0, 2])

    def test_axis_prefix_cells_match_an_exhaustive_pairwise_arrangement(self):
        rng = np.random.default_rng(921)
        lo, hi = Fraction(1, 4), Fraction(4)
        for _ in range(8):
            a, b = rng.integers(-3, 4, size=(2, 3, 4)).tolist()
            cuts = {lo, hi}
            for offsets, slopes in zip(a, b):
                for i in range(4):
                    for j in range(i):
                        if slopes[i] != slopes[j]:
                            crossing = Fraction(offsets[i] - offsets[j], slopes[j] - slopes[i])
                            if lo < crossing < hi:
                                cuts.add(crossing)
            ordered = sorted(cuts)
            atoms = list(sweep(a, b, lo, hi))
            for x in ordered + [(low + high) / 2 for low, high in zip(ordered, ordered[1:])]:
                actual = [atom.prefix for atom in atoms
                          if atom.lower < x < atom.upper or atom.lower == atom.upper == x]
                self.assertEqual(actual, [rank_affine(a, b, x)])

    def test_prefix_solver_accepts_independent_component_box(self):
        a = np.zeros((2, 13))
        a[0, 0] = 2
        a[1, 12] = 1
        curves = np.ones((1, 13))
        self.assertEqual(decide(prefix_region(a, curves, [1], box=(0.25, 4)))["status"], "feasible")
        proof = decide(prefix_region(a, curves, [1], box=(0.5, 1.5)))
        self.assertEqual(proof["status"], "infeasible")
        self.assertTrue(proof["certificate"]["irreducibleClosedSupport"])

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
