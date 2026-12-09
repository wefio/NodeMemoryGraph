import Init

theorem orthogonal_sum_projector {A : Type} [Add A] [Zero A]
    (p e : A → A) (p_add : ∀ a b, p (a + b) = p a + p b)
    (e_add : ∀ a b, e (a + b) = e a + e b)
    (p_idem : ∀ a, p (p a) = p a) (e_idem : ∀ a, e (e a) = e a)
    (pe : ∀ a, p (e a) = 0) (ep : ∀ a, e (p a) = 0)
    (zero_add : ∀ a : A, 0 + a = a) (add_zero : ∀ a : A, a + 0 = a) (x : A) :
    p (p x + e x) + e (p x + e x) = p x + e x := by
  rw [p_add, e_add, p_idem, e_idem, pe, ep, zero_add, add_zero]

theorem zero_innovation {A : Type} [Add A] [Zero A]
    (p : A → A) (add_zero : ∀ a : A, a + 0 = a) (x : A) :
    p x + (0 : A) = p x := add_zero (p x)

theorem same_range_commuting_projectors {A : Type} (p q : A → A)
    (fix_q : ∀ x, p (q x) = q x) (fix_p : ∀ x, q (p x) = p x)
    (commute : ∀ x, p (q x) = q (p x)) : p = q := by
  funext x
  exact (fix_p x).symm.trans ((commute x).symm.trans (fix_q x))

-- Clip one candidate to the query requirement, then keep the highest attainment.
def attained (q current offer : Int) : Int := max current (min q offer)

theorem repeated_region (q current offer : Int) :
    attained q (attained q current offer) offer = attained q current offer := by
  unfold attained
  omega

theorem region_monotone (q current offer : Int) : current ≤ attained q current offer := by
  unfold attained
  omega

theorem region_diminishing (q small large offer : Int) (h : small ≤ large) :
    attained q large offer - large ≤ attained q small offer - small := by
  unfold attained
  omega

#print axioms orthogonal_sum_projector
#print axioms zero_innovation
#print axioms same_range_commuting_projectors
#print axioms repeated_region
#print axioms region_monotone
#print axioms region_diminishing
