"""Minimum direction support for a finite menu of replayed rankings."""
from collections import defaultdict
from functools import cached_property
from math import ceil, lcm

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import coo_array

LOSS_SCALE = 1_000_000_000_000
EXACT_COST_LIMIT = 1 << 50


def minimal_alternatives(masks):
    """A superset offers no additional way to meet this recall threshold."""
    minimal = []
    for mask in sorted(set(map(int, masks)), key=lambda m: (m.bit_count(), m)):
        if not any(mask & other == other for other in minimal):
            minimal.append(mask)
    return tuple(minimal)


class Study:
    def __init__(self, hits, supports, corp_id, gold_counts, names):
        self.hits = hits
        self.masks = np.broadcast_to(supports, hits.shape)
        self.names = names
        self.full = (1 << len(names)) - 1
        self.denominators = [int(gold_counts[corp_id == i].sum()) for i in np.unique(corp_id)]
        common = lcm(*self.denominators)
        self.unit = np.asarray([common // self.denominators[i] for i in corp_id], dtype=np.int64)
        self.denominator = common * len(self.denominators)
        self.exact_costs = self.denominator <= EXACT_COST_LIMIT
        assert (self.masks[:, 0] == 0).all()
        self.reference = hits.max(axis=1)
        self.ref_total = self.total(self.reference)
        self.losses = {}

    def total(self, counts):
        return int(self.unit @ counts)

    def metric(self, total):
        return total / self.denominator

    def best(self, mask):
        eligible = self.masks & np.uint64(self.full ^ mask) == 0
        return self.hits.max(axis=1, where=eligible, initial=0)

    def loss(self, mask):
        if mask not in self.losses:
            self.losses[mask] = self.ref_total - self.total(self.best(mask))
        return self.losses[mask]

    def score(self, mask):
        return self.metric(self.ref_total - self.loss(mask))

    def labels(self, packed, mask):
        eligible = self.masks & np.uint64(self.full ^ mask) == 0
        union = np.bitwise_or.reduce(packed, axis=1, where=eligible[:, :, None])
        return int(np.unpackbits(union, axis=1).sum())

    def ablate(self, removed, packed):
        mask = self.full ^ removed
        return {
            "loss": self.metric(self.loss(mask)),
            "affectedQueries": int((self.reference > self.best(mask)).sum()),
            "unreachableLabels": self.labels(packed, self.full) - self.labels(packed, mask),
        }

    def upper_witness(self, budget, mandatory=0):
        mask = self.full
        if self.loss(0) <= budget:
            return 0
        while mask != mandatory:
            removable = mask ^ mandatory
            choices = (mask ^ (1 << i) for i in range(len(self.names)) if removable & (1 << i))
            best = min(choices, key=self.loss)
            if self.loss(best) > budget:
                break
            mask = best
        return mask

    @cached_property
    def requirements(self):
        """Aggregate equal threshold clauses with integer recall costs."""
        costs = defaultdict(int)
        denominator_by_unit = dict(zip(
            (self.denominator // (len(self.denominators) * d) for d in self.denominators),
            self.denominators, strict=True,
        ))
        for baseline, best, unit, outcomes, masks in zip(self.hits[:, 0], self.reference,
                                                         self.unit, self.hits, self.masks, strict=True):
            for needed in range(baseline + 1, best + 1):
                alternatives = minimal_alternatives(masks[outcomes >= needed])
                if alternatives == (0,):
                    continue
                costs[alternatives] += int(unit) if self.exact_costs else LOSS_SCALE // denominator_by_unit[unit]
        return costs

    def solve(self, epsilon, packed, seconds):
        size = len(self.names)
        budget = int(epsilon * self.denominator)
        mandatory = sum(1 << i for i in range(size) if self.loss(self.full ^ (1 << i)) > budget)
        witness = self.upper_witness(budget, mandatory)
        low = mandatory.bit_count()
        status = "forced directions match witness"
        if low < witness.bit_count():
            cap = budget if self.exact_costs else int(epsilon * len(self.denominators) * LOSS_SCALE)
            result = optimize(size, self.requirements, mandatory, cap, witness.bit_count(), seconds)
            status = result.message
            bound = getattr(result, "mip_dual_bound", None)
            if bound is not None and np.isfinite(bound):
                low = max(low, ceil(bound - 1e-7))
            if result.x is not None:
                proposed = sum(1 << i for i in range(size) if result.x[i] > 0.5)
                if self.loss(proposed) <= budget and proposed.bit_count() <= witness.bit_count():
                    witness = proposed
        assert low <= witness.bit_count() and self.loss(witness) <= budget
        return {
            "tolerancePP": float(epsilon * 100), "lower": low, "upper": witness.bit_count(),
            "witness": [name for i, name in enumerate(self.names) if witness & (1 << i)],
            "witnessLoss": self.metric(self.loss(witness)),
            "witnessUnreachableLabels": self.labels(packed, self.full) - self.labels(packed, witness),
            "solver": status,
        }


def optimize(size, costs, mandatory, cap, upper, seconds):
    # One binary variable per direction. Available supports and unmet threshold
    # indicators can be continuous once the direction variables are integral.
    support_vars = {}
    indices, values, rows, limits = [], [], [], []

    def constraint(cols, vals, limit):
        rows.extend([len(limits)] * len(cols))
        indices.extend(cols)
        values.extend(vals)
        limits.append(limit)

    next_var = size
    for support in sorted({mask for alternatives in costs for mask in alternatives}):
        if support.bit_count() == 1:
            support_vars[support] = support.bit_length() - 1
            continue
        support_vars[support] = next_var
        for i in range(size):
            if support & (1 << i):
                constraint([next_var, i], [1, -1], 0)
        next_var += 1
    missed = {}
    for alternatives, cost in costs.items():
        columns = [support_vars[mask] for mask in alternatives]
        if cap and cost <= cap:
            columns.append(next_var)
            missed[next_var] = cost
            next_var += 1
        constraint(columns, [-1] * len(columns), -1)
    if missed:
        # Exact binary scaling keeps the integer relaxation numerically tame.
        divisor = 1 << max(0, cap.bit_length() - 20)
        constraint(list(missed), [cost / divisor for cost in missed.values()], cap / divisor)
    constraint(list(range(size)), [1] * size, upper)
    matrix = coo_array((values, (rows, indices)), shape=(len(limits), next_var)).tocsc()
    integral = np.r_[np.ones(size), np.zeros(next_var - size)]
    lower = np.zeros(next_var)
    lower[:size] = [bool(mandatory & (1 << i)) for i in range(size)]
    return milp(integral, integrality=integral, bounds=Bounds(lower, np.ones(next_var)),
                constraints=LinearConstraint(matrix, -np.inf, limits),
                options={"time_limit": seconds, "mip_rel_gap": 0})
