"""Unit tests verifying zero write amplification and exact Content parity for QueryTimePostingsIndex."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
SCORECARD_DIR = STUDY_DIR.parent / "scorecard-study"
for p in (STUDY_DIR, SCORECARD_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from tensor_operators import Content
from write_amplification_study import QueryTimePostingsIndex


class WriteAmplificationTests(unittest.TestCase):
    """Verify O(|terms(d)|) single-doc mutation and exact query-time parity vs Content."""

    def _make_snapshot(self):
        return {
            "vocabularySize": 5,
            "frequencies": [
                [[0, 2], [1, 1]],
                [[1, 3], [2, 1]],
                [[2, 1], [3, 2], [4, 1]],
                [],
                [[0, 1], [4, 2]],
            ],
            "turn": [[1], [0, 2], [1], [], [2]],
            "session": [0, 0, 1, 1, 2],
            "node": [0, 0, 1, 1, 2],
            "day": [10, 10, 12, None, 15],
            "queries": [
                ["q1", [0, 1, -1]],
                ["q2", [2, 4]],
            ],
        }

    def test_single_edit_touches_only_one_row_and_matches_rebuilt_content(self) -> None:
        # Note: Content requires symmetric turn edges; use valid undirected turn list
        snap = self._make_snapshot()
        snap["turn"] = [[1], [0, 2], [1], [], []]

        c0 = Content(snap)
        qi = QueryTimePostingsIndex(snap)

        # Verify initial parity across direct & all 4 neighbor channels
        for q_id, q_terms in snap["queries"]:
            _ = q_id
            w0 = c0.weights(q_terms)
            d0 = c0.x @ w0
            nb0 = c0.neighbors.project(w0, d0)
            d_qt, nb_qt, _ = qi.score_query(q_terms, from_csc=False)
            self.assertLess(float(np.max(np.abs(d_qt - d0))), 1e-12)
            self.assertLess(float(np.max(np.abs(nb_qt - nb0))), 1e-12)

        # Mutate 1 term in doc 0 -> Content shifts 4 non-empty rows due to avgdl!
        snap_edited = {**snap, "frequencies": [[[0, 3], [1, 1]], *snap["frequencies"][1:]]}
        c1 = Content(snap_edited)
        changed_rows_old = int(np.sum(np.max(np.abs((c1.x - c0.x).toarray()), axis=1) > 0.0))
        self.assertEqual(changed_rows_old, 4)

        stats = qi.edit_term_count(0, 0, +1.0)
        self.assertEqual(stats["rows_touched"], 1)

        # Query-time postings index STILL matches freshly rebuilt Content c1 to 1e-12!
        for _, q_terms in snap["queries"]:
            w1 = c1.weights(q_terms)
            d1 = c1.x @ w1
            nb1 = c1.neighbors.project(w1, d1)
            d_qt, nb_qt, _ = qi.score_query(q_terms, from_csc=False)
            self.assertLess(float(np.max(np.abs(d_qt - d1))), 1e-12)
            self.assertLess(float(np.max(np.abs(nb_qt - nb1))), 1e-12)


if __name__ == "__main__":
    unittest.main()
