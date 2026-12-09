import unittest

import numpy as np

from common import rank_descending
from adaptive_qkv import STATIC_NAMES, Rules, catalogue
from inherited_qkv import Allocation, inherited_observation, innovated_scores, known_base_difference, split_roots


class InheritedQkvTest(unittest.TestCase):
    def test_zero_innovation_keeps_inherited_ranking(self):
        raw = np.random.default_rng(22).normal(size=(35, len(STATIC_NAMES)))
        a, b = np.eye(raw.shape[1])[:1], np.eye(raw.shape[1])[1:4]
        obs = inherited_observation(raw, {"A": a, "joint": b}, np.arange(len(raw)), np.ones(len(raw)))
        augmented = innovated_scores(obs.scores, obs.hits, np.empty((len(raw), 0)))
        np.testing.assert_array_equal(augmented, obs.scores)
        np.testing.assert_array_equal(rank_descending(augmented[:, obs.selected]),
                                      rank_descending(obs.scores[:, obs.selected]))

    def test_disjoint_local_updates_equal_batched_innovation(self):
        q = np.linalg.qr(np.random.default_rng(22).normal(size=(15, 3)))[0]
        old = np.linspace(-1., 1., 15)[:, None]
        target = old > 0
        together = innovated_scores(old, target, q)
        one = innovated_scores(old, target, q[:, :1]) - old
        two = innovated_scores(old, target, q[:, 1:]) - old
        np.testing.assert_allclose(together, old + one + two, atol=1e-14)
        np.testing.assert_allclose(innovated_scores(old, np.ones_like(target), q), old)

    def test_probe_ids_match_even_after_learning(self):
        rule = Rules(catalogue(2))
        priority = np.ones((len(rule.branches), 2))
        neutral = Allocation(rule, priority)
        learned = Allocation(rule, priority)
        used = np.zeros(len(rule.branches), dtype=bool)
        first = learned.choose(rule, priority, used, 0, True)
        np.testing.assert_array_equal(first, neutral.choose(rule, priority, used, 0, False))
        used[first] = True
        for i in first:
            learned.update(i, [0.])
        plain = neutral.choose(rule, priority, used, 1, False)
        adapt = learned.choose(rule, priority, used, 1, True)
        np.testing.assert_array_equal(plain[:2], adapt[:2])
        self.assertEqual(len(set(adapt)), 4)
        self.assertFalse(np.any(used[adapt]))

    def test_bundle_does_not_displace_other_root_ownership(self):
        branches = catalogue(2)
        ids = [len(branches) - 1, 0, next(i for i, b in enumerate(branches) if b.kind == "tap")]
        raw = np.arange(20.).reshape(4, 5)
        out = dict(split_roots([(i, branches[i]) for i in ids], raw))
        np.testing.assert_array_equal(out[ids[1]], raw[:, :1])
        np.testing.assert_array_equal(out[ids[2]], raw[:, 1:2])
        np.testing.assert_array_equal(out[ids[0]], raw[:, 2:])

    def test_symbolic_filter_preserves_probe_but_blocks_further_base_differences(self):
        rule = Rules(catalogue(2))
        priors = np.array([[100.] if known_base_difference(b) else [1.] for b in rule.branches])
        allocation = Allocation(rule, priors)
        used = np.zeros(len(rule.branches), dtype=bool)
        unfiltered = allocation.choose(rule, priors, used, 0, True)
        filtered = allocation.choose(rule, priors, used, 0, True, skip_known_span=True)
        np.testing.assert_array_equal(filtered[:2], unfiltered[:2])
        self.assertTrue(any(known_base_difference(rule.branches[i]) for i in unfiltered[2:]))
        self.assertTrue(all(not known_base_difference(rule.branches[i]) for i in filtered[2:]))


if __name__ == "__main__":
    unittest.main()
