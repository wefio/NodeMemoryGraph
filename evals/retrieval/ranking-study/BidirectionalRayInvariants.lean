import Init

/-!
Formal mathematical invariants for PR #222 Round 4:
Reverse Residual Addressing & Bidirectional Ray-inspired Retrieval.

Proved with zero `sorryAx`:
1. `loo_cross_support_exact`: O(ND) pooled inner product minus `a_i * <u, v_i>` equals exact O(N^2 D)
   Leave-One-Out sum `sum_{j != i} a_j * <u, v_j>`.
2. `self_match_nonneg_inflation`: Including self-term `a_i * <v_i, v_i>` with `0 <= a_i` yields
   strictly non-negative inflation (`loo_score <= self_score`).
3. `reverse_center_shift_antisym`: Reverse residual `vecSub p c` is exact negation of forward
   residual `vecSub c p`, and pairwise inner products agree (`<p - c1, p - c2> = <c1 - p, c2 - p>`).
4. `bounded_propagation_cap`: Non-negative weighted propagation over bounded signals `|s_j| <= M`
   remains bounded by `weightSum * M` (preventing hub explosion).
5. `omega_cone_scale_invariant`: Pairwise ranking `dot x_j (k * w) < dot x_i (k * w)` iff
   `dot x_j w < dot x_i w` for every `0 < k`, proving `Omega_i^(K)` cones are scale-invariant.
-/

section VectorBasics

def dot : List Int → List Int → Int
  | [], _ => 0
  | _, [] => 0
  | a :: as, b :: bs => a * b + dot as bs

def vecAdd : List Int → List Int → List Int
  | [], bs => bs
  | as, [] => as
  | a :: as, b :: bs => (a + b) :: vecAdd as bs

def vecSub : List Int → List Int → List Int
  | [], bs => bs.map (-·)
  | as, [] => as
  | a :: as, b :: bs => (a - b) :: vecSub as bs

def vecScale (c : Int) (v : List Int) : List Int :=
  v.map (c * ·)

def vecNeg (v : List Int) : List Int :=
  v.map (-·)

theorem vecAdd_length : ∀ (a b : List Int), a.length = b.length → (vecAdd a b).length = a.length
  | [], [], _ => rfl
  | [], _ :: _, h => by simp at h
  | _ :: _, [], h => by simp at h
  | _ :: as, _ :: bs, h => by
      have hsub : as.length = bs.length := by simpa using h
      simp [vecAdd, vecAdd_length as bs hsub]

theorem vecScale_length (c : Int) (v : List Int) : (vecScale c v).length = v.length := by
  simp [vecScale]

theorem dot_symm : ∀ (a b : List Int), dot a b = dot b a
  | [], [] => rfl
  | [], _ :: _ => rfl
  | _ :: _, [] => rfl
  | a :: as, b :: bs => by
      simp [dot, Int.mul_comm, dot_symm as bs]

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

theorem dot_self_nonneg : ∀ (v : List Int), 0 ≤ dot v v
  | [] => by simp [dot]
  | a :: as => by
      have h1 : 0 ≤ a * a := by
        by_cases h : 0 ≤ a
        · exact Int.mul_nonneg h h
        · have hneg : 0 ≤ -a := by omega
          rw [← Int.neg_mul_neg a a]
          exact Int.mul_nonneg hneg hneg
      have h2 : 0 ≤ dot as as := dot_self_nonneg as
      simp [dot]
      omega

end VectorBasics

section LeaveOneOutExact

def uniformDim (d : Nat) : List (Int × List Int) → Prop
  | [] => True
  | (_, v) :: xs => v.length = d ∧ uniformDim d xs

def weightedPoolVec (d : Nat) : List (Int × List Int) → List Int
  | [] => List.replicate d 0
  | (a, v) :: xs => vecAdd (vecScale a v) (weightedPoolVec d xs)

theorem dot_zeros_right : ∀ (u : List Int) (d : Nat), dot u (List.replicate d 0) = 0
  | [], _ => by simp [dot]
  | _ :: _, 0 => by simp [dot]
  | _ :: us, d + 1 => by
      simp [List.replicate_succ, dot, dot_zeros_right us d]

theorem weightedPoolVec_length (d : Nat) :
    ∀ (xs : List (Int × List Int)), uniformDim d xs → (weightedPoolVec d xs).length = d
  | [], _ => by simp [weightedPoolVec]
  | (a, v) :: xs, ⟨hv, hxs⟩ => by
      have hlen_sc : (vecScale a v).length = d := by rw [vecScale_length, hv]
      have hlen_tail : (weightedPoolVec d xs).length = d := weightedPoolVec_length d xs hxs
      have hlen : (vecScale a v).length = (weightedPoolVec d xs).length := by omega
      simp [weightedPoolVec, vecAdd_length _ _ hlen, hlen_sc]

def fullDotSum (u : List Int) : List (Int × List Int) → Int
  | [] => 0
  | (a, v) :: xs => a * dot u v + fullDotSum u xs

def looDotSum : Nat → List Int → List (Int × List Int) → Int
  | _, _, [] => 0
  | 0, u, _ :: xs => fullDotSum u xs
  | i + 1, u, (a, v) :: xs => a * dot u v + looDotSum i u xs

theorem fullDot_eq_poolDot (d : Nat) (u : List Int) :
    ∀ (xs : List (Int × List Int)), uniformDim d xs →
      fullDotSum u xs = dot u (weightedPoolVec d xs)
  | [], _ => by simp [fullDotSum, weightedPoolVec, dot_zeros_right]
  | (a, v) :: xs, ⟨hv, hxs⟩ => by
      have hlen_sc : (vecScale a v).length = d := by rw [vecScale_length, hv]
      have hlen_tail : (weightedPoolVec d xs).length = d := weightedPoolVec_length d xs hxs
      have hlen : (vecScale a v).length = (weightedPoolVec d xs).length := by omega
      have ih := fullDot_eq_poolDot d u xs hxs
      simp [fullDotSum, weightedPoolVec, dot_vecAdd_right u _ _ hlen, dot_vecScale_right, ih]

theorem fullDot_sub_self_eq_loo :
    ∀ (i : Nat) (u : List Int) (xs : List (Int × List Int)) (ai : Int) (vi : List Int),
      xs[i]? = some (ai, vi) →
      fullDotSum u xs - ai * dot u vi = looDotSum i u xs
  | 0, u, (a, v) :: xs, ai, vi, h => by
      have hp : a = ai ∧ v = vi := by simpa using h
      rcases hp with ⟨rfl, rfl⟩
      simp [fullDotSum, looDotSum]
      omega
  | i + 1, u, (a, v) :: xs, ai, vi, h => by
      have htail : xs[i]? = some (ai, vi) := by simpa using h
      have ih := fullDot_sub_self_eq_loo i u xs ai vi htail
      simp [fullDotSum, looDotSum]
      omega

/-- 1. Exact O(ND) Leave-One-Out algebraic equivalence. -/
theorem loo_cross_support_exact (d i : Nat) (u : List Int) (xs : List (Int × List Int))
    (ai : Int) (vi : List Int) (hdim : uniformDim d xs) (hmem : xs[i]? = some (ai, vi)) :
    dot u (weightedPoolVec d xs) - ai * dot u vi = looDotSum i u xs := by
  rw [← fullDot_eq_poolDot d u xs hdim]
  exact fullDot_sub_self_eq_loo i u xs ai vi hmem

/-- 2. Self-match leakage strictly inflates scores when `0 <= a_i`. -/
theorem self_match_nonneg_inflation (i : Nat) (xs : List (Int × List Int))
    (ai : Int) (vi : List Int) (hai : 0 ≤ ai) (hmem : xs[i]? = some (ai, vi)) :
    looDotSum i vi xs ≤ fullDotSum vi xs := by
  have heq := fullDot_sub_self_eq_loo i vi xs ai vi hmem
  have hsq : 0 ≤ dot vi vi := dot_self_nonneg vi
  have hprod : 0 ≤ ai * dot vi vi := Int.mul_nonneg hai hsq
  omega

end LeaveOneOutExact

section ReverseGeometryAndBounds

theorem vecSub_antisym : ∀ (p c : List Int), p.length = c.length →
    vecSub p c = vecNeg (vecSub c p)
  | [], [], _ => rfl
  | [], _ :: _, h => by simp at h
  | _ :: _, [], h => by simp at h
  | p0 :: ps, c0 :: cs, h => by
      have hsub : ps.length = cs.length := by simpa using h
      have ih := vecSub_antisym ps cs hsub
      unfold vecNeg at ih
      simp [vecSub, vecNeg, Int.neg_sub, ih]

theorem dot_vecNeg_both : ∀ (a b : List Int), dot (vecNeg a) (vecNeg b) = dot a b
  | [], [] => rfl
  | [], _ :: _ => by simp [vecNeg, dot]
  | _ :: _, [] => by simp [vecNeg, dot]
  | a :: as, b :: bs => by
      have ih := dot_vecNeg_both as bs
      unfold vecNeg at ih
      simp [vecNeg, dot, Int.neg_mul_neg, ih]

/-- 3. Reverse residual `p - c` is exact negation of `c - p`, preserving pairwise inner products. -/
theorem reverse_center_shift_antisym (p c1 c2 : List Int)
    (h1 : p.length = c1.length) (h2 : p.length = c2.length) :
    vecSub p c1 = vecNeg (vecSub c1 p) ∧ dot (vecSub p c1) (vecSub p c2) = dot (vecSub c1 p) (vecSub c2 p) := by
  have ha1 := vecSub_antisym p c1 h1
  have ha2 := vecSub_antisym p c2 h2
  refine ⟨ha1, ?_⟩
  rw [ha1, ha2, dot_vecNeg_both]

def weightSum : List (Int × Int) → Int
  | [] => 0
  | (w, _) :: xs => w + weightSum xs

def weightedScalarSum : List (Int × Int) → Int
  | [] => 0
  | (w, s) :: xs => w * s + weightedScalarSum xs

def boundedSignals (m : Int) : List (Int × Int) → Prop
  | [] => True
  | (w, s) :: xs => 0 ≤ w ∧ -m ≤ s ∧ s ≤ m ∧ boundedSignals m xs

/-- 4. Bounded sparse propagation cap prevents hub explosion under non-negative edge weights. -/
theorem bounded_propagation_cap (m : Int) :
    ∀ (xs : List (Int × Int)), boundedSignals m xs →
      -(weightSum xs * m) ≤ weightedScalarSum xs ∧ weightedScalarSum xs ≤ weightSum xs * m
  | [], _ => by simp [weightSum, weightedScalarSum]
  | (w, s) :: xs, ⟨hw, hs1, hs2, htail⟩ => by
      have ih := bounded_propagation_cap m xs htail
      have hlo : w * (-m) ≤ w * s := Int.mul_le_mul_of_nonneg_left hs1 hw
      have hhi : w * s ≤ w * m := Int.mul_le_mul_of_nonneg_left hs2 hw
      have hadd_lo : -(w * m) ≤ w * s := by
        rw [← Int.mul_neg]
        exact hlo
      simp [weightSum, weightedScalarSum, Int.add_mul]
      omega

/-- 5. Strictly positive scaling preserves pairwise score ordering, making `Omega_i^(K)` scale-invariant. -/
theorem omega_cone_scale_invariant (xi xj w : List Int) (k : Int) (hk : 0 < k) :
    dot xj (vecScale k w) < dot xi (vecScale k w) ↔ dot xj w < dot xi w := by
  rw [dot_vecScale_right, dot_vecScale_right]
  constructor
  · intro hlt
    exact (Int.mul_lt_mul_left hk).mp hlt
  · intro hlt
    exact (Int.mul_lt_mul_left hk).mpr hlt

end ReverseGeometryAndBounds

/-- Clearing the denominator in the prior-space projection gives a vector perpendicular to the prior. -/
theorem anchored_correction_orthogonal (z r : List Int) (h : r.length = z.length) :
    dot z (vecAdd (vecScale (dot z z) r) (vecScale (-(dot z r)) z)) = 0 := by
  have lengths : (vecScale (dot z z) r).length = (vecScale (-(dot z r)) z).length := by
    simpa [vecScale_length] using h
  rw [dot_vecAdd_right _ _ _ lengths, dot_vecScale_right, dot_vecScale_right]
  rw [Int.neg_mul, Int.mul_comm (dot z r) (dot z z)]
  omega

#print axioms anchored_correction_orthogonal
