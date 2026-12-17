import unittest

from response_equivalence import matrices, rankings


class ResponseAudit(unittest.TestCase):
    def test_affine_and_constant(self):
        row = dict(dataset="a", names=["x", "y", "constant"],
                   rows=[[1, 7, 2], [2, 9, 2], [3, 11, 2]])
        report = matrices([row, dict(row, dataset="b")])
        self.assertEqual(report["pooled"]["rank"], 1)
        self.assertIsNone(report["reconstruction"]["constant"])
        self.assertAlmostEqual(report["reconstruction"]["y"]["heldOut"], 0)
        with self.assertRaises(ValueError):
            matrices([row, dict(row, names=["y", "x", "constant"])])

    def test_no_self_fit_or_prediction_from_score(self):
        row = dict(dataset="a", names=["x", "full"], rows=[[1, 1], [2, 2]])
        report = matrices([row, dict(row, dataset="b", rows=[[2, 1], [1, 2]])])
        self.assertAlmostEqual(report["reconstruction"]["full"]["heldOut"], 4)
        self.assertAlmostEqual(report["reconstruction"]["x"]["heldOut"], 1)

    def test_net_zero_is_not_parity(self):
        a = ["q", [1, None], [[1, None]], "a"]
        b = ["q", [None, 1], [[None, 1]], "b"]
        data = dict(arms=["a", "b"], budget=4096, corpora={"test": [[a], [b]]},
                    fields=["questionId", "goldRanks", "budgetGoldRanks", "rankedIdsDigest"])
        counts = rankings(data, 20)["pairs"][0]["total"]
        for key in ("gained", "lost", "idsChanged", "goldChanged", "budgetChanged"):
            self.assertEqual(counts[key], 1)
        b[0] = "wrong"
        with self.assertRaises(ValueError):
            rankings(data, 20)

    def test_order_can_change_without_membership_or_gold_changes(self):
        fields = ["questionId", "goldRanks", "budgetGoldRanks", "rankedIdsDigest",
                  "memberDigest", "scoreDigest"]
        a = ["q", [1], [[1]], "abc", "same", "scores"]
        b = ["q", [1], [[1]], "acb", "same", "scores"]
        data = dict(arms=["a", "b"], budget=4096, corpora={"test": [[a], [b]]}, fields=fields)
        counts = rankings(data, 20)["pairs"][0]["total"]
        self.assertEqual(counts["idsChanged"], 1)
        for key in ("membersChanged", "scoreSequenceChanged", "goldChanged"):
            self.assertEqual(counts[key], 0)
        b[4] = None
        with self.assertRaises(ValueError):
            rankings(data, 20)


if __name__ == "__main__":
    unittest.main()
