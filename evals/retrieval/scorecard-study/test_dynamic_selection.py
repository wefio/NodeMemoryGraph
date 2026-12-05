import unittest

import numpy as np

from dynamic_selection import Pool, jaccard, possible_labels, select, state_terms, term_catalogue
from prefix_lp import decide


class DynamicSelectionTest(unittest.TestCase):
    def test_a_newly_selected_neighbor_can_change_the_next_winner(self):
        base = np.tile([3, 2, 1, 0], (3, 1))
        edges = np.zeros((4, 4), dtype=bool)
        edges[0, 2] = edges[2, 0] = True
        edges[2, 3] = edges[3, 2] = True
        similarity = np.zeros((4, 4))
        gold = np.array([[False], [False], [False], [True]])
        pool = Pool(base, edges, similarity, [0, 1, 2, 3], gold)
        weight = np.array([[4.0, 0.0]])
        dynamic = select(base, edges, similarity, weight)
        frozen = select(base, edges, similarity, weight, state_terms([0, 1, 2], edges, similarity))
        self.assertEqual(dynamic.tolist(), [[0, 2, 3]])
        self.assertEqual(frozen.tolist(), [[0, 2, 1]])
        path = dynamic[0].tolist()
        self.assertEqual(decide(pool.region("dynamic", path))["status"], "feasible")
        self.assertEqual(decide(pool.region("frozen", path))["status"], "infeasible")
        self.assertTrue(possible_labels(base, edges, similarity, gold)["Link"][0])

    def test_redundancy_pays_attention_to_an_already_selected_duplicate(self):
        similarity = jaccard(term_catalogue([[1, 2], [3]]), [0, 0, 1])
        np.fill_diagonal(similarity, 0)
        base = np.tile([3, 2, 1], (2, 1))
        prefixes = select(base, np.zeros((3, 3)), similarity, np.array([[0, 0], [0, 2]]))
        self.assertEqual(prefixes.tolist(), [[0, 1], [0, 2]])

    def test_state_independent_upper_screen_can_exclude_all_slots(self):
        base = np.tile([10.0, 10.0, 0.0], (2, 1))
        edges = np.array([[False, False, True], [False, False, False], [True, False, False]])
        similarity = np.array([[0, 1, 0], [1, 0, 0], [0, 0, 0]], dtype=float)
        gold = np.array([[False], [False], [True]])
        self.assertFalse(possible_labels(base, edges, similarity, gold)["Both"][0])


if __name__ == "__main__":
    unittest.main()
