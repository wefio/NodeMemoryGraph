"""Unit tests for PR #222 Round 2 shared Q/M property space, masks, relations, and metrics."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

import numpy as np
from scipy.sparse import csr_matrix

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import evaluate_order, stage1_ceiling
from shared_property_space import (
    build_shared_4x4_from_primitives,
    compute_addressing_pool_channels,
    compute_relation_and_interactions,
    extract_query_shared_properties,
    extract_store_shared_properties,
    score_nested_ablation,
)


class _DummyContent:
    """Minimal Content-compatible stub for deterministic unit testing."""

    def __init__(self, raw: csr_matrix, queries: dict[str, list[int]]) -> None:
        self.raw = raw
        self.length = np.asarray(raw.sum(axis=1), dtype=np.float64).ravel()
        self.df = np.asarray(raw.getnnz(axis=0), dtype=np.float64)
        norm = 1.0 - 0.75 + 0.75 * self.length / max(1e-9, float(self.length.mean()))
        self.tf = csr_matrix(raw.multiply(1.0 / norm[:, None]))
        self.x = self.tf.copy()
        self.x.data = (2.2 * self.x.data) / (self.x.data + 1.2)
        n = raw.shape[0]
        eye = csr_matrix(np.eye(n, dtype=np.float64))
        self.relations = {"turn": eye, "session": eye, "node": eye, "time": eye}
        self.queries = queries


class SharedPropertySpaceTests(unittest.TestCase):
    """Verify extractor parity, mask isolation, sparse-dense parity, permutation invariance, and metrics."""

    def _make_fixture(self):
        raw = csr_matrix(
            np.array(
                [
                    [2.0, 1.0, 0.0, 0.0, 0.0],
                    [0.0, 1.0, 1.0, 0.0, 0.0],
                    [0.0, 0.0, 0.0, 3.0, 1.0],
                    [1.0, 0.0, 0.0, 0.0, 1.0],
                ],
                dtype=np.float64,
            )
        )
        content = _DummyContent(raw, {"q1": [0, 1], "q_empty": [-1]})
        snapshot = {
            "ordinal": [0, 1, 2, 3],
            "statementCharacters": [100, 80, 120, 60],
        }
        row = {
            "id": "q1",
            "idOrder": [0, 1, 2, 3],
            "queryInfo": [float(np.log1p(100)), float(np.log1p(3)), 0, 0, 0, 0, 0],
            "temporal": {
                "query": {"kind": "bounded", "interval": [100, 110]},
                "candidates": [
                    {"event": [104, 105], "mentions": []},
                    {"event": [150, 151], "mentions": []},
                    {"event": [90, 91], "mentions": [[102, 106]]},
                    {"event": None, "mentions": []},
                ],
            },
        }
        return snapshot, content, row

    def test_identical_extractor_parity_query_vs_memory(self) -> None:
        args = dict(
            char_len=np.array([100.0]),
            has_char_len=np.array([1.0]),
            distinct_terms=np.array([2.0]),
            term_mass=np.array([3.0]),
            l2_tf=np.array([np.sqrt(5.0)]),
            idf_mean=np.array([1.5]),
            idf_max=np.array([2.0]),
            idf_std=np.array([0.5]),
            idf_mass=np.array([3.0]),
            idf_l2=np.array([np.sqrt(5.0)]),
            rare_share=np.array([0.5]),
            has_terms=np.array([True]),
            temp_center=np.array([105.0]),
            temp_span_days=np.array([10.0]),
            temp_is_bounded=np.array([1.0]),
            mention_count=np.array([1.0]),
            has_temp=np.array([1.0]),
            t_min=90.0,
            t_span=60.0,
        )
        q_mat, q_mask = build_shared_4x4_from_primitives(**args)
        m_mat, m_mask = build_shared_4x4_from_primitives(**args)
        self.assertTrue(np.array_equal(q_mat, m_mat))
        self.assertTrue(np.array_equal(q_mask, m_mask))

    def test_mask_isolation_missing_char_and_missing_temp(self) -> None:
        snapshot, content, row = self._make_fixture()
        sp = extract_store_shared_properties(snapshot, content, row)

        row_zh = {k: v for k, v in row.items() if k != "queryInfo"}
        row_zh["temporal"] = {"query": None, "candidates": row["temporal"]["candidates"]}
        q_4x4, q_mask, _, _, _ = extract_query_shared_properties(row_zh, content, sp)
        self.assertEqual(q_mask[0, 0, 0], 0.0)
        self.assertEqual(q_mask[0, 0, 3], 0.0)
        self.assertTrue(np.all(q_mask[0, 3, :] == 0.0))
        self.assertEqual(q_4x4[0, 0, 0], 0.0)

        rel_zh = compute_relation_and_interactions(row_zh, content, np.arange(4), sp)
        self.assertTrue(np.all(rel_zh["r_temp"] == 0.0))
        self.assertTrue(np.all(rel_zh["r_mat"][:, 3] == 0.0))

    def test_sparse_vs_dense_lexical_relation_parity(self) -> None:
        snapshot, content, row = self._make_fixture()
        sp = extract_store_shared_properties(snapshot, content, row)
        rel = compute_relation_and_interactions(row, content, np.arange(4), sp)

        q_idf = sp.term_idf[[0, 1]]
        m0_bin = np.array([1.0, 1.0])
        expected_cov_q2m = float(np.dot(m0_bin, q_idf) / q_idf.sum())
        expected_prec_m2q = float(np.dot(m0_bin, q_idf) / sp.m_idf_mass[0])
        self.assertAlmostEqual(rel["r_lex"][0, 4], expected_cov_q2m, places=12)
        self.assertAlmostEqual(rel["r_lex"][0, 5], expected_prec_m2q, places=12)
        self.assertAlmostEqual(rel["r_lex"][0, 6], expected_cov_q2m - expected_prec_m2q, places=12)
        self.assertAlmostEqual(rel["r_lex"][2, 4], 0.0, places=12)
        self.assertAlmostEqual(rel["r_temp"][2, 3], 1.0, places=12)
        self.assertAlmostEqual(rel["r_temp"][3, 3], 0.0, places=12)

    def test_permutation_invariance_and_a2_query_constant_invariance(self) -> None:
        snapshot, content, row = self._make_fixture()
        sp = extract_store_shared_properties(snapshot, content, row)
        inv0 = np.array([0, 1, 2, 3], dtype=np.int64)
        perm = np.array([2, 0, 3, 1], dtype=np.int64)

        rel0 = compute_relation_and_interactions(row, content, inv0, sp)
        relp = compute_relation_and_interactions(row, content, perm, sp)
        self.assertTrue(np.allclose(rel0["r_core"][perm], relp["r_core"], atol=1e-12))
        self.assertTrue(np.allclose(rel0["r_cross"][perm], relp["r_cross"], atol=1e-12))

        rng = np.random.default_rng(42)
        vals67 = rng.uniform(0.0, 1.0, size=(4, 67))
        curves = np.ones((26, 5), dtype=np.float64)
        addr, rscores, _ = compute_addressing_pool_channels(content, inv0, rel0, sp)
        sc_map, _ = score_nested_ablation(vals67, curves, rel0, addr, rscores)
        for mode in ("p90", "tidf_cont", "tidf_dedup"):
            self.assertLess(
                float(np.max(np.abs(sc_map[f"A2_plus_Q__{mode}"] - sc_map[f"A1_67__{mode}"]))),
                1e-12,
            )

    def test_anyhit_allhit_and_stage1_ceiling_metrics(self) -> None:
        gold = np.array(
            [
                [True, False],
                [False, False],
                [False, True],
                [False, False],
            ]
        )
        order = np.array([0, 1, 3, 2], dtype=np.int64)
        sizes = np.array([100, 100, 100, 100], dtype=np.int64)
        ev = evaluate_order(order, gold, sizes)
        self.assertEqual(ev["hits@5"], 2.0)
        self.assertEqual(ev["any@5"], 1.0)
        self.assertEqual(ev["all@5"], 1.0)
        ceil = stage1_ceiling(gold, order, pool_limit=2)
        self.assertEqual(ceil["fullCeilingHits"], 2.0)
        self.assertEqual(ceil["poolCeilingHits"], 1.0)
        self.assertEqual(ceil["poolCeilingAny"], 1.0)
        self.assertEqual(ceil["poolCeilingAll"], 0.0)


if __name__ == "__main__":
    unittest.main()
