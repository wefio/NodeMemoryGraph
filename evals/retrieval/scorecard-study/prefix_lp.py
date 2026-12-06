"""Exact certificates for the fixed-prefix LP over frozen binary64 scorecards."""
from collections.abc import Callable
from dataclasses import dataclass
from fractions import Fraction

import numpy as np
from scipy.optimize import linprog
from sympy import Matrix


@dataclass
class Region:
    coefficients: np.ndarray
    rhs: np.ndarray
    strict: np.ndarray
    rows: list[tuple[int, int, int]]
    box: tuple[float, float]
    exact_comparison: Callable[[int, int, int], tuple[list[Fraction], Fraction]]

    @property
    def dimensions(self):
        return self.coefficients.shape[1]

    def exact_row(self, index):
        slot, selected, rival = self.rows[index]
        if slot == -1:
            endpoint = self.box[1] if rival > 0 else -self.box[0]
            return [Fraction(rival if j == selected else 0) for j in range(self.dimensions)], Fraction(endpoint)
        return self.exact_comparison(slot, selected, rival)


def comparison_region(size, dimensions, prefix, compare, exact, last_only, box):
    """Use opponent minus selected ≤ 0, strict for opponents earlier in input order."""
    assert 0 < len(prefix) <= 25 and len(prefix) == len(set(prefix))
    assert all(0 <= i < size for i in prefix)
    coefficients = [np.eye(dimensions), -np.eye(dimensions)]
    rhs = [np.full(dimensions, box[1]), np.full(dimensions, -box[0])]
    strict = [np.zeros(2 * dimensions, dtype=bool)]
    rows = [(-1, j, sign) for sign in (1, -1) for j in range(dimensions)]
    available = np.ones(size, dtype=bool)
    for k, i in enumerate(prefix):
        available[i] = False
        if last_only and k != len(prefix) - 1:
            continue
        opponents = np.flatnonzero(available)
        c, bound = compare(k, i, opponents)
        coefficients.append(c)
        rhs.append(bound)
        strict.append(opponents < i)
        rows.extend((k, i, int(j)) for j in opponents)
    return Region(np.vstack(coefficients), np.concatenate(rhs), np.concatenate(strict), rows, box, exact)


def prefix_region(a, curves, prefix, last_only=False, box=(0.5, 1.5)):
    def compare(k, i, opponents):
        difference = a[opponents] - a[i]
        return difference[:, 1:] * curves[k, 1:], -difference[:, 0]

    def exact(k, i, j):
        left, right, weights = a[i], a[j], curves[k]
        coefficients = [(Fraction(float(right[t])) - Fraction(float(left[t]))) * Fraction(float(weights[t]))
                        for t in range(1, a.shape[1])]
        return coefficients, Fraction(float(left[0])) - Fraction(float(right[0]))

    return comparison_region(len(a), a.shape[1] - 1, prefix, compare, exact, last_only, box)


def slot_prefix_region(base, terms, prefix, box):
    """Use the affine scores captured along the proposed selection history."""
    def compare(k, i, opponents):
        return terms[k, opponents] - terms[k, i], base[k, i] - base[k, opponents]

    def exact(k, i, j):
        coefficients = [Fraction(float(right)) - Fraction(float(left)) for left, right in zip(terms[k, i], terms[k, j])]
        return coefficients, Fraction(float(base[k, i])) - Fraction(float(base[k, j]))

    return comparison_region(base.shape[1], terms.shape[2], prefix, compare, exact, False, box)


def verify_witness(region, weights):
    for i, strict in enumerate(region.strict):
        coefficients, rhs = region.exact_row(i)
        slack = rhs - sum(coefficient * weight for coefficient, weight in zip(coefficients, weights))
        if slack < 0 or (strict and slack == 0):
            return False
    return True


def recover_vertex(region, system, solution, use_margin):
    """Recover a rational basic solution from the solver's active rows."""
    dimension = system.shape[1]
    active = np.argsort(np.abs(region.rhs - system @ solution))
    basis = []
    for i in active:
        if np.linalg.matrix_rank(system[[*basis, i]], tol=1e-12) > len(basis):
            basis.append(int(i))
        if len(basis) == dimension:
            exact = [region.exact_row(j) for j in basis]
            rows = [v + ([int(region.strict[j])] if use_margin else [])
                    for j, (v, _) in zip(basis, exact)]
            matrix = Matrix(rows)
            if matrix.det() == 0:
                return None
            vertex = matrix.inv() * Matrix([b for _, b in exact])
            return [Fraction(str(x)) for x in vertex][:region.dimensions]
    return None


def format_certificate(region, support, y, strict_only):
    exact = [region.exact_row(i) for i in support]
    lhs = [sum(m * c[j] for m, (c, _) in zip(y, exact)) for j in range(region.dimensions)]
    rhs = sum(m * b for m, (_, b) in zip(y, exact))
    margin = sum(m for i, m in zip(support, y) if region.strict[i])
    if any(lhs) or any(m <= 0 for m in y):
        return None
    contradiction = (margin > 0 and rhs <= 0) if strict_only else rhs < 0
    if not contradiction:
        return None
    iis = not strict_only and Matrix([v for v, _ in exact]).rank() == len(support) - 1
    return {
        "kind": "no-positive-margin" if strict_only else "closed-farkas",
        "rhs": str(rhs),
        "marginCoefficient": str(margin) if strict_only else None,
        "irreducibleClosedSupport": iis,
        "support": [
            {"row": region.rows[i], "strict": bool(region.strict[i]), "multiplier": str(m),
             "coefficients": [str(f) for f in c], "rhs": str(b)}
            for i, m, (c, b) in zip(support, y, exact)
        ],
    }


def box_certificate(region):
    """Try the exact certificate from one comparison and the box endpoints."""
    matrix = region.coefficients
    approximate = (matrix * np.where(matrix < 0, region.box[1], region.box[0])).sum(axis=1) - region.rhs
    for i in np.flatnonzero(approximate > 0):
        coefficients, _ = region.exact_row(i)
        support = [int(i)]
        multipliers = [Fraction(1)]
        for j, coefficient in enumerate(coefficients):
            if coefficient:
                support.append(j + (region.dimensions if coefficient > 0 else 0))
                multipliers.append(abs(coefficient))
        proof = format_certificate(region, support, multipliers, strict_only=False)
        if proof is not None:
            return proof
    return None


def certificate(region, strict_only=False):
    """Recover and verify a sparse rational Farkas or no-positive-margin certificate."""
    normalization = region.strict if strict_only else np.ones(len(region.rhs))
    normalized_rhs = [0] * region.dimensions + [1]
    result = linprog(region.rhs, A_eq=np.vstack([region.coefficients.T, normalization]),
                     b_eq=normalized_rhs, method="highs-ds")
    if not result.success:
        return None
    support = np.flatnonzero(result.x > 1e-10).tolist()
    if not support:
        return None
    exact = [region.exact_row(i) for i in support]
    normal = [int(normalization[i]) for i in support]
    columns = Matrix([v for v, _ in exact]).T
    system = columns.col_join(Matrix([normal]))
    if system.rank() != len(support):
        return None
    try:
        solution = system.gauss_jordan_solve(Matrix(normalized_rhs))[0]
    except ValueError:
        return None
    y = [Fraction(str(x)) for x in solution]
    return format_certificate(region, support, y, strict_only)


def decide(region, identity_first=False):
    if identity_first and verify_witness(region, [Fraction(1)] * region.dimensions):
        return {"status": "feasible", "weights": ["1"] * region.dimensions}
    proof = box_certificate(region)
    if proof is not None:
        return {"status": "infeasible", "certificate": proof}
    use_margin = bool(region.strict.any())
    system = (np.column_stack([region.coefficients, region.strict]) if use_margin
              else region.coefficients)
    objective = [0] * region.dimensions + ([-1] if use_margin else [])
    numerical = linprog(objective, A_ub=system, b_ub=region.rhs,
                        bounds=[(None, None)] * len(objective), method="highs-ds")
    if numerical.success:
        weights = [Fraction(float(x)).limit_denominator(10**9) for x in numerical.x[:region.dimensions]]
        if verify_witness(region, weights):
            return {"status": "feasible", "weights": list(map(str, weights))}
        recovered = recover_vertex(region, system, numerical.x, use_margin)
        if recovered is not None and verify_witness(region, recovered):
            return {"status": "feasible", "weights": list(map(str, recovered))}
    proof = certificate(region)
    if proof is None and use_margin:
        proof = certificate(region, strict_only=True)
    if proof is not None:
        return {"status": "infeasible", "certificate": proof}
    return {"status": "unresolved", "solverStatus": int(numerical.status)}
