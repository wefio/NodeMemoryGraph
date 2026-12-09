import unittest

import numpy as np
from scipy.sparse import csr_matrix

from common import rank_descending
from adaptive_qkv import (CAP_MS, LANE_IDS, ROOTS, STATIC_NAMES, Executor, Novelty, Rules, catalogue,
                          expand, route_signature, scale_columns)
from adaptive_qkv_replay import transfer_mip_intervals
from qkv_kernels import OffsetMatch


class AdaptiveQkvTest(unittest.TestCase):
    def test_zero_extension_and_independent_scaling(self):
        raw = np.arange(35., dtype=float).reshape(7, 5)
        u, _ = scale_columns(raw)
        weight = np.arange(5.)
        expanded, _ = scale_columns(np.column_stack((raw * np.arange(1., 6.) + 30, np.eye(7))))
        np.testing.assert_allclose(u @ weight, expanded @ np.r_[weight, np.zeros(7)])
        np.testing.assert_array_equal(rank_descending(u @ weight),
                                      rank_descending(expanded @ np.r_[weight, np.zeros(7)]))

    def test_routing_covariance_is_basis_rotation_invariant(self):
        raw = np.random.default_rng(222).normal(size=(20, len(STATIC_NAMES)))
        basis = np.eye(raw.shape[1])[:2]
        weights = np.array([[.2, 3.], [1., -.5]])
        rot = np.array([[0., -1.], [1., 0.]])
        first = route_signature(raw, weights @ basis)
        second = route_signature(raw, (weights @ rot.T) @ (rot @ basis))
        np.testing.assert_allclose(first, second)

    def test_residual_rejects_span_and_preserves_new_response(self):
        x = np.eye(5)
        mat = Novelty(x[:, :2])
        take, ratios = mat.add(np.column_stack((2 * x[:, 0] + x[:, 1], x[:, 3])))
        self.assertLess(ratios[0], 1e-10)
        self.assertGreater(ratios[1], .8)
        np.testing.assert_array_equal(take[:, 0], x[:, 3])

    def test_literal_taps_match_batched_address_gather(self):
        graph = csr_matrix([[0, 1, 0, 0], [1, 0, 1, 0], [0, 1, 0, 0], [0, 0, 0, 0]])
        match = OffsetMatch(graph, [0, 1, 2, 0])
        ids = np.array([2, 0, 3, 1])
        raw = np.random.default_rng(67).normal(size=(4, len(STATIC_NAMES)))
        execute = Executor(match, ids, {}, lambda: None)
        tap = [b for b in catalogue(2) if b.kind == "tap"]
        got = execute.taps(tap, raw)
        reference = match.gather(raw[np.ix_(ids, LANE_IDS)])[np.argsort(ids)]
        want = np.column_stack([reference[:, delta + 2, j] for delta, j in [b.expression for b in tap]])
        np.testing.assert_array_equal(got, want)

    def test_scheduler_takes_distinct_roots(self):
        rules = Rules(catalogue(2))
        p = rules.priority(np.ones((len(STATIC_NAMES), 2)))
        used = np.zeros(len(rules.branches), dtype=bool)
        a = rules.choose(p, used, 4, 0)
        used[a] = True
        b = rules.choose(p, used, 4, 4)
        self.assertEqual(len(set(a + b)), 8)

    def test_time_cap_charges_initial_observer_and_preserves_fixed_budget(self):
        class Probe:
            def execute(self, branches, base):
                return np.zeros((len(base), len(branches))), len(branches)

        raw = np.ones((5, len(STATIC_NAMES)))
        rule = Rules(catalogue(0))
        a = {"A": np.ones((1, len(STATIC_NAMES)))}
        x, timed, info = expand(raw, rule, Probe(), a, None, "A", "once", (), CAP_MS + 1)
        self.assertIs(timed, raw)
        self.assertEqual(x.shape, raw.shape)
        self.assertEqual(info["roots"], ROOTS)
        self.assertEqual(info["timedRoots"], 0)

    def test_mip_intervals_transfer_in_opposite_directions(self):
        rows = [{"index": 0, "arm": arm, "lower": lo, "upper": hi}
                for arm, lo, hi in (("fixed67", 4, 6), ("joint/phased", 2, 6), ("full", 3, 5))]
        transfer_mip_intervals(rows)
        self.assertEqual([(r["nestedLower"], r["nestedUpper"]) for r in rows], [(4, 5)] * 3)


if __name__ == "__main__":
    unittest.main()
