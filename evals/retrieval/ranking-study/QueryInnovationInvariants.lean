import Init

theorem correction_overturns_pair (old₁ old₂ change₁ change₂ : Int) :
    old₂ + change₂ < old₁ + change₁ ↔ old₂ - old₁ < change₁ - change₂ := by
  omega

-- Adding a shared offset changes neither prerequisite.
theorem correction_pair_shift_invariant (old₁ old₂ change₁ change₂ shift : Int) :
    old₂ + change₂ < old₁ + change₁ ↔
      old₂ + shift + change₂ < old₁ + shift + change₁ := by
  omega

#print axioms correction_overturns_pair
#print axioms correction_pair_shift_invariant
