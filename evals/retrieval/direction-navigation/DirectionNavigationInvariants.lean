/-
  PR #225 Algebraic Invariants for Analytic Rank Reachability Under Bounded Score Perturbations.
  Note: Algebraic reachability lemmas do NOT imply live retrieval recall gains.
-/

theorem unbreakable_pair_margin
    (s_j s_i delta_j delta_i eps : Int)
    (h_eps_j : -eps ≤ delta_j)
    (h_eps_i : delta_i ≤ eps)
    (h_gap : 2 * eps < s_j - s_i) :
    s_i + delta_i < s_j + delta_j := by
  omega

theorem tight_perturbation_zero_margin
    (s_j s_i eps : Int)
    (h_gap : 2 * eps < s_j - s_i) :
    s_i + eps < s_j - eps := by
  omega

theorem zero_perturbation_preserves_strict_order
    (s_j s_i : Int)
    (h_gt : s_i < s_j) :
    s_i + 0 < s_j + 0 := by
  omega

theorem eps_monotone_unbreakable_pair
    (s_j s_i eps_lo eps_hi : Int)
    (h_le : eps_lo ≤ eps_hi)
    (h_hi : 2 * eps_hi < s_j - s_i) :
    2 * eps_lo < s_j - s_i := by
  omega

theorem bounded_perturbation_implies_nonnegative_margin
    (delta : Int)
    (h_abs : -delta ≤ 0 ∧ delta ≤ 0) :
    delta = 0 := by
  omega
