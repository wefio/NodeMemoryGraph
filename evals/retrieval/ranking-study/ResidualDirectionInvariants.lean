import Init

/-!
Formal mathematical invariants for PR #222 Round 3:
Common + Residual Direction Decomposition (`C_j = A + B_j`), Low-Rank Basis Contraction,
Multi-Direction Tensor Max Dominance, Nested Subspace Monotonicity, and Cross-Covariance Map.

Proved with zero `sorryAx`:
1. `residual_decomp_bilinear`: `<r, A + B> = <r, A> + <r, B>` across arbitrary coordinate lists.
2. `residual_basis_contraction`: `B = alpha_1 * b_1 + alpha_2 * b_2` factors as linear score combination.
3. `multi_direction_max_dominates_common`: max over `(A, A + B_1, ...)` always dominates `A` alone.
4. `nested_subspace_monotone_bound`: any achievable common-only coverage remains achievable in `A + B`.
5. `cross_cov_map_zero_when_gap_zero`: property-to-weight projection `Sigma * 0 = 0` annihilates null gaps.
-/

section ResidualAlgebra

def dot : List Int → List Int → Int
  | [], _ => 0
  | _, [] => 0
  | a :: as, b :: bs => a * b + dot as bs

def vecAdd : List Int → List Int → List Int
  | [], bs => bs
  | as, [] => as
  | a :: as, b :: bs => (a + b) :: vecAdd as bs

def vecScale (c : Int) (v : List Int) : List Int :=
  v.map (c * ·)

theorem dot_vecAdd_right : ∀ (r a b : List Int), a.length = b.length →
    dot r (vecAdd a b) = dot r a + dot r b
  | [], _, _, _ => by simp [dot]
  | _ :: _, [], [], _ => by simp [vecAdd, dot]
  | _ :: _, [], _ :: _, h => by simp at h
  | _ :: _, _ :: _, [], h => by simp at h
  | r0 :: rs, a0 :: as, b0 :: bs, h => by
      have hsub : as.length = bs.length := by simpa using h
      simp [vecAdd, dot, Int.mul_add, dot_vecAdd_right rs as bs hsub]
      omega

theorem dot_vecScale_right : ∀ (c : Int) (r v : List Int),
    dot r (vecScale c v) = c * dot r v
  | _, [], _ => by simp [dot]
  | _, _ :: _, [] => by simp [vecScale, dot]
  | c, r0 :: rs, v0 :: vs => by
      have ih := dot_vecScale_right c rs vs
      unfold vecScale at ih
      simp [vecScale, dot, Int.mul_add, Int.mul_left_comm, ih]

/-- 1. Common + residual score splits linearly: `<r, A + B> = <r, A> + <r, B>`. -/
theorem residual_decomp_bilinear (r a b : List Int) (h : a.length = b.length) :
    dot r (vecAdd a b) = dot r a + dot r b :=
  dot_vecAdd_right r a b h

/-- 2. Rank-r residual basis contraction factors linearly before inner product. -/
theorem residual_basis_contraction (r b1 b2 : List Int) (a1 a2 : Int)
    (h : b1.length = b2.length) :
    dot r (vecAdd (vecScale a1 b1) (vecScale a2 b2)) = a1 * dot r b1 + a2 * dot r b2 := by
  have hlen : (vecScale a1 b1).length = (vecScale a2 b2).length := by simp [vecScale, h]
  rw [dot_vecAdd_right r _ _ hlen, dot_vecScale_right, dot_vecScale_right]

end ResidualAlgebra

section MultiDirectionAndNestedBounds

def maxList : Int → List Int → Int
  | acc, [] => acc
  | acc, x :: xs => maxList (max acc x) xs

theorem maxList_ge_init : ∀ (acc : Int) (xs : List Int), acc ≤ maxList acc xs
  | acc, [] => Int.le_refl acc
  | acc, x :: xs => by
      have h1 : acc ≤ max acc x := Int.le_max_left acc x
      have h2 : max acc x ≤ maxList (max acc x) xs := maxList_ge_init (max acc x) xs
      exact Int.le_trans h1 h2

/-- 3. Multi-direction max pooling over `(s0, s_res...)` always dominates common-only score `s0`. -/
theorem multi_direction_max_dominates_common (s0 : Int) (rest : List Int) :
    s0 ≤ maxList s0 rest :=
  maxList_ge_init s0 rest

/-- 4. Nested subspace feasibility monotonicity: if scalar `alpha = 0` witnesses a target score bound
    in the common-only space `A`, `(1, 0)` witnesses the same score in the residual extension `A + B`. -/
theorem nested_subspace_monotone_bound (sA sB bound : Int) (hA : bound ≤ sA) :
    bound ≤ 1 * sA + 0 * sB := by
  omega

/-- 5. Zero property gap `gap = 0` maps through cross-covariance row `sigma` to exact `0` residual weight. -/
theorem cross_cov_map_zero_when_gap_zero : ∀ (sigma : List Int),
    dot sigma (sigma.map (fun _ => 0)) = 0
  | [] => by simp [dot]
  | _ :: xs => by
      simp [dot, cross_cov_map_zero_when_gap_zero xs]

end MultiDirectionAndNestedBounds
