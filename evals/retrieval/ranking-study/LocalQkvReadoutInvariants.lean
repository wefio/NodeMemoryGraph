import Init

-- Exact two-share identity on a common denominator. Induction gives finite sums.
theorem source_mass (w a b d : Int) (h : a + b = d) :
    w * a + w * b = w * d := by
  rw [← Int.mul_add, h]

-- Splitting a share across two copies of the same response preserves the score.
theorem split_duplicate (x a b : Int) : x * a + x * b = x * (a + b) := by
  rw [Int.mul_add]

-- Squared-budget marginal with a common denominator, before division by C².
theorem quadratic_marginal (used size : Int) :
    (used + size) * (used + size) - used * used = size * (2 * used + size) := by
  rw [Int.add_mul, Int.mul_add, Int.mul_add, Int.mul_comm used size, Int.mul_add]
  rw [← Int.mul_assoc size 2 used, Int.mul_comm size 2, Int.mul_assoc 2 size used]
  omega

#print axioms source_mass
#print axioms split_duplicate
#print axioms quadratic_marginal
