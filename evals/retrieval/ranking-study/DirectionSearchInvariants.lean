import Init

-- Positive reweighting of a fixed bank preserves which addresses are reachable.
theorem positive_reweight_support {I : Type} (hit : I → Prop) (p : I → Int)
    (positive : ∀ j, 0 < p j) :
    (∃ j, hit j ∧ 0 < p j) ↔ ∃ j, hit j := by
  constructor
  · rintro ⟨j, h, _⟩
    exact ⟨j, h⟩
  · rintro ⟨j, h⟩
    exact ⟨j, h, positive j⟩

-- At a fixed address, enlarging the already covered set cannot create new
-- marginal coverage for a proposed direction.
theorem marginal_coverage_antitone (hit old extended : Prop) (inc : old → extended) :
    hit ∧ ¬ extended → hit ∧ ¬ old := by
  rintro ⟨h, no⟩
  exact ⟨h, fun already => no (inc already)⟩

-- A projected point at the pairwise boundary does not certify Top-1 when
-- an unrelated competitor can remain ahead.
example : (1 : Int) ≥ 1 ∧ (1 : Int) < 2 := by decide

#print axioms positive_reweight_support
#print axioms marginal_coverage_antitone
