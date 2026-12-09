import Init

def contract (xs : List (Int × Int)) : Int := (xs.map fun p => p.1 * p.2).sum

theorem contract_append (a b : List (Int × Int)) :
    contract (a ++ b) = contract a + contract b := by
  simp [contract, List.sum_append]

theorem matching_independence (read : Int → Int) (mask : Int → Bool)
    (h₁ h₂ : Int → Int) (offsets : List Int) :
    contract (offsets.map fun d => (h₁ d + h₂ d, if mask d then read d else 0)) =
      contract (offsets.map fun d => (h₁ d, if mask d then read d else 0)) +
      contract (offsets.map fun d => (h₂ d, if mask d then read d else 0)) := by
  induction offsets with
  | nil => simp [contract]
  | cons d ds ih =>
    simp only [contract, List.map_cons, List.sum_cons] at *
    rw [Int.add_mul, ih]
    omega

theorem shell_offset_equivalence (byDistance byOffset : Int → Int) (offsets : List Int)
    (weights : Int → Int) (same : ∀ d ∈ offsets, byDistance d = byOffset d) :
    contract (offsets.map fun d => (weights d, byDistance d)) =
      contract (offsets.map fun d => (weights d, byOffset d)) := by
  congr 1
  apply List.map_congr_left
  intro d hd
  simp [same d hd]

theorem chain_distance_offsets (root neighbor distance : Int) (h : 0 ≤ distance) :
    (if neighbor ≥ root then neighbor - root else root - neighbor) = distance ↔
      neighbor = root + distance ∨ neighbor = root - distance := by
  split <;> omega

-- In a three-vertex path, two ordinary uniform steps from the center return
-- to the center. Its exact distance-two shell is empty.
example : contract [(1, 8)] ≠ contract ([] : List (Int × Int)) := by decide

#print axioms matching_independence
#print axioms shell_offset_equivalence

/-- A fixed term coefficient can pass through linear contraction on the addressing axis. -/
theorem fixed_coefficient_contraction (scale : Int) (xs : List (Int × Int)) :
    contract (xs.map fun p => (p.1, scale * p.2)) = scale * contract xs := by
  induction xs with
  | nil => simp [contract]
  | cons p ps ih =>
      simp only [contract, List.map_cons, List.sum_cons] at *
      rw [ih, Int.mul_add, ← Int.mul_assoc, Int.mul_comm p.1 scale, Int.mul_assoc]

#print axioms fixed_coefficient_contraction

/-- Polynomial certificate for the reciprocal tangent remainder after clearing denominators. -/
theorem reciprocal_remainder_numerator (a d : Int) :
    (a + d) * (a - d) + d * d = a * a := by
  simp only [Int.add_mul, Int.mul_sub, Int.mul_comm d a]
  omega

/-- An invariant domain for each generator contains the action of every word. -/
theorem generator_word_closed {X : Type} (inside : X → Prop) (start : X)
    (generators : List (X → X)) (hstart : inside start)
    (closed : ∀ f ∈ generators, ∀ x, inside x → inside (f x)) :
    inside (generators.foldl (fun x f => f x) start) := by
  induction generators generalizing start with
  | nil => exact hstart
  | cons head tail ih =>
      apply ih (head start)
      · exact closed head (by simp) start hstart
      · intro f hf
        exact closed f (by simp [hf])

#print axioms reciprocal_remainder_numerator
#print axioms generator_word_closed

theorem binary_affine_on_support (f : Int → Int) (x : Int) (binary : x = 0 ∨ x = 1) :
    f x = f 0 + (f 1 - f 0) * x := by
  rcases binary with zero | one
  · simp [zero]
  · simp [one] <;> omega

theorem strict_margin_preserves_pair_order (sᵢ sⱼ bᵢ bⱼ eᵢ eⱼ : Int)
    (margin : sⱼ + bⱼ < sᵢ - bᵢ) (lower : -bᵢ ≤ eᵢ) (upper : eⱼ ≤ bⱼ) :
    sⱼ + eⱼ < sᵢ + eᵢ := by
  omega

#print axioms binary_affine_on_support
#print axioms strict_margin_preserves_pair_order
