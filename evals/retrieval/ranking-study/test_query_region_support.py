import unittest
from types import SimpleNamespace

import numpy as np
from scipy.sparse import csr_matrix

from query_region import overlap
from query_region_support_replay import anchor_bands, support_regions


class QuerySupportTest(unittest.TestCase):
    def test_tied_addresses_share_support_and_anchors_conserve_mass(self):
        s, a = anchor_bands(np.array([0., 2., 2., -1.]))
        self.assertEqual(s[1], s[2])
        np.testing.assert_array_equal(a[1], a[2])
        self.assertAlmostEqual(a.sum(), 1.)
        np.testing.assert_allclose(a.sum(axis=1), s / s.sum())
        self.assertFalse(anchor_bands(np.ones(4))[1].any())

    def test_permutation_graph_boundary_and_no_self_support(self):
        adj = csr_matrix([[1., 0., 1.], [0., 1., 0.], [0., 0., 1.]])
        content = SimpleNamespace(relations={k: adj for k in ("turn", "session", "time")})
        ids = np.array([2, 0, 1])
        values = np.array([[0., 0., 0.], [2., 0., 0.], [-1., 0., 0.]])
        item = {"ids": ids, "inv": np.argsort(ids), "row": {"coarse": values}}
        regions = support_regions(item, content)
        semantic = regions["semantic"]
        np.testing.assert_allclose(semantic.values[:, 0], [.5, 5./6., 1./6.])
        graph = regions["structure"]
        self.assertAlmostEqual(graph.query @ graph.weights, 1.)
        measured, _ = overlap(graph, graph.values)
        np.testing.assert_allclose(measured["coverage"], [0., 0., 5./9.])
        np.testing.assert_array_equal(graph.observed.any(axis=1), [False, False, True])
        np.testing.assert_array_equal(adj.diagonal(), np.ones(3))


if __name__ == "__main__":
    unittest.main()
