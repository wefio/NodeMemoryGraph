"""Label-free scoring and set selection after a single QKV expansion."""
import numpy as np

from adaptive_qkv import LANE_IDS, scale_columns
from qkv_factor import CHANNELS


def branch_weights(base, roots, ray, mode):
    """Each source owns one signed budget across its own distinct descendants."""
    columns = []
    parents = []
    for branch, raw, independent in roots:
        block = independent if mode == "independent" else raw
        columns.append(block)
        parents.extend([tuple(LANE_IDS[CHANNELS.index(name)] for name in branch.leaves)] * block.shape[1])
    u, active = scale_columns(np.column_stack((base, *columns)))
    members = np.eye(base.shape[1], u.shape[1], dtype=bool)
    for i, source in enumerate(LANE_IDS):
        indices = [j for j, leaves in enumerate(parents, start=base.shape[1]) if source in leaves]
        members[source, indices] = True
    weights = active * (np.log((len(u) + 1.) / (1. + u.sum(axis=0))) if mode != "uniform" else 1.)
    coefficients = np.zeros(u.shape[1])
    for source in range(len(ray)):
        indices = np.flatnonzero(members[source] & (weights > 0))
        if mode == "distinct" and len(indices):
            _, first = np.unique(u[:, indices].T, axis=0, return_index=True)
            indices = indices[np.sort(first)]
        # An inactive source with no active descendants has no centered response.
        if len(indices) == 0:
            indices = np.array([source])
            shares = np.ones(1)
        else:
            shares = weights[indices] / weights[indices].sum()
        coefficients[indices] += ray[source] * shares
    return u - u.mean(axis=0), coefficients


def property_residual(q, m, available, pool, demand=None):
    """Masked mean in each property, standardized using all observed candidates."""
    a = available.astype(float)
    total = a.T @ pool
    observed = np.where(available, m, 0.)
    mean = np.divide(observed.T @ pool, total, out=np.zeros_like(q), where=total > 0)
    count = a.sum(axis=0)
    unconditional = observed.sum(axis=0) / np.maximum(count, 1.)
    z = np.where(available, m - unconditional, 0.)
    sd = np.linalg.norm(z, axis=0) / np.sqrt(np.maximum(count, 1.))
    valid = (total > 0) & (sd > 1e-12)
    r = np.where(valid, q - mean, 0.)
    if demand is not None:
        r *= demand
    else:
        r /= np.maximum(1, np.linalg.norm(r))
    z = np.divide(z, sd, out=np.zeros_like(z), where=valid)
    return z @ r, r


def response_correction(frame, target, old, *, orthogonal):
    """Covariance readout in unit-norm coordinates; raw frame normalized by operator norm."""
    if not frame.shape[1]:
        return np.zeros_like(old)
    overlap = frame.T @ target
    scale = 1. if orthogonal else np.linalg.norm(frame.T @ frame, ord=2)
    return (np.linalg.norm(old) / np.sqrt(len(old))) * (frame @ overlap) / max(scale, 1e-12)


def boundary_leverage(old, order, frame, k):
    """Compare the nearest two candidates across the old cutoff with each boundary anchor."""
    if len(old) <= k or not frame.shape[1]:
        return np.zeros_like(old)
    anchors = np.full(len(old), order[k - 1])
    anchors[order[:k]] = order[k]
    # The typical adjacent gap sets the resolution of the local margin.
    gap = np.abs(np.diff(old[order]))
    epsilon = max(1e-12, np.median(gap[gap > 0]) if (gap > 0).any() else 0.)
    differences = np.linalg.norm(frame - frame[anchors], axis=1)
    ratio = differences / (epsilon + abs(old - old[anchors]))
    return ratio / max(1e-12, ratio.max())


def beam_responses(scores, order, k):
    """Shared [0,1] units above each ray's competing cutoff; zero on flat rays."""
    cutoff = scores[order[min(k, len(order) - 1)], np.arange(scores.shape[1])]
    surplus = np.maximum(scores - cutoff, 0.)
    return surplus / np.maximum(surplus.max(axis=0), 1e-12)


def choose_bundle(responses, fallback, sizes, *, limit, budget=None, elastic=False, weights=None):
    """Greedily cover unmet ray responses; complete the budget with the shared fallback."""
    selected = []
    active = np.ones(len(responses), dtype=bool)
    target = np.zeros(responses.shape[1])
    used = 0
    for _ in range(limit):
        eligible = active if budget is None else active & (sizes <= budget - used)
        if not eligible.any():
            break
        remaining = np.maximum(responses - target, 0.)
        gain = remaining.mean(axis=1) if weights is None else remaining @ weights
        if elastic:
            # Mean ray attainment and the quadratic cost both have total range [0, 1].
            gain -= (sizes / budget) * ((2 * used + sizes) / budget)
        best = np.argmax(np.where(eligible, gain, -np.inf)[fallback])
        pick = fallback[best]
        if gain[pick] <= 0.:
            break
        selected.append(pick)
        active[pick] = False
        used += sizes[pick]
        target = np.maximum(target, responses[pick])
    for i in fallback[active[fallback]]:
        if len(selected) == limit:
            break
        if budget is None or sizes[i] <= budget - used:
            selected.append(i)
            used += sizes[i]
    return np.asarray(selected, dtype=int)
