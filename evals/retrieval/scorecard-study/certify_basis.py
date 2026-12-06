"""Exact rational (SymPy QQ/ZZ/GF(p)) and Lean 4 rank certification for the 60-direction study."""
from __future__ import annotations

import argparse
from fractions import Fraction
import json
from pathlib import Path
from time import perf_counter

import numpy as np
import scipy.linalg
import sympy as sp

PRIME = 1_000_000_007

LEAN_BODY = r'''
def sumUpTo : Nat → (Nat → Int) → Int
  | 0, _ => 0
  | m + 1, f => sumUpTo m f + f m

theorem sumUpTo_add (m : Nat) (f g : Nat → Int) :
    sumUpTo m (fun k => f k + g k) = sumUpTo m f + sumUpTo m g := by
  induction m with
  | zero => rfl
  | succ m ih => simp [sumUpTo, ih]; grind

theorem sumUpTo_mul_left (m : Nat) (c : Int) (f : Nat → Int) :
    c * sumUpTo m f = sumUpTo m (fun k => c * f k) := by
  induction m with
  | zero => simp [sumUpTo]
  | succ m ih => simp [sumUpTo]; grind

theorem sumUpTo_mul_right (m : Nat) (c : Int) (f : Nat → Int) :
    sumUpTo m f * c = sumUpTo m (fun k => f k * c) := by
  induction m with
  | zero => simp [sumUpTo]
  | succ m ih => simp [sumUpTo]; grind

theorem sumUpTo_swap (m n : Nat) (g : Nat → Nat → Int) :
    sumUpTo m (fun j => sumUpTo n (fun k => g j k)) =
    sumUpTo n (fun k => sumUpTo m (fun j => g j k)) := by
  induction m with
  | zero =>
    have h0 : sumUpTo n (fun _ => (0 : Int)) = 0 := by
      induction n with
      | zero => rfl
      | succ n ih => simp [sumUpTo, ih]
    simp [sumUpTo, h0]
  | succ m ih =>
    simp [sumUpTo, ih, sumUpTo_add]

theorem sumUpTo_zero_of (m : Nat) (f : Nat → Int) (h : ∀ k, k < m → f k = 0) :
    sumUpTo m f = 0 := by
  induction m with
  | zero => rfl
  | succ m ih =>
    simp [sumUpTo, ih (fun k hk => h k (Nat.lt_succ_of_lt hk)), h m (Nat.lt_succ_self m)]

theorem sumUpTo_eq_of (m : Nat) (f g : Nat → Int) (h : ∀ k, k < m → f k = g k) :
    sumUpTo m f = sumUpTo m g := by
  induction m with
  | zero => rfl
  | succ m ih =>
    simp [sumUpTo, ih (fun k hk => h k (Nat.lt_succ_of_lt hk)), h m (Nat.lt_succ_self m)]

theorem sumUpTo_mod_eq (m : Nat) (p : Int) (f g : Nat → Int) (h : ∀ k, k < m → f k % p = g k % p) :
    sumUpTo m f % p = sumUpTo m g % p := by
  induction m with
  | zero => rfl
  | succ m ih =>
    simp only [sumUpTo]
    rw [Int.add_emod, ih (fun k hk => h k (Nat.lt_succ_of_lt hk)), h m (Nat.lt_succ_self m), ← Int.add_emod]

theorem sumUpTo_delta (n i : Nat) (hi : i < n) (v : Nat → Int) :
    sumUpTo n (fun k => (if i = k then 1 else 0) * v k) = v i := by
  induction n with
  | zero => cases hi
  | succ n ih =>
    simp only [sumUpTo]
    by_cases h : i = n
    · subst h
      have h0 : sumUpTo i (fun k => (if i = k then (1 : Int) else 0) * v k) = 0 := by
        apply sumUpTo_zero_of
        intro k hk
        have hne : i ≠ k := Nat.ne_of_gt hk
        simp [hne]
      simp [h0]
    · have hi' : i < n := Nat.lt_of_le_of_ne (Nat.le_of_lt_succ hi) h
      simp [ih hi', h]

theorem sumUpTo_shift (m : Nat) (f : Nat → Int) :
    sumUpTo (m + 1) f = f 0 + sumUpTo m (fun j => f (j + 1)) := by
  induction m with
  | zero => simp [sumUpTo]
  | succ m ih =>
    calc sumUpTo (m + 2) f
        = sumUpTo (m + 1) f + f (m + 1) := rfl
      _ = (f 0 + sumUpTo m (fun j => f (j + 1))) + f (m + 1) := by rw [ih]
      _ = f 0 + (sumUpTo m (fun j => f (j + 1)) + f (m + 1)) := by grind
      _ = f 0 + sumUpTo (m + 1) (fun j => f (j + 1)) := rfl

theorem mod_inv_nullspace_mod_zero (n : Nat) (p : Int)
    (A B : Nat → Nat → Int)
    (hInv : ∀ i k, i < n → k < n → (sumUpTo n (fun j => B i j * A j k)) % p = if i = k then 1 else 0)
    (v : Nat → Int)
    (hv : ∀ j, j < n → sumUpTo n (fun k => A j k * v k) = 0) :
    ∀ i, i < n → v i % p = 0 := by
  intro i hi
  have h1 : sumUpTo n (fun j => B i j * sumUpTo n (fun k => A j k * v k)) = 0 :=
    sumUpTo_zero_of n _ (fun j hj => by simp [hv j hj])
  have h2 : sumUpTo n (fun j => B i j * sumUpTo n (fun k => A j k * v k)) =
            sumUpTo n (fun k => (sumUpTo n (fun j => B i j * A j k)) * v k) := by
    calc sumUpTo n (fun j => B i j * sumUpTo n (fun k => A j k * v k))
        = sumUpTo n (fun j => sumUpTo n (fun k => B i j * (A j k * v k))) := by
            congr 1; funext j; exact sumUpTo_mul_left n (B i j) (fun k => A j k * v k)
      _ = sumUpTo n (fun k => sumUpTo n (fun j => B i j * (A j k * v k))) :=
            sumUpTo_swap n n _
      _ = sumUpTo n (fun k => sumUpTo n (fun j => (B i j * A j k) * v k)) := by
            congr 1; funext k; congr 1; funext j; exact (Int.mul_assoc _ _ _).symm
      _ = sumUpTo n (fun k => (sumUpTo n (fun j => B i j * A j k)) * v k) := by
            congr 1; funext k; exact (sumUpTo_mul_right n (v k) (fun j => B i j * A j k)).symm
  have h3 : (sumUpTo n (fun k => (sumUpTo n (fun j => B i j * A j k)) * v k)) % p = 0 := by
    rw [← h2, h1]; simp
  have h4 : sumUpTo n (fun k => (sumUpTo n (fun j => B i j * A j k)) * v k) % p =
            sumUpTo n (fun k => (if i = k then (1 : Int) else 0) * v k) % p := by
    apply sumUpTo_mod_eq
    intro k hk
    rw [Int.mul_emod, hInv i k hi hk]
    by_cases heq : i = k
    · subst heq; simp
    · simp [heq]
  rw [h4, sumUpTo_delta n i hi v] at h3
  exact h3

theorem mod_inv_nullspace_eq_zero (n : Nat) (p : Int) (hp : p > 1)
    (A B : Nat → Nat → Int)
    (hInv : ∀ i k, i < n → k < n → (sumUpTo n (fun j => B i j * A j k)) % p = if i = k then 1 else 0)
    (v : Nat → Int) (hv : ∀ j, j < n → sumUpTo n (fun k => A j k * v k) = 0)
    (i : Nat) (hi : i < n) : v i = 0 := by
  by_cases hv0 : v i = 0
  · exact hv0
  · have hmod : ∀ l, l < n → v l % p = 0 := mod_inv_nullspace_mod_zero n p A B hInv v hv
    let w : Nat → Int := fun k => v k / p
    have hw : ∀ j, j < n → sumUpTo n (fun k => A j k * w k) = 0 := by
      intro j hj
      have hv_eq : sumUpTo n (fun k => A j k * v k) = p * sumUpTo n (fun k => A j k * w k) := by
        rw [sumUpTo_mul_left]
        apply sumUpTo_eq_of
        intro k hk
        have hmk : v k % p = 0 := hmod k hk
        have hdiv : p * (v k / p) = v k := Int.mul_ediv_cancel_of_emod_eq_zero hmk
        dsimp [w]
        calc A j k * v k = A j k * (p * (v k / p)) := by rw [hdiv]
          _ = p * (A j k * (v k / p)) := by grind
      have hzero : p * sumUpTo n (fun k => A j k * w k) = 0 := by rw [← hv_eq, hv j hj]
      have hp0 : p ≠ 0 := by omega
      exact (Int.mul_eq_zero.mp hzero).resolve_left hp0
    have hlt : (w i).natAbs < (v i).natAbs := by
      have hmi : v i % p = 0 := hmod i hi
      have hdiv : v i = p * w i := (Int.mul_ediv_cancel_of_emod_eq_zero hmi).symm
      have hnat : (v i).natAbs = p.natAbs * (w i).natAbs := by
        rw [hdiv, Int.natAbs_mul]
      have hp2 : 2 ≤ p.natAbs := by omega
      have hle := Nat.mul_le_mul_right ((w i).natAbs) hp2
      have hw0 : (w i).natAbs ≠ 0 := by
        intro hz
        have hwi0 : w i = 0 := Int.natAbs_eq_zero.mp hz
        rw [hwi0, Int.mul_zero] at hdiv
        exact hv0 hdiv
      omega
    have hwi0 : w i = 0 := mod_inv_nullspace_eq_zero n p hp A B hInv w hw i hi
    have hmi : v i % p = 0 := hmod i hi
    have hdiv : v i = p * w i := (Int.mul_ediv_cancel_of_emod_eq_zero hmi).symm
    rw [hwi0, Int.mul_zero] at hdiv
    exact hdiv
termination_by (v i).natAbs

def listGetD {α : Type} (d : α) : List α → Nat → α
  | [], _ => d
  | x :: _, 0 => x
  | _ :: xs, k + 1 => listGetD d xs k

def dotList : List Int → List Int → Int
  | x :: xs, y :: ys => x * y + dotList xs ys
  | _, _ => 0

theorem sumUpTo_eq_dotList (xs ys : List Int) :
    sumUpTo (min xs.length ys.length) (fun j => listGetD 0 xs j * listGetD 0 ys j) = dotList xs ys := by
  induction xs generalizing ys with
  | nil => simp [sumUpTo, dotList]
  | cons x xs ih =>
    cases ys with
    | nil => simp [sumUpTo, dotList]
    | cons y ys =>
      simp only [List.length_cons, dotList]
      have hm : min (xs.length + 1) (ys.length + 1) = min xs.length ys.length + 1 := by omega
      rw [hm, sumUpTo_shift]
      simp only [listGetD]
      rw [ih ys]

def allLen (n : Nat) : List (List Int) → Bool
  | [] => true
  | xs :: rest => decide (xs.length = n) && allLen n rest

theorem allLen_sound (n : Nat) (xss : List (List Int)) (h : allLen n xss = true) :
    ∀ i, i < xss.length → (listGetD [] xss i).length = n := by
  induction xss with
  | nil => intro i hi; cases hi
  | cons xs rest ih =>
    intro i hi
    simp only [allLen, Bool.and_eq_true, decide_eq_true_eq] at h
    cases i with
    | zero => simpa [listGetD] using h.1
    | succ i' =>
      exact ih h.2 i' (Nat.lt_of_succ_lt_succ hi)

def checkRowCols (p : Int) (bRow : List Int) (aCols : List (List Int)) (i k : Nat) : Bool :=
  match aCols with
  | [] => true
  | aCol :: rest =>
    (decide ((dotList bRow aCol) % p = if i = k then 1 else 0)) &&
    checkRowCols p bRow rest i (k + 1)

theorem checkRowCols_sound (p : Int) (bRow : List Int) (aCols : List (List Int)) (i k0 : Nat)
    (h : checkRowCols p bRow aCols i k0 = true) :
    ∀ d, d < aCols.length → (dotList bRow (listGetD [] aCols d)) % p = if i = k0 + d then 1 else 0 := by
  induction aCols generalizing k0 with
  | nil => intro d hd; cases hd
  | cons aCol rest ih =>
    intro d hd
    simp only [checkRowCols, Bool.and_eq_true, decide_eq_true_eq] at h
    rcases h with ⟨hHead, hRest⟩
    cases d with
    | zero => simpa [listGetD] using hHead
    | succ d' =>
      have hd' : d' < rest.length := Nat.lt_of_succ_lt_succ hd
      have hsub := ih (k0 + 1) hRest d' hd'
      have heq : k0 + (d' + 1) = k0 + 1 + d' := by omega
      rw [heq]
      simpa [listGetD] using hsub

def checkMatrixInv (p : Int) (bRows aCols : List (List Int)) (i : Nat) : Bool :=
  match bRows with
  | [] => true
  | bRow :: rest =>
    checkRowCols p bRow aCols i 0 && checkMatrixInv p rest aCols (i + 1)

theorem checkMatrixInv_sound (p : Int) (bRows aCols : List (List Int)) (i0 : Nat)
    (h : checkMatrixInv p bRows aCols i0 = true) :
    ∀ r k, r < bRows.length → k < aCols.length →
      (dotList (listGetD [] bRows r) (listGetD [] aCols k)) % p = if i0 + r = k then 1 else 0 := by
  induction bRows generalizing i0 with
  | nil => intro r _ hr; cases hr
  | cons bRow rest ih =>
    intro r k hr hk
    simp only [checkMatrixInv, Bool.and_eq_true] at h
    rcases h with ⟨hRow, hRest⟩
    cases r with
    | zero =>
      have hrc := checkRowCols_sound p bRow aCols i0 0 hRow k hk
      simpa [listGetD] using hrc
    | succ r' =>
      have hr' : r' < rest.length := Nat.lt_of_succ_lt_succ hr
      have hsub := ih (i0 + 1) hRest r' k hr' hk
      have heq : i0 + (r' + 1) = i0 + 1 + r' := by omega
      rw [heq]
      simpa [listGetD] using hsub

def aEntry (j k : Nat) : Int := listGetD 0 (listGetD [] certACols k) j
def bEntry (i j : Nat) : Int := listGetD 0 (listGetD [] certBRows i) j

theorem cert_len_B : allLen certDim certBRows = true := by native_decide
theorem cert_len_A : allLen certDim certACols = true := by native_decide
theorem cert_rows_len : certBRows.length = certDim := by native_decide
theorem cert_cols_len : certACols.length = certDim := by native_decide

theorem cert_mod_inv_holds :
    checkMatrixInv certPrime certBRows certACols 0 = true := by
  native_decide

theorem cert_inv_entries (i k : Nat) (hi : i < certDim) (hk : k < certDim) :
    (sumUpTo certDim (fun j => bEntry i j * aEntry j k)) % certPrime = if i = k then 1 else 0 := by
  have hB : (listGetD [] certBRows i).length = certDim :=
    allLen_sound certDim certBRows cert_len_B i (by rw [cert_rows_len]; exact hi)
  have hA : (listGetD [] certACols k).length = certDim :=
    allLen_sound certDim certACols cert_len_A k (by rw [cert_cols_len]; exact hk)
  have hdot : sumUpTo certDim (fun j => bEntry i j * aEntry j k) =
      dotList (listGetD [] certBRows i) (listGetD [] certACols k) := by
    have hmin : min (listGetD [] certBRows i).length (listGetD [] certACols k).length = certDim := by
      rw [hB, hA, Nat.min_self]
    have hs := sumUpTo_eq_dotList (listGetD [] certBRows i) (listGetD [] certACols k)
    rw [hmin] at hs
    exact hs
  rw [hdot]
  have hm := checkMatrixInv_sound certPrime certBRows certACols 0 cert_mod_inv_holds i k
    (by rw [cert_rows_len]; exact hi) (by rw [cert_cols_len]; exact hk)
  simpa using hm

theorem global_53_basis_linearly_independent
    (v : Nat → Int)
    (hv : ∀ j, j < certDim → sumUpTo certDim (fun k => aEntry j k * v k) = 0) :
    ∀ i, i < certDim → v i = 0 :=
  mod_inv_nullspace_eq_zero certDim certPrime (by decide) aEntry bEntry cert_inv_entries v hv

theorem bm25_cross_saturation_identity (k1 x y : Int) :
    (k1 + 1) * (x + y) * (k1 + x) * (k1 + y)
    - (k1 + 1) * x * (k1 + y) * (k1 + x + y)
    - (k1 + 1) * y * (k1 + x) * (k1 + x + y)
    = -(k1 + 1) * x * y * (2 * k1 + x + y) := by
  grind

theorem single_day_overlap_collapse (qa qb d : Int) (_hq : qa < qb) :
    max 0 (min qb (d + 1) - max qa d) = if qa ≤ d ∧ d < qb then 1 else 0 := by
  by_cases h1 : qa ≤ d <;> by_cases h2 : d < qb <;> simp [h1, h2] <;> omega

theorem gram_schmidt_3_span (s h1 h2 a1 b1 b2 : Int) :
    let u0 := s
    let u1 := h1 - a1 * s
    let u2 := h2 - b2 * h1 - b1 * s
    (s = u0) ∧
    (h1 = a1 * u0 + u1) ∧
    (h2 = (b1 + b2 * a1) * u0 + b2 * u1 + u2) := by
  grind

theorem session_const_turn_invariant (n : Nat) (pRow w : Nat → Int) (denom c : Int)
    (hsum : sumUpTo n pRow = denom)
    (hconst : ∀ j, j < n → pRow j ≠ 0 → w j = c) :
    sumUpTo n (fun j => pRow j * w j) = denom * c := by
  have h1 : sumUpTo n (fun j => pRow j * w j) = sumUpTo n (fun j => pRow j * c) := by
    apply sumUpTo_eq_of
    intro j hj
    by_cases hp0 : pRow j = 0
    · simp [hp0]
    · rw [hconst j hj hp0]
  rw [h1, ← sumUpTo_mul_right, hsum]

#print axioms mod_inv_nullspace_eq_zero
#print axioms checkMatrixInv_sound
#print axioms global_53_basis_linearly_independent
#print axioms bm25_cross_saturation_identity
#print axioms single_day_overlap_collapse
#print axioms gram_schmidt_3_span
#print axioms session_const_turn_invariant
'''


def symbolic_identities() -> dict[str, bool]:
    k1, x, y = sp.symbols("k1 x y", positive=True)
    saturate = lambda z: (k1 + 1) * z / (k1 + z)
    bm25_diff = sp.simplify(
        (saturate(x + y) - saturate(x) - saturate(y))
        + (k1 + 1) * x * y * (2 * k1 + x + y) / ((k1 + x) * (k1 + y) * (k1 + x + y))
    )

    tf, length, mean_len, n_docs, df = sp.symbols("tf length mean_len n_docs df", positive=True)
    b = sp.Rational(3, 4)
    k1t = sp.Rational(6, 5)
    idf = sp.log(1 + (n_docs - df + sp.Rational(1, 2)) / (df + sp.Rational(1, 2)))
    tbm25 = idf * (k1t + 1) * tf / (tf + k1t * ((1 - b) + b * length / mean_len))
    tbm25_single_day = sp.simplify(tbm25.subs({tf: 1, length: 1, mean_len: 1}) / idf)

    s, h1, h2, a1, b1, b2 = sp.symbols("s h1 h2 a1 b1 b2")
    u0 = s
    u1 = h1 - a1 * s
    u2 = h2 - b2 * h1 - b1 * s
    gs_check = (
        sp.simplify(u0 - s) == 0
        and sp.simplify(a1 * u0 + u1 - h1) == 0
        and sp.simplify((b1 + b2 * a1) * u0 + b2 * u1 + u2 - h2) == 0
    )

    return {
        "bm25CrossSaturationZero": bm25_diff == 0,
        "singleDayTbm25ConstantRatio": tbm25_single_day == 1,
        "gramSchmidt3SpanExact": bool(gs_check),
    }


def float_row_to_scaled_ints(row: np.ndarray) -> tuple[list[int], int]:
    """Convert binary64 entries to exact rationals scaled by 2^shift to exact integers."""
    fracs = [Fraction(float(v)) for v in row]
    max_shift = max((f.denominator.bit_length() - 1 for f in fracs if f != 0), default=0)
    ints = []
    for f in fracs:
        assert (f.denominator & (f.denominator - 1)) == 0
        shift = max_shift - (f.denominator.bit_length() - 1)
        ints.append(f.numerator << shift)
    return ints, max_shift


def build_witness_rows(npz, basis_indices: list[int], target_space: str = "S100"):
    count = int(npz["count"])
    curve_group = npz["static_curve_group"]
    rows_float = []
    row_tags = []
    for wi in range(count):
        xc = npz[f"Xc_{wi}"]
        if target_space == "S100":
            curves = npz[f"B100_{wi}"]
        elif target_space == "S20":
            curves = npz[f"B20_{wi}"]
        else:
            curves = np.ones((5, 1), dtype=np.float64)
        meta = json.loads(str(npz[f"meta_{wi}"]))
        sub_xc = xc[:, basis_indices]
        cand_norms = np.linalg.norm(sub_xc, axis=1)
        cands = np.unique(
            np.r_[
                np.argsort(-cand_norms)[:15],
                np.argmax(np.abs(sub_xc), axis=0),
                np.argmax(sub_xc, axis=0),
                np.argmin(sub_xc, axis=0),
            ]
        )
        slots = [0, 2, 5, 10, 15, min(19, curves.shape[1] - 1)]
        if target_space == "S100" and curves.shape[1] > 25:
            slots.append(25)
        slots = sorted(set(s for s in slots if s < curves.shape[1]))
        for ci in cands:
            for sl in slots:
                vec = sub_xc[ci] * curves[curve_group[basis_indices], sl]
                if np.linalg.norm(vec) > 1e-12:
                    rows_float.append(vec)
                    row_tags.append((meta["dataset"], meta["id"], meta["time_kind"], int(ci), int(sl)))
    m_pool = np.vstack(rows_float)
    r = len(basis_indices)
    col_n = np.linalg.norm(m_pool, axis=0)
    row_n = np.linalg.norm(m_pool / col_n, axis=1)
    m_scaled = (m_pool / col_n) / row_n[:, None]
    _, _, perm = scipy.linalg.qr(m_scaled.T, pivoting=True, check_finite=False)
    sel = list(perm[:r])
    return m_pool[sel], [row_tags[i] for i in sel]


def certify_space(npz, static_names: list[str], basis_names: list[str], space_name: str, lean_out: Path | None = None):
    basis_indices = [static_names.index(n) for n in basis_names]
    r_expected = len(basis_indices)
    w_float, row_tags = build_witness_rows(npz, basis_indices, target_space=space_name)
    a_int_rows = []
    row_shifts = []
    for row in w_float:
        ints, sh = float_row_to_scaled_ints(row)
        a_int_rows.append(ints)
        row_shifts.append(sh)

    a_sym = sp.Matrix(a_int_rows)
    det_zz = int(a_sym.det())
    assert det_zz != 0, f"{space_name} witness minor determinant was zero!"
    det_digits = len(str(abs(det_zz)))

    prime = PRIME
    if det_zz % prime == 0:
        prime = 1_000_000_009
        assert det_zz % prime != 0
    a_mod = a_sym.applyfunc(lambda v: int(v) % prime)
    b_mod = sp.Matrix(a_int_rows).inv_mod(prime)
    prod = (b_mod * a_mod).applyfunc(lambda v: int(v) % prime)
    assert prod == sp.eye(r_expected), f"{space_name} modular inverse failed!"

    if lean_out is not None:
        lines = [
            "-- Auto-generated exact modular rank certificate data from SymPy ZZ/GF(p)",
            "set_option maxRecDepth 16384",
            f"def certDim : Nat := {r_expected}",
            f"def certPrime : Int := {prime}",
            "",
        ]
        for r in range(r_expected):
            vals = ", ".join(str(int(b_mod[r, c])) for c in range(r_expected))
            lines.append(f"def bRow_{r} : List Int := [{vals}]")
        lines.append("")
        for c in range(r_expected):
            vals = ", ".join(str(int(a_mod[r, c])) for r in range(r_expected))
            lines.append(f"def aCol_{c} : List Int := [{vals}]")
        lines.append("")
        b_refs = ", ".join(f"bRow_{r}" for r in range(r_expected))
        a_refs = ", ".join(f"aCol_{c}" for c in range(r_expected))
        lines.append(f"def certBRows : List (List Int) := [{b_refs}]")
        lines.append(f"def certACols : List (List Int) := [{a_refs}]")
        lean_out.write_text("\n".join(lines) + "\n" + LEAN_BODY.lstrip(), encoding="utf-8")

    return {
        "rank": r_expected,
        "basisColsOrder": basis_names,
        "witnessRows": row_tags,
        "maxWitnessRowDyadicShift": max(row_shifts),
        "exactZZDetNonZero": True,
        "exactZZDetBitLength": int(abs(det_zz).bit_length()),
        "exactZZDetDecimalDigits": det_digits,
        "modularPrime": prime,
    }


def exact_single_query_cert(xc: np.ndarray, curves: np.ndarray, curve_group: np.ndarray, target_rank: int):
    """Verify exact ZZ determinant of a target_rank x target_rank rational minor from one query."""
    _, rx = scipy.linalg.qr(xc, mode="economic", check_finite=False)
    _, rb = scipy.linalg.qr(curves.T, mode="economic", check_finite=False)
    factor = np.empty((rx.shape[0] * rb.shape[0], xc.shape[1]))
    for g in range(5):
        mask = curve_group == g
        factor[:, mask] = np.einsum("ir,jr->ijr", rx[:, mask], rb[:, g : g + 1]).reshape(rx.shape[0] * rb.shape[0], -1)
    norms = np.linalg.norm(factor, axis=0)
    active = np.flatnonzero(norms > 1e-12)
    _, _, col_perm = scipy.linalg.qr(factor[:, active] / norms[active], pivoting=True, check_finite=False)
    chosen_cols = active[col_perm[:target_rank]]

    sub = xc[:, chosen_cols]
    cand_norms = np.linalg.norm(sub, axis=1)
    cands = np.unique(np.r_[np.argsort(-cand_norms)[: min(len(cand_norms), 60)], np.argmax(np.abs(sub), axis=0)])
    slots = list(range(min(curves.shape[1], 26)))
    pool = [sub[ci] * curves[curve_group[chosen_cols], sl] for ci in cands for sl in slots]
    p_mat = np.vstack(pool)
    _, _, row_perm = scipy.linalg.qr(p_mat.T, pivoting=True, check_finite=False)
    minor_float = p_mat[row_perm[:target_rank]]

    a_rows = [float_row_to_scaled_ints(row)[0] for row in minor_float]
    det_val = int(sp.Matrix(a_rows).det())
    assert det_val != 0
    return {
        "cols": [int(c) for c in chosen_cols],
        "detIsZero": False,
        "detBitLength": int(abs(det_val).bit_length()),
        "detDecimalDigits": len(str(abs(det_val))),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--results", required=True, type=Path)
    parser.add_argument("--witnesses", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--lean-out", type=Path)
    args = parser.parse_args()

    t0 = perf_counter()
    results = json.loads(args.results.read_text(encoding="utf-8"))
    npz = np.load(args.witnesses, allow_pickle=False)
    static_names = [str(x) for x in npz["static_names"]]
    curve_group = npz["static_curve_group"]

    sym_ids = symbolic_identities()
    space_certs = {}
    for sp_name in ("S100", "S20", "CandidateOnly"):
        g_info = results["global"][sp_name]
        lean_target = args.lean_out if sp_name == "S100" else None
        space_certs[sp_name] = certify_space(npz, static_names, g_info["basisColsOrder"], sp_name, lean_out=lean_target)

    n_wit = int(npz["count"])
    single_certs = {}
    for wi in range(n_wit):
        meta = json.loads(str(npz[f"meta_{wi}"]))
        if meta["time_kind"] == "none" and "nonTemporal" not in single_certs:
            single_certs["nonTemporal"] = {
                **meta,
                **exact_single_query_cert(npz[f"Xc_{wi}"], npz[f"B100_{wi}"], curve_group, meta["rank_100"]),
            }
        elif meta["time_kind"] == "bounded" and "boundedTemporal" not in single_certs:
            single_certs["boundedTemporal"] = {
                **meta,
                **exact_single_query_cert(npz[f"Xc_{wi}"], npz[f"B100_{wi}"], curve_group, meta["rank_100"]),
            }
        if len(single_certs) == 2:
            break

    idx = {n: static_names.index(n) for n in static_names}
    max_err = {
        "lineage_eq_0": 0.0,
        "residual_eq_joint_minus_independent": 0.0,
        "jointHop1_eq_half_joint_plus_hop1": 0.0,
        "sessionVector_eq_nodeVector": 0.0,
        "eventGrainMatch_eq_eventRecordCoverage": 0.0,
    }
    for wi in range(n_wit):
        xc = npz[f"Xc_{wi}"]
        max_err["lineage_eq_0"] = max(max_err["lineage_eq_0"], float(np.max(np.abs(xc[:, idx["lineage"]]))))
        max_err["residual_eq_joint_minus_independent"] = max(
            max_err["residual_eq_joint_minus_independent"],
            float(
                np.max(
                    np.abs(xc[:, idx["neighbor.residual"]] - (xc[:, idx["neighbor.joint"]] - xc[:, idx["neighbor.independent"]]))
                )
            ),
        )
        max_err["jointHop1_eq_half_joint_plus_hop1"] = max(
            max_err["jointHop1_eq_half_joint_plus_hop1"],
            float(
                np.max(
                    np.abs(xc[:, idx["neighbor.jointHop1"]] - 0.5 * (xc[:, idx["neighbor.joint"]] + xc[:, idx["neighbor.hop1"]]))
                )
            ),
        )
        max_err["sessionVector_eq_nodeVector"] = max(
            max_err["sessionVector_eq_nodeVector"],
            float(np.max(np.abs(xc[:, idx["sessionVector"]] - xc[:, idx["nodeVector"]]))),
        )
        max_err["eventGrainMatch_eq_eventRecordCoverage"] = max(
            max_err["eventGrainMatch_eq_eventRecordCoverage"],
            float(np.max(np.abs(xc[:, idx["event.grainMatch"]] - xc[:, idx["event.recordCoverage"]]))),
        )

    cert_report = {
        "symbolicIdentities": sym_ids,
        "spaceCerts": space_certs,
        "singleQueryExactCerts": single_certs,
        "witnessIdentityMaxAbsError": max_err,
    }
    args.out.write_text(json.dumps(cert_report, indent=2) + "\n", encoding="utf-8")
    print(f"SymPy certification complete in {perf_counter() - t0:.2f}s")


if __name__ == "__main__":
    main()
