import Init

def innovationSum (pieces : List Int) : Int := pieces.sum

-- A fixed target gives additive increments for disjoint projected columns.
theorem local_updates_equal_batched (score : Int) (first later : List Int) :
    score + innovationSum (first ++ later) = (score + innovationSum first) + innovationSum later := by
  simp [innovationSum, List.sum_append, Int.add_assoc]

theorem zero_innovation_preserves_score (score : Int) : score + innovationSum [] = score := by
  simp [innovationSum]

theorem center_of_difference (x y mx my : Int) :
    (x - y) - (mx - my) = (x - mx) - (y - my) := by omega

#print axioms local_updates_equal_batched
#print axioms zero_innovation_preserves_score
#print axioms center_of_difference
