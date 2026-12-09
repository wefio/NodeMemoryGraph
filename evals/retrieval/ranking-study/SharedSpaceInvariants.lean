import Init

/-!
Formal mathematical invariants for PR #222 Round 2:
Shared Query-Memory Property Space, Masked Relational Operators, and Bilinear Factorizations.

Proved with zero `sorryAx`:
1. `masked_rel_zero_when_missing`: missing mask (`kq = 0 ∨ km = 0`) annihilates relational value and
   never perturbs downstream linear scores.
2. `signed_diff_antisym`, `abs_diff_sym`, `hadamard_sym`: directional vs symmetric relation algebra.
3. `query_constant_cancels_in_pairwise_diff`: appending query-only constant properties cancels
   identically in pairwise candidate score differences (explaining `A2_plus_Q` exact invariance).
4. `bilinear_factorizes_through_outer`: cross-property bilinear contraction `q^T W m` equals
   Frobenius inner product `<W, q m^T>` over outer-product relations.
5. `cone_positive_scale_preserves_order`: positive coordinate scaling preserves non-negative cone
   membership and exact pairwise ordering.
-/

section MaskedRelations

def maskedRel (kq km rel : Int) : Int := kq * km * rel

theorem masked_rel_zero_when_missing (kq km rel : Int) (h : kq = 0 ∨ km = 0) :
    maskedRel kq km rel = 0 := by
  cases h with
  | inl hq => simp [maskedRel, hq]
  | inr hm => simp [maskedRel, hm]

def dotProd : List Int → List Int → Int
  | [], _ => 0
  | _, [] => 0
  | w :: ws, x :: xs => w * x + dotProd ws xs

theorem masked_channel_noninterference (w x : List Int) (wd kq km rel : Int)
    (h : kq = 0 ∨ km = 0) :
    dotProd (wd :: w) (maskedRel kq km rel :: x) = dotProd w x := by
  have hz : maskedRel kq km rel = 0 := masked_rel_zero_when_missing kq km rel h
  simp [dotProd, hz]

end MaskedRelations

section DirectionalAlgebra

def signedDiff (q m : Int) : Int := m - q
def absDiff (q m : Int) : Int := Int.ofNat (Int.natAbs (m - q))
def hadamard (q m : Int) : Int := q * m

theorem signed_diff_antisym (q m : Int) :
    signedDiff q m = -signedDiff m q := by
  simp [signedDiff]
  omega

theorem abs_diff_sym (q m : Int) :
    absDiff q m = absDiff m q := by
  simp [absDiff]
  have h : m - q = -(q - m) := by omega
  rw [h, Int.natAbs_neg]

theorem hadamard_sym (q m : Int) :
    hadamard q m = hadamard m q := by
  simp [hadamard, Int.mul_comm]

end DirectionalAlgebra

section QueryConstantInvariance

/-- Appending any candidate-invariant query property term `qConst` with weight `wq` cancels
    identically in pairwise score differences `s_i - s_j`. -/
theorem query_constant_cancels_in_pairwise_diff (w xi xj : List Int) (wq qConst : Int) :
    dotProd (wq :: w) (qConst :: xi) - dotProd (wq :: w) (qConst :: xj) =
      dotProd w xi - dotProd w xj := by
  simp [dotProd]
  omega

end QueryConstantInvariance

section BilinearFactorization

/-- 2x2 explicit bilinear contraction `q^T W m` equals Frobenius inner product `<W, q m^T>`. -/
theorem bilinear_factorizes_through_outer
    (q1 q2 m1 m2 w11 w12 w21 w22 : Int) :
    q1 * (w11 * m1 + w12 * m2) + q2 * (w21 * m1 + w22 * m2) =
      w11 * (q1 * m1) + w12 * (q1 * m2) + w21 * (q2 * m1) + w22 * (q2 * m2) := by
  simp [Int.mul_add, Int.mul_left_comm, Int.add_assoc]

/-- General row-wise bilinear identity for arbitrary vectors `q`, `m` and weight matrix `W`. -/
def matVec (W : List (List Int)) (m : List Int) : List Int :=
  W.map (fun row => dotProd row m)

def frobOuter : List (List Int) → List Int → List Int → Int
  | [], _, _ => 0
  | _, [], _ => 0
  | row :: Ws, q0 :: qs, m => dotProd row (m.map (q0 * ·)) + frobOuter Ws qs m

theorem dotProd_smul_right : ∀ (c : Int) (row m : List Int),
    dotProd row (m.map (c * ·)) = c * dotProd row m
  | _, [], _ => by simp [dotProd]
  | _, _ :: _, [] => by simp [dotProd]
  | c, r0 :: rs, m0 :: ms => by
      simp [dotProd, Int.mul_add, Int.mul_left_comm, dotProd_smul_right c rs ms]

@[simp]
theorem dotProd_nil_right : ∀ x : List Int, dotProd x [] = 0
  | [] => rfl
  | _ :: _ => rfl

theorem bilinear_general_factorization :
    ∀ (W : List (List Int)) (q m : List Int),
      dotProd q (matVec W m) = frobOuter W q m
  | [], _, _ => by simp [matVec, frobOuter]
  | _ :: _, [], _ => by simp [dotProd, frobOuter]
  | row :: Ws, q0 :: qs, m => by
      have ih := bilinear_general_factorization Ws qs m
      simp [matVec] at ih
      simp [matVec, dotProd, frobOuter, dotProd_smul_right, ih]

end BilinearFactorization

section CoordinateScalingCone

/-- Positive coordinate scaling preserves non-negative cone membership (`w >= 0` -> `s * w >= 0`). -/
theorem cone_positive_scale_preserves_nonneg (w s : Int) (hw : 0 ≤ w) (hs : 0 < s) :
    0 ≤ s * w :=
  Int.mul_nonneg (Int.le_of_lt hs) hw

/-- Positive global weight scaling preserves strict pairwise ordering. -/
theorem cone_positive_scale_preserves_order (si sj c : Int) (hc : 0 < c) :
    (si < sj) ↔ (c * si < c * sj) := by
  constructor
  · intro h
    have hdiff : 0 < sj - si := by omega
    have hmul : 0 < c * (sj - si) := Int.mul_pos hc hdiff
    have hexp : c * (sj - si) = c * sj - c * si := Int.mul_sub c sj si
    omega
  · intro h
    have hmul : 0 < c * (sj - si) := by
      have hexp : c * (sj - si) = c * sj - c * si := Int.mul_sub c sj si
      omega
    have hdiff : 0 < sj - si := Int.pos_of_mul_pos_right hmul hc
    omega

end CoordinateScalingCone
