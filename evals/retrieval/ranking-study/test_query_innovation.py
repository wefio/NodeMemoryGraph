import unittest

import numpy as np

from common import rank_descending
from inherited_qkv import projected_correction
from query_innovation import evidence_turnover, property_fit
from shared_property_space import R_MAT_NAMES


class QueryInnovationTest(unittest.TestCase):
    def test_query_only_target_can_reverse_a_previously_winning_candidate(self):
        old = np.array([1., .1, -.1, -1.])
        axis = .5 * np.array([1., -1., -1., 1.])
        # A query-side preference for the middle candidates, independent of rank.
        target = np.array([0., 1., 1., 0.])
        delta = projected_correction(old[:, None], target[:, None], axis[:, None])[:, 0]
        self.assertAlmostEqual(float(old @ delta), 0.)
        self.assertEqual(int(rank_descending(old + delta)[0]), 1)
        self.assertEqual(int(rank_descending(old)[0]), 0)

    def test_no_projection_from_a_target_in_the_old_response_span(self):
        old = np.array([1., .1, -.1, -1.])
        axis = .5 * np.array([1., -1., -1., 1.])
        result = projected_correction(old[:, None], old[:, None], axis[:, None])
        np.testing.assert_allclose(result, 0., atol=1e-14)

    def test_property_missingness_is_neutral(self):
        cols = np.zeros((3, len(R_MAT_NAMES)))
        cols[:, R_MAT_NAMES.index("mat_neg_l2")] = [-1., 0., -3.]
        rel = {"r_mat": cols, "q_mask": np.ones((1, 1, 1)), "m_mask": np.array([[[1.]], [[0.]], [[1.]]])}
        np.testing.assert_array_equal(property_fit(rel), [1., 0., -1.])
        rel["q_mask"][:] = 0.
        np.testing.assert_array_equal(property_fit(rel), np.zeros(3))

    def test_same_evidence_in_another_candidate_is_not_a_rescue(self):
        gold = np.array([[True, False], [True, False], [False, True], [False, False]])
        duplicate = evidence_turnover(np.array([0, 3, 1, 2]), np.array([1, 3, 0, 2]), gold, 2)
        self.assertEqual(duplicate["enteredEvidenceCandidates"], 1)
        self.assertEqual(duplicate["gainedLabels"], 0)
        rescue = evidence_turnover(np.array([0, 3, 1, 2]), np.array([1, 2, 0, 3]), gold, 2)
        self.assertEqual(rescue["gainedLabels"], 1)
        self.assertEqual(rescue["lostLabels"], 0)


if __name__ == "__main__":
    unittest.main()
