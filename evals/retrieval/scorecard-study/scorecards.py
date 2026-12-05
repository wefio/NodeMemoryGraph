"""Shared frozen scorecard replay for the offline retrieval experiments."""
from itertools import product

import numpy as np

CUTOFF = 20
SCALES = (0.5, 1.0, 1.5)
PROFILES = np.array(sorted(product(SCALES, repeat=4),
                           key=lambda xs: (sum((x - 1)**2 for x in xs), xs)))
assert np.all(PROFILES[0] == 1)


def evidence_matrix(row):
    relevant = np.zeros((len(row["features"]), row["goldCount"]), dtype=bool)
    for i, labels in enumerate(row["matches"]):
        relevant[i, labels] = True
    return relevant


def profile_prefixes(a, curves, profiles=PROFILES, cutoff=CUTOFF):
    """Replay the production head arithmetic and input-order tie break."""
    assert 0 < cutoff <= 25
    scaled = [profiles[:, j, None] * a[None, :, j + 1] for j in range(a.shape[1] - 1)]
    selected = np.zeros((len(profiles), min(cutoff, len(a))), dtype=np.int32)
    used = np.zeros((len(profiles), len(a)), dtype=bool)
    profile_ids = np.arange(len(profiles))
    for k, w in enumerate(curves[:selected.shape[1]]):
        score = a[None, :, 0]
        for weight, coefficients in zip(w[1:], scaled):
            score = score + weight * coefficients
        score[used] = -np.inf
        winner = np.argmax(score, axis=1)
        used[profile_ids, winner] = True
        selected[:, k] = winner
    return selected
