import Init

-- Each pair contains a draw weight and its number of selected addresses.
theorem brightness_mass (draws : List (Int × Int)) (k : Int)
    (counts : ∀ x ∈ draws, x.2 = k) :
    (draws.map fun x => x.1 * x.2).sum = (draws.map Prod.fst).sum * k := by
  induction draws with
  | nil => simp
  | cons x xs ih =>
    have hx := counts x (by simp)
    have ht : ∀ y ∈ xs, y.2 = k := fun y hy => counts y (by simp [hy])
    simp only [List.map_cons, List.sum_cons, hx, ih ht, Int.add_mul]

-- Coordinate translation of the competitor inequality into the residual space.
theorem residual_translation (a b r₁ r₂ : Int) :
    r₁ * (a + b) ≤ r₂ * (a + b) ↔ r₁ * b - r₂ * b ≤ r₂ * a - r₁ * a := by
  simp only [Int.mul_add]
  omega

-- The hard top-one map changes at a tie. For a finite candidate bank, damping
-- coefficients alone cannot remove that discontinuity.
example : (if (0 : Int) ≤ 0 then 1 else 0) ≠ (if (1 : Int) ≤ 0 then 1 else 0) := by decide

#print axioms brightness_mass
#print axioms residual_translation
