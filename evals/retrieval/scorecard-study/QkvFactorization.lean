import Init

-- Compile coefficients only after each tap's own fixed row normalization.
theorem fixed_linear_fusion (a b x y : Int) :
    a * (x + y) + b * (x + y) = (a + b) * (x + y) := by
  exact (Int.add_mul a b (x + y)).symm

theorem sum_eval_scale (w : Int) (xs : List Int) :
    (xs.map fun x => w * x).sum = w * xs.sum := by
  induction xs with
  | nil => simp
  | cons x rest ih =>
    simp only [List.map_cons, List.sum_cons, ih, Int.mul_add]

theorem common_scalar_match_gather {α β : Type} (x : Int → α) (address : Int → Int)
    (f : α → β) (i : Int) :
    f (x (address i)) = (fun j => f (x j)) (address i) := rfl

theorem max_commutative (a b : Int) : max a b = max b a := by
  exact Int.max_comm a b

theorem max_idempotent (a : Int) : max a a = a := by simp

-- Replacing a masked zero with f(0) before gathering requires f(0)=0.
theorem masked_match_gather (x : Int → Int) (address : Int → Int)
    (f : Int → Int) (mask : Int → Bool) (zero : f 0 = 0) (i : Int) :
    f (if mask i then x (address i) else 0) =
      (if mask i then f (x (address i)) else 0) := by
  cases mask i <;> simp [zero]

-- Nonlinear reduction order and absolute normalization can break raw-kernel fusion.
example : (1 + 2) * (1 + 2) ≠ 1 * 1 + 2 * 2 := by decide
example : (1 : Int) + (-1) = 0 ∧ (1 : Int).natAbs + (-1 : Int).natAbs ≠ 0 := by decide

#print axioms fixed_linear_fusion
#print axioms masked_match_gather
