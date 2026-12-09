"""Unit tests for analytic reachability bounds and unified-pool space MILP."""
from __future__ import annotations

from itertools import combinations
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import __init__  # noqa: F401
from common import rank_descending
from reachability_bounds import (
    best_rank_lower_bound,
    box_bound_exact,
    slot_reachable_relaxed,
    solve_space_mip,
)


def _bruteforce_box_bound(s: np.ndarray, cover: np.ndarray, k: int, eps: float, tol: float = 1e-12) -> int:
    """Enumerate all subsets S of size min(K, N) checking min_S(s)+eps >= max_{not S}(s)-eps - tol."""
    n, _ = cover.shape
    k_eff = min(k, n)
    if n <= k_eff:
        return int(cover.any(axis=0).sum())
    if eps <= 0.0:
        order = rank_descending(s)
        return int(cover[order[:k_eff]].any(axis=0).sum())
    if not np.isfinite(eps):
        return max(
            int(cover[np.array(comb, dtype=np.int64)].any(axis=0).sum())
            for comb in combinations(range(n), k_eff)
        )

    best = 0
    all_idx = set(range(n))
    for comb in combinations(range(n), k_eff):
        in_set = np.array(comb, dtype=np.int64)
        out_set = np.array(sorted(all_idx - set(comb)), dtype=np.int64)
        min_in = float(np.min(s[in_set])) + eps
        max_out = float(np.max(s[out_set])) - eps
        if min_in >= max_out - tol:
            hits = int(cover[in_set].any(axis=0).sum())
            if hits > best:
                best = hits
    return best


class TestReachabilityBounds(unittest.TestCase):
    def test_exact_box_bound_matches_bruteforce_and_properties(self) -> None:
        rng = np.random.default_rng(22501)
        for _trial in range(40):
            n = int(rng.integers(5, 11))
            k = int(rng.integers(1, min(5, n + 1)))
            n_slots = int(rng.integers(1, 5))
            s = rng.normal(0.0, 1.0, size=n)
            cover = rng.random((n, n_slots)) < 0.28
            pool_cov = int(cover.any(axis=0).sum())

            prev_cov = -1
            span = float(np.ptp(s))
            for eps in (0.0, 0.05, 0.25, 0.5, 1.0, span / 2.0 + 0.1, float("inf")):
                box = box_bound_exact(s, cover, k, eps)
                slot = slot_reachable_relaxed(s, cover, k, eps)
                bf = _bruteforce_box_bound(s, cover, k, eps)
                self.assertEqual(box["coverage"], bf)
                self.assertGreaterEqual(box["coverage"], prev_cov)
                self.assertLessEqual(box["coverage"], slot["coverage"])
                self.assertLessEqual(slot["coverage"], pool_cov)
                prev_cov = box["coverage"]

            # 2*eps > range(s) => score barrier vanishes: R_slot == R_pool and R_box == R_box(inf)
            wide_eps = span * 0.51 + 1e-3
            wide_slot = slot_reachable_relaxed(s, cover, k, eps=wide_eps)
            wide = box_bound_exact(s, cover, k, eps=wide_eps)
            inf_box = box_bound_exact(s, cover, k, eps=float("inf"))
            self.assertEqual(wide_slot["coverage"], pool_cov)
            self.assertEqual(wide["coverage"], inf_box["coverage"])
            if k >= n_slots:
                self.assertEqual(wide["coverage"], pool_cov)

    def test_mip_invariants_and_inseparable_vectors(self) -> None:
        rng = np.random.default_rng(22502)
        for _trial in range(10):
            n = 28
            k = 6
            n_slots = 4
            s = rng.normal(0.0, 1.0, size=n)
            s = (s - s.mean()) / max(1e-6, s.std())
            x = rng.normal(0.0, 0.25, size=(n, 5))
            cover = rng.random((n, n_slots)) < 0.22

            res0 = solve_space_mip(s, x, cover, k=k, alpha=0.0)
            base_cov = int(cover[rank_descending(s)[:k]].any(axis=0).sum())
            self.assertEqual(res0["coverage"], base_cov)
            self.assertTrue(res0["optimal"])

            for alpha in (0.1, 0.35, 1.0, float("inf")):
                box = box_bound_exact(s, cover, k, eps=alpha)
                mip = solve_space_mip(s, x, cover, k=k, alpha=alpha, w_bound=20.0, time_limit=5.0)
                if not mip["infeasible"]:
                    self.assertLessEqual(mip["coverage"], box["coverage"])
                    self.assertLessEqual(mip["coverage"], mip["dualUpperBound"])

        # Identical feature vectors on gold vs non-gold pair cannot be separated even at alpha = inf
        n = 10
        k = 2
        s = np.linspace(10.0, 1.0, n)
        x = np.eye(n, 3, dtype=np.float64)
        # Candidate 9 (lowest base score) has the exact same vector as candidate 0 & 1 (highest scores)
        x[9] = x[0].copy()
        cover = np.zeros((n, 1), dtype=bool)
        cover[9, 0] = True  # only candidate 9 is gold, sharing identical x with top-2 distractors 0 & 1
        x[1] = x[0].copy()
        # Note candidates 0 and 1 have higher base score AND identical x to candidate 9:
        # s[0]+w0 > s[1]+w0 > s[9]+w0 for ALL w! So candidate 9 can NEVER beat both 0 and 1!
        mip_inf = solve_space_mip(s, x, cover, k=k, alpha=float("inf"), w_bound=50.0, time_limit=5.0)
        box_inf = box_bound_exact(s, cover, k=k, eps=float("inf"))
        self.assertEqual(box_inf["coverage"], 1)
        self.assertEqual(mip_inf["coverage"], 0)
        self.assertLess(mip_inf["coverage"], box_inf["coverage"])

    def test_best_rank_lower_bound_ties_and_inf(self) -> None:
        s = np.array([5.0, 4.0, 4.0, 2.0, 0.0])
        lb0 = best_rank_lower_bound(s, eps=0.0)
        self.assertTrue(np.array_equal(lb0, np.array([1, 2, 2, 4, 5])))
        # 2*eps = 1.0 -> at index 3 (s=2.0), s_j > 3.0 matches [5.0, 4.0, 4.0] => rank 4; at index 1 (s=4.0), s_j > 5.0 => rank 1
        lb_half = best_rank_lower_bound(s, eps=0.5)
        self.assertTrue(np.array_equal(lb_half, np.array([1, 1, 1, 4, 5])))
        lb_inf = best_rank_lower_bound(s, eps=float("inf"))
        self.assertTrue(np.array_equal(lb_inf, np.ones(5, dtype=np.int64)))


if __name__ == "__main__":
    unittest.main()
