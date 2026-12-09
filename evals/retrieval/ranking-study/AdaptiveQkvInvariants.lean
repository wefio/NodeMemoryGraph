import Init

def responseDot (pairs : List (Int × Int)) : Int :=
  (pairs.map fun p => p.1 * p.2).sum

theorem zero_extend_preserves_response (old : List (Int × Int)) (fresh : List Int) :
    responseDot (old ++ fresh.map (fun x => (x, 0))) = responseDot old := by
  have h : (fresh.map (fun _ => (0 : Int))).sum = 0 := by
    induction fresh with
    | nil => simp
    | cons _ _ ih => simp [ih]
  simp [responseDot, List.map_append, List.map_map, Function.comp_def, List.sum_append, h]

theorem candidatewise_common_shift_preserves_order (s₁ s₂ shift : Int) :
    s₁ - shift ≤ s₂ - shift ↔ s₁ ≤ s₂ := by
  omega

#print axioms zero_extend_preserves_response
#print axioms candidatewise_common_shift_preserves_order
