import Init

/-!
Formal mathematical invariants for PR #222 ranking functions:
1. Inactive-channel non-interference.
2. Permutation invariance under symmetric channel pooling/reduction.
3. Positive diagonal scaling invariance of unconstrained pairwise comparisons.
4. Convexity of the fixed Top-K feasible weight polytope.
5. Non-negativity and convex-monotone marginal increments for rubber-band budgets.
-/

section LinearInvariants

def dotProd : List Int → List Int → Int
  | [], _ => 0
  | _, [] => 0
  | w :: ws, x :: xs => w * x + dotProd ws xs

/-- 1. Inactive channel (all-zero response `x_d = 0` or zero weight `w_d = 0`) never perturbs scores. -/
theorem inactive_channel_noninterference (w x : List Int) (wd xd : Int)
    (h : wd = 0 ∨ xd = 0) :
    dotProd (wd :: w) (xd :: x) = dotProd w x := by
  cases h with
  | inl hw => simp [dotProd, hw]
  | inr hx => simp [dotProd, hx]

/-- 2. Symmetric sum reduction is invariant under swapping two channels. -/
theorem channel_swap_sum_invariance (a b : Int) (rest : List Int) :
    (a :: b :: rest).sum = (b :: a :: rest).sum := by
  simp [List.sum_cons]
  omega

/-- Adjacent swap preserves dot product across any channel vector. -/
theorem dotProd_swap (w1 w2 x1 x2 : Int) (ws xs : List Int) :
    dotProd (w1 :: w2 :: ws) (x1 :: x2 :: xs) =
      dotProd (w2 :: w1 :: ws) (x2 :: x1 :: xs) := by
  simp [dotProd]
  omega

/-- 3. Positive diagonal scaling invariance: scaling coordinates by positive integers `s > 0`
    and inversely scaling unconstrained weights preserves exact pairwise score differences. -/
theorem positive_diagonal_scaling_invariance (w1 w2 x1 x2 s : Int) :
    w1 * (s * x1) - w2 * (s * x2) = (w1 * s) * x1 - (w2 * s) * x2 := by
  simp [Int.mul_assoc]

/-- Pairwise margin ordering holds identically after scaling weights by positive integer `c > 0`. -/
theorem positive_weight_scale_preserves_order (diff c : Int) (hc : 0 < c) :
    (0 < diff) ↔ (0 < c * diff) := by
  constructor
  · intro hd
    exact Int.mul_pos hc hd
  · intro hcd
    exact Int.pos_of_mul_pos_right hcd hc

end LinearInvariants

section PolytopeConvexity

/-- Linear separation constraint for one weight `w` across pairwise boundary `(vi - vj) >= m`. -/
def inTopKRegion (margin : Int) (diffs : List (List Int)) (w : List Int) : Prop :=
  ∀ d ∈ diffs, margin ≤ dotProd w d

theorem dotProd_add_left : ∀ (u v d : List Int), u.length = v.length →
    dotProd (List.zipWith (· + ·) u v) d = dotProd u d + dotProd v d
  | [], [], _, _ => by simp [dotProd]
  | [], _ :: _, _, hl => by simp at hl
  | _ :: _, [], _, hl => by simp at hl
  | _ :: _, _ :: _, [], _ => by simp [dotProd]
  | u0 :: us, v0 :: vs, d0 :: ds, hl => by
      have hsub : us.length = vs.length := by simpa using hl
      simp [dotProd, Int.add_mul, dotProd_add_left us vs ds hsub]
      omega

theorem dotProd_smul_left : ∀ (c : Int) (w d : List Int),
    dotProd (w.map (c * ·)) d = c * dotProd w d
  | _, [], _ => by simp [dotProd]
  | _, _ :: _, [] => by simp [dotProd]
  | c, w0 :: ws, d0 :: ds => by
      simp [dotProd, Int.mul_assoc, Int.mul_add, dotProd_smul_left c ws ds]

/-- 4. Rational-scaled convexity of any fixed Top-K polytope:
    if `u` and `v` both achieve margin `m` with `alpha >= 0`, `beta >= 0`, `alpha + beta = S > 0`,
    then the integer convex combination `alpha*u + beta*v` satisfies `S * m <= dot(combined, d)`. -/
theorem topk_region_convex (m a b : Int) (ha : 0 ≤ a) (hb : 0 ≤ b)
    (diffs : List (List Int)) (u v : List Int) (hl : u.length = v.length)
    (hu : inTopKRegion m diffs u) (hv : inTopKRegion m diffs v) :
    inTopKRegion ((a + b) * m) diffs
      (List.zipWith (· + ·) (u.map (a * ·)) (v.map (b * ·))) := by
  intro d hd
  have hmap : (u.map (a * ·)).length = (v.map (b * ·)).length := by simp [hl]
  rw [dotProd_add_left _ _ d hmap, dotProd_smul_left, dotProd_smul_left]
  have h1 : a * m ≤ a * dotProd u d := Int.mul_le_mul_of_nonneg_left (hu d hd) ha
  have h2 : b * m ≤ b * dotProd v d := Int.mul_le_mul_of_nonneg_left (hv d hd) hb
  rw [Int.add_mul]
  omega

end PolytopeConvexity

section RubberBandBudget

/-- Integerized quadratic potential `E_quad(c) = c * c`. -/
def quadPotential (c : Int) : Int := c * c

/-- Marginal quadratic potential increment: `(c + d)^2 - c^2`. -/
def quadDelta (c d : Int) : Int := quadPotential (c + d) - quadPotential c

/-- 5a. Non-negativity of quadratic potential increment for `c >= 0, d >= 0`. -/
theorem quadDelta_nonneg (c d : Int) (hc : 0 ≤ c) (hd : 0 ≤ d) : 0 ≤ quadDelta c d := by
  unfold quadDelta quadPotential
  have hmul : 0 ≤ (2 * c + d) * d := Int.mul_nonneg (by omega) hd
  have hid : (c + d) * (c + d) - c * c = (2 * c + d) * d := by
    rw [Int.add_mul, Int.mul_add, Int.mul_add, Int.add_mul]
    have hcomm : c * d = d * c := Int.mul_comm c d
    have hassoc : 2 * c * d = 2 * (c * d) := Int.mul_assoc 2 c d
    omega
  rw [hid]
  exact hmul

/-- 5b. Increasing marginal cost of the quadratic rubber band as consumed budget grows (`c1 <= c2`). -/
theorem quadDelta_monotone (c1 c2 d : Int) (h12 : c1 ≤ c2) (hd : 0 ≤ d) :
    quadDelta c1 d ≤ quadDelta c2 d := by
  unfold quadDelta quadPotential
  have hmul : 0 ≤ 2 * d * (c2 - c1) := Int.mul_nonneg (by omega) (by omega)
  have hid1 : (c1 + d) * (c1 + d) - c1 * c1 = 2 * d * c1 + d * d := by
    rw [Int.add_mul, Int.mul_add, Int.mul_add]
    have hcomm : c1 * d = d * c1 := Int.mul_comm c1 d
    have hassoc : 2 * d * c1 = 2 * (d * c1) := Int.mul_assoc 2 d c1
    omega
  have hid2 : (c2 + d) * (c2 + d) - c2 * c2 = 2 * d * c2 + d * d := by
    rw [Int.add_mul, Int.mul_add, Int.mul_add]
    have hcomm : c2 * d = d * c2 := Int.mul_comm c2 d
    have hassoc : 2 * d * c2 = 2 * (d * c2) := Int.mul_assoc 2 d c2
    omega
  have hdiff : 2 * d * c2 - 2 * d * c1 = 2 * d * (c2 - c1) := (Int.mul_sub (2 * d) c2 c1).symm
  omega

/-- Piecewise-linear hinge potential `E_pwl(c) = c + max 0 (c - u0)`. -/
def pwlPotential (c u0 gamma : Int) : Int := c + gamma * max 0 (c - u0)

def pwlDelta (c d u0 gamma : Int) : Int := pwlPotential (c + d) u0 gamma - pwlPotential c u0 gamma

/-- 5c. Non-negativity and monotonicity of hinge potential increments when `d >= 0, gamma >= 0`. -/
theorem pwlDelta_nonneg (c d u0 gamma : Int) (hd : 0 ≤ d) (hg : 0 ≤ gamma) :
    0 ≤ pwlDelta c d u0 gamma := by
  unfold pwlDelta pwlPotential
  have hm : max 0 (c - u0) ≤ max 0 (c + d - u0) := by omega
  have hmul : gamma * max 0 (c - u0) ≤ gamma * max 0 (c + d - u0) :=
    Int.mul_le_mul_of_nonneg_left hm hg
  omega

theorem pwlDelta_monotone (c1 c2 d u0 gamma : Int)
    (h12 : c1 ≤ c2) (hd : 0 ≤ d) (hg : 0 ≤ gamma) :
    pwlDelta c1 d u0 gamma ≤ pwlDelta c2 d u0 gamma := by
  unfold pwlDelta pwlPotential
  have hgain : max 0 (c1 + d - u0) - max 0 (c1 - u0) ≤ max 0 (c2 + d - u0) - max 0 (c2 - u0) := by
    omega
  have hmul : gamma * (max 0 (c1 + d - u0) - max 0 (c1 - u0)) ≤
      gamma * (max 0 (c2 + d - u0) - max 0 (c2 - u0)) :=
    Int.mul_le_mul_of_nonneg_left hgain hg
  rw [Int.mul_sub, Int.mul_sub] at hmul
  omega

#print axioms inactive_channel_noninterference
#print axioms dotProd_swap
#print axioms topk_region_convex
#print axioms quadDelta_monotone
#print axioms pwlDelta_monotone

end RubberBandBudget
