/-
  PR #226 Algebraic Invariants for Spherical Scale Invariance, Box Bounds, and Adaptive Gates.
  Note: Algebraic operator invariants do NOT imply live retrieval recall gains.
-/

theorem scale_invariant_cross_ratio
    (c u m : Int) :
    (c * u) * m = u * (c * m) := by
  rw [Int.mul_assoc, Int.mul_comm c (u * m)]
  rw [Int.mul_assoc, Int.mul_comm m c]

theorem clip_box_upper_bound
    (alpha raw : Int) :
    min alpha (max (-alpha) raw) ≤ alpha := by
  omega

theorem clip_box_lower_bound
    (alpha raw : Int)
    (ha : 0 ≤ alpha) :
    -alpha ≤ min alpha (max (-alpha) raw) := by
  omega

theorem adaptive_gate_bounded
    (alpha_max gate denom : Int)
    (ha : 0 ≤ alpha_max)
    (hg1 : gate ≤ denom) :
    alpha_max * gate ≤ alpha_max * denom := by
  exact Int.mul_le_mul_of_nonneg_left hg1 ha

theorem adaptive_zero_alpha_exact_zero
    (gate : Int) :
    0 * gate = 0 := by
  omega
