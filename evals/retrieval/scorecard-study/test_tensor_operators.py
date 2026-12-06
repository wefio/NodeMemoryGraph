from itertools import combinations
import unittest

import numpy as np

from neighbor_tensor import padded_neighbors, score_shell
from neighborhood import normalized_terms
from tensor_operators import (Content, diffuse, exchange, local_diffusion, objective,
                              safe_top_k, solve_diffusion, truncated_diffusion)
from unified_tensor import NAMES, ORIGINAL, SET_CONFIGS, exact_coverage, joint_profiles, selection_summary


def content_fixture():
    return Content({
        "frequencies": [[[0, 2]], [[0, 1], [1, 2]], [[1, 1]], [[2, 2]]],
        "vocabularySize": 3, "turn": [[1], [0, 2], [1], []],
        "session": [0, 0, 0, 1], "node": [1, 1, 2, 2], "day": [1, 3, 15, 29], "queries": [],
    })


class TensorOperatorTests(unittest.TestCase):
    def test_cached_neighbor_contractions_equal_query_broadcast(self):
        content = content_fixture()
        observed = {"lengths": [2, 3, 1, 2], "frequencies": [[2, 0], [1, 2], [0, 1], [0, 0]],
                    "neighbors": [[1], [0, 2], [1], []]}
        weights = content.weights([0, 1])
        cached = content.neighbors.project(weights, content.x @ weights)
        expanded, _ = score_shell(normalized_terms(observed), padded_neighbors(observed["neighbors"]))
        np.testing.assert_allclose(cached, np.column_stack(expanded)[:, [1, 2, 4, 3]], atol=1e-14)
        np.testing.assert_allclose(content.turn_content @ weights,
                                   content.relations["turn"] @ (content.x @ weights), atol=1e-14)

    def test_series_matches_sparse_solve_and_bounds_truncation(self):
        content = content_fixture()
        turn, time = (content.relations[name] for name in ("turn", "time"))
        signal = np.asarray([4., 2., -1., 3.])
        projected, bound, _, snapshots = diffuse(turn, signal, probes=(1, 4, 8))
        expected = solve_diffusion(turn, signal)
        self.assertLessEqual(np.max(np.abs(expected - projected)), bound + 1e-13)
        for values, error in snapshots.values():
            self.assertLessEqual(np.max(np.abs(expected - values)), error + 1e-13)
            if safe_top_k(values, error, 2):
                self.assertEqual(set(values.argsort()[-2:]), set(expected.argsort()[-2:]))
        self.assertFalse(np.allclose(turn @ (time @ signal), time @ (turn @ signal)))
        self.assertFalse(safe_top_k(np.array([1., 0.95, 0.94]), 0.01, 2))

    def test_local_diffusion_reuses_weights_at_dependency_boundary(self):
        turn = content_fixture().relations["turn"]
        signal = np.arange(8, dtype=float).reshape(4, 2)
        for h, count in ((0, 1), (1, 2), (2, 3), (8, 3)):
            local, visited = local_diffusion(turn, signal, [0], h)
            np.testing.assert_allclose(local, truncated_diffusion(turn, signal, h)[[0]], atol=1e-14)
            self.assertEqual(visited, count)

    def test_set_exchange_preserves_budget_and_improves_known_objective(self):
        scores = np.array([2., 1.9, 1.2])
        duplicate = np.array([[0., 1., 0.], [1., 0., 0.], [0., 0., 0.]])
        terms = np.array([[1, 0], [1, 0], [0, 1]], dtype=bool)
        args = (scores, duplicate, terms, np.array([0.5, 0.5]), 1.0, 0.5)
        selected, swaps = exchange([0, 1], *args, budget=4)
        self.assertEqual((set(selected), swaps), ({0, 2}, 1))
        self.assertGreater(objective(selected, *args), objective([0, 1], *args))

    def test_hard_budget_ceiling_matches_exhaustive_membership(self):
        gold = np.array([[1, 0, 0, 1, 0], [1, 0, 1, 0, 0], [0, 1, 0, 0, 1]], dtype=bool)
        for k in (1, 2, 3):
            expected = max(gold[list(ids)].any(axis=0).sum() for ids in combinations(range(len(gold)), k))
            self.assertEqual(exact_coverage(gold, k), expected)

    def test_joint_menu_retains_prior_policies_and_combines_new_directions(self):
        menu, prior = joint_profiles()
        np.testing.assert_array_equal(menu[:prior, len(ORIGINAL):], 0)
        self.assertEqual(menu.shape[1], len(NAMES))
        self.assertTrue((np.count_nonzero(menu[prior:, len(ORIGINAL):], axis=1) > 1).any())

    def test_selection_can_keep_seed_when_scalar_exchange_loses_recall(self):
        data = {"fold": np.array([0, 4]), "gold": np.array([2, 2]), "corp_id": np.array([0, 0]),
                "sets": np.asarray([[2, *([1] * len(SET_CONFIGS))]] * 2),
                "swaps": np.ones((2, len(SET_CONFIGS)), dtype=int)}
        result = selection_summary(data)
        self.assertEqual(result["policyWithKeepSeedOption"], {"keepSeed": True})
        self.assertEqual(result["policyWithKeepSeedOptionHeldOut"], 1.0)


if __name__ == "__main__":
    unittest.main()
