"""Offline QKV brightness, candidate-cone conditioning and evidence selection."""
from dataclasses import dataclass
from time import perf_counter

import numpy as np
from scipy import sparse
from scipy.special import ndtr

from bidirectional_ray import (
    _row_normalize_sparse_no_diag, analytic_omega_brightness, build_bidir_subspace_basis,
    build_space_common_base, compute_forward_ab_bank, compute_reverse_residuals,
    reverse_spectral_directions,
)
from qkv_kernels import relation_kernel
from residual_budget_selection import potential_value


STEPS = (0, 1, 2, 4, 8)
BEAMS = 4
DRAWS = 64
SIGMA = .65
K = 20


def unit(x):
    return x / np.maximum(1e-12, np.linalg.norm(x, axis=-1, keepdims=True))


def probability(x, axis=-1):
    x = np.asarray(x, dtype=float)
    total = x.sum(axis=axis, keepdims=True)
    return np.divide(x, total, out=np.full_like(x, 1 / x.shape[axis]), where=total > 1e-15)


def incidence(scores, ids, k=K):
    """Fixed memory-ID tie rule, with exactly min(k,N) selected in each draw."""
    selected = np.argsort(-scores[ids], axis=0, kind="stable")[:k]
    out = np.zeros(scores.shape, dtype=bool)
    np.put_along_axis(out, ids[selected], True, axis=0)
    return out


def membership(hits, p, offsets):
    """P(i), and E[B|i]. Zero-mass conditionals remain zero."""
    brightness = hits @ p
    moment = hits @ (p[:, None] * offsets)
    conditional = np.divide(moment, brightness[:, None], out=np.zeros_like(moment),
                            where=brightness[:, None] > 0)
    return brightness, conditional


def competitive_brightness(z, anchor, k=K):
    """Gaussian pairwise-score differences against the competitors around the cutoff."""
    n = len(z)
    if n <= k:
        return np.ones(n)
    mu = z @ anchor
    order = np.argsort(-mu, kind="stable")
    # One extra competitor permits excluding the candidate itself.
    near = order[max(0, k - 5):min(n, k + 5)]
    rival = z[near]
    sd = SIGMA * np.sqrt(np.maximum(0., (z * z).sum(axis=1)[:, None]
                                       + (rival * rival).sum(axis=1)[None, :] - 2 * z @ rival.T))
    delta = mu[:, None] - mu[near]
    valid = np.arange(n)[:, None] != near
    sd = np.maximum(sd, 1e-6)
    low, high = -float(np.max(abs(delta)) + 10 * sd.max()), float(np.max(abs(delta)) + 10 * sd.max())
    for _ in range(24):
        center = (low + high) / 2
        score = (ndtr((delta + center) / sd) * valid).sum(axis=1) / valid.sum(axis=1)
        if score.sum() > k:
            high = center
        else:
            low = center
    return score


class Transport:
    """QKV K parameters for candidate-by-beam brightness, with isolate passthrough."""
    def __init__(self, relations):
        self.ops = tuple(_row_normalize_sparse_no_diag(relations[name])
                         for name in ("turn", "time", "session"))
        self.degree = sum((np.asarray(op.sum(axis=1)).ravel() > 0).astype(int) for op in self.ops)
        inv = np.divide(1., self.degree, out=np.zeros(len(self.degree)), where=self.degree > 0)
        self.compiled = (sparse.diags(inv) @ sum(self.ops) + sparse.diags((self.degree == 0).astype(float))).tocsr()

    def apply(self, light):
        return self.compiled @ light

    def reference(self, light):
        # Each lane can share the same gather/contract; missing relations are masked per row.
        h = np.broadcast_to(np.eye(light.shape[1])[:, None, :],
                            (light.shape[1], len(self.ops), light.shape[1]))
        out = relation_kernel(self.ops, light, h)
        return np.divide(out, self.degree[:, None], out=light.copy(), where=self.degree[:, None] > 0)


@dataclass
class RayState:
    light: np.ndarray
    beam: np.ndarray
    p: np.ndarray
    centers: np.ndarray
    hits: np.ndarray
    scores: np.ndarray
    weights: np.ndarray
    conditional: np.ndarray


def illuminate(z, anchor, basis, noise, centers, p, ids):
    residual = (noise + centers[:, None, :]).reshape(len(p), z.shape[1])
    weights = anchor + residual
    scores = z @ weights.T
    hits = incidence(scores, ids)
    light, conditional = membership(hits, p, residual)
    # Beam means must reflect conditional, possibly unequal, draw weights.
    within = probability(p.reshape(len(centers), -1))
    beam = np.einsum("nbj,bj->nb", hits.reshape(len(z), len(centers), -1), within)
    assert abs(light.sum() - min(K, len(z))) < 1e-10
    return RayState(light, beam, p, centers, hits, scores, weights @ basis, conditional)


def feedback(z, transport, initial, prior, state, *, rate, mode):
    """Intersection weights and candidate-conditioned residual directions."""
    groups = len(initial)
    signal = transport.apply(state.beam) if transport is not None else state.beam
    if mode != "multi":
        signal = np.repeat((signal @ probability(state.p.reshape(groups, -1).sum(axis=1)))[:, None],
                           groups, axis=1)
    pools = probability(signal.T)
    top = state.hits.reshape(len(z), groups, -1)
    # G^T pools assigns probability only through actual candidate/direction intersections.
    affinity = np.einsum("nbj,bn->bj", top, pools)
    target = probability((affinity + 1e-12).ravel() * prior)
    pooled_residual = pools @ state.conditional
    mean_shift = pools @ z
    aim = initial + .5 * unit(pooled_residual + mean_shift)
    if mode == "residual":
        target = state.p
    return (1 - rate) * state.centers + rate * aim, probability((1 - rate) * state.p + rate * target)


def trajectory(z, anchor, basis, noise, centers, ids, transport, rate, mode, start=None):
    prior = np.full(noise.shape[0] * noise.shape[1], 1 / (noise.shape[0] * noise.shape[1]))
    results, metrics = {}, []
    state = start or illuminate(z, anchor, basis, noise, centers, prior, ids)
    two_back = None
    for step in range(1, 9):
        t0 = perf_counter()
        moved, p = feedback(z, transport, centers, prior, state, rate=rate, mode=mode)
        nxt = illuminate(z, anchor, basis, noise, moved, p, ids)
        elapsed = (perf_counter() - t0) * 1000
        mass = min(K, len(z))
        disagreement = float(abs(nxt.beam - nxt.light[:, None]).sum() / (mass * len(centers)))
        metrics.append({"lightL1": float(abs(nxt.light - state.light).sum() / mass),
                        "probabilityL1": float(abs(p - state.p).sum()),
                        "directionRms": float(np.sqrt(np.mean(np.sum((moved - state.centers) ** 2, axis=1)))),
                        "effectiveDraws": float(1 / np.dot(p, p)), "litCandidates": int((nxt.light > 0).sum()),
                        "ms": elapsed, "beamDisagreement": disagreement,
                        "lag2LightL1": float(abs(nxt.light - two_back).sum() / mass) if two_back is not None else None})
        if step in STEPS:
            results[step] = nxt
        two_back, state = state.light, nxt
    return results, metrics


def prepare(raw, rels, m, q, mask, ids):
    start = perf_counter()
    base = build_space_common_base(raw)
    base_ms = (perf_counter() - start) * 1000
    u, act, a, tidf, score = (base[k] for k in ("u", "act", "a_vec", "w_tidf", "s_a"))
    start = perf_counter()
    fwd = compute_forward_ab_bank(u, act, tidf, a, score, rels["turn"], m, q, mask)
    fwd_ms = (perf_counter() - start) * 1000
    start = perf_counter()
    reverse = compute_reverse_residuals(u, act, score, m, q, mask)
    rev_ms = (perf_counter() - start) * 1000
    start = perf_counter()
    spectral = reverse_spectral_directions(u, reverse.r_foc, reverse.g_top, act, tidf,
                                           forward_basis=np.vstack((a[None], fwd["b_bank"])))
    basis = build_bidir_subspace_basis(a, fwd["b_bank"], spectral["b_rev"])
    if not len(basis):
        basis = np.eye(1, u.shape[1])
    legacy = analytic_omega_brightness(u, a, basis)
    anchor, z = legacy["w0_sub"], legacy["z_sub"]
    rng = np.random.default_rng(222)
    half = rng.normal(0., SIGMA, size=(BEAMS, DRAWS // (2 * BEAMS), len(basis)))
    noise = np.concatenate((half, -half), axis=1)
    centers = np.vstack((np.zeros(len(basis)), .5 * (fwd["b_bank"][[0, 2, 3]] @ basis.T)))
    p = np.full(DRAWS, 1 / DRAWS)
    setup = base_ms + fwd_ms + rev_ms + (perf_counter() - start) * 1000
    start = perf_counter()
    pure = illuminate(z, anchor, basis, noise, np.zeros_like(centers), p, ids)
    pure_ms = setup + (perf_counter() - start) * 1000
    start = perf_counter()
    both = illuminate(z, anchor, basis, noise, centers, p, ids)
    times = {"simplePool": base_ms, "A": base_ms, "forwardAB": base_ms + fwd_ms,
             "reverseLOO": base_ms + rev_ms, "fixedApprox": setup, "pureBrightness": pure_ms,
             "joint0": setup + (perf_counter() - start) * 1000}
    return base, fwd, reverse, legacy, basis, noise, centers, pure, both, times


def select(beam, coverage, query_weights, sizes, ids, budget, transport=None, elastic=True, limit=None):
    """Budgeted greedy selection, with unfilled beam and term demands as state."""
    chosen = []
    seen = np.zeros(len(beam), dtype=bool)
    remaining = np.ones(beam.shape[1]) / beam.shape[1]
    terms = query_weights.copy()
    used = 0
    light = beam.copy()
    while limit is None or len(chosen) < limit:
        fit = ~seen if budget is None else (~seen) & (used + sizes <= budget)
        if not fit.any():
            break
        gain = light @ remaining
        if len(terms):
            gain += coverage @ terms
        if elastic and budget is not None:
            gain -= .4 * (potential_value("quadratic", (used + sizes) / budget)
                          - potential_value("quadratic", used / budget))
        i = int(ids[np.argmax(np.where(fit[ids], gain[ids], -np.inf))])
        chosen.append(i)
        seen[i] = True
        used += sizes[i]
        remaining *= 1 - np.clip(light[i], 0, 1)
        terms *= 1 - coverage[i]
        if transport is not None:
            light[i] = 0
            light = .5 * light + .5 * transport.apply(light)
            light[seen] = 0
    return np.asarray(chosen, dtype=int)
