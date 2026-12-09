"""Query-derived corrections in the orthogonal QKV innovation space."""
import numpy as np

from shared_property_space import R_MAT_NAMES


def property_fit(rel):
    """Use the existing masked negative RMS with unavailable comparisons neutral."""
    value = rel["r_mat"][:, R_MAT_NAMES.index("mat_neg_l2")]
    available = np.logical_and(rel["q_mask"], rel["m_mask"]).reshape(len(value), -1).any(axis=1)
    mean = value[available].mean() if available.any() else 0.
    return np.where(available, value - mean, 0.)


def evidence_turnover(before, after, gold, k):
    """Keep candidate turnover separate from evidence coverage across duplicates."""
    prior, current = before[:k], after[:k]
    gained_rows = np.setdiff1d(current, prior, assume_unique=True)
    lost_rows = np.setdiff1d(prior, current, assume_unique=True)
    a = gold[prior].any(axis=0)
    b = gold[current].any(axis=0)
    return {"enteredCandidates": len(gained_rows), "exitedCandidates": len(lost_rows),
            "enteredEvidenceCandidates": int(gold[gained_rows].any(axis=1).sum()),
            "exitedEvidenceCandidates": int(gold[lost_rows].any(axis=1).sum()),
            "gainedLabels": int((b & ~a).sum()), "lostLabels": int((a & ~b).sum()),
            "netLabels": int(b.sum()) - int(a.sum()), "baseLabels": int(a.sum()),
            "afterLabels": int(b.sum())}
