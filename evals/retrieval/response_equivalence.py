"""Audit candidate responses or paired unified-graph-frontier query exports."""
import argparse
from collections import Counter
from itertools import combinations
import json
from pathlib import Path

import numpy as np


def normalized(rows):
    x = np.asarray(rows, dtype=float)
    if x.ndim != 2 or not len(x) or not np.isfinite(x).all():
        raise ValueError("expected a finite, nonempty response matrix")
    # Subtract a reference first so an exactly constant column stays exactly zero.
    x = x - x[:1]
    x -= x.mean(axis=0)
    scale = np.linalg.norm(x, axis=0)
    return x / np.where(scale > 0, scale, 1)


def spectrum(gram):
    e = np.linalg.eigvalsh(gram)[::-1]
    e = e[e > max(0, e[0] * 1e-10)]
    if not len(e):
        return dict(rank=0, energy95=0, effective=0)
    p = e / e.sum()
    return dict(rank=len(e), energy95=int(np.searchsorted(p.cumsum(), .95)) + 1,
                effective=float(np.exp(-p @ np.log(p))))


def residual(gram, test, sources, target):
    # Fit only on training corpora. The intercept and scale are query-local.
    g = gram[np.ix_(sources, sources)]
    coeff = np.linalg.pinv(g, rcond=1e-10, hermitian=True) @ gram[sources, target]
    v = np.zeros(len(test))
    v[target] = 1
    v[sources] = -coeff
    return max(0., float(v @ test @ v))


def reconstruction(groups, sources, target):
    total = sum(groups.values())
    energy = total[target, target]
    if not energy:
        return None
    held = sum(residual(total - test, test, sources, target) for test in groups.values())
    return dict(activeQueries=int(round(energy)), inSample=residual(total, total, sources, target) / energy,
                heldOut=held / energy if len(groups) > 1 else None)


def matrices(records):
    grams, counts, ranks, products = {}, Counter(), [], {}
    names = None
    for record in records:
        ds, cols = record["dataset"], record["names"]
        if names is None:
            names = cols
            features = [i for i, c in enumerate(cols) if c not in ("anchor", "mlpResidual", "full")]
        if cols != names or len(set(cols)) != len(cols) or not features:
            raise ValueError("inconsistent response columns")
        z = normalized(record["rows"])
        if z.shape[1] != len(cols):
            raise ValueError("column count mismatch")
        counts[ds] += 1
        g = z.T @ z
        grams[ds] = grams.get(ds, 0) + g
        ranks.append(spectrum(g[np.ix_(features, features)]))
        # Fixed low-order interactions, without using the fitted score or labels.
        if "mlpResidual" in cols:
            ix = [cols.index(k) for k in ("zBm25", "zVector", "zF0", "topoBTidf",
                                          "rrf2", "litIdf", "logLen") if k in cols]
            cross = [z[:, a] * z[:, b] for a in ix for b in ix if b >= a]
            bank = normalized(np.column_stack([z[:, features], *cross, z[:, cols.index("mlpResidual")]]))
            products[ds] = products.get(ds, 0) + bank.T @ bank
    if not counts:
        raise ValueError("empty response bank")
    total = sum(grams.values())
    pairs = []
    for i, j in combinations(features, 2):
        energy = total[i, i] * total[j, j]
        if energy:
            pairs.append(dict(a=names[i], b=names[j], cosine=float(total[i, j] / np.sqrt(energy))))
    fit = {name: reconstruction(grams, [i for i in features if i != j], j)
           for j, name in enumerate(names)}
    if products:
        last = len(next(iter(products.values()))) - 1
        fit["mlpWithInteractions"] = reconstruction(products, list(range(last)), last)
    return dict(queries=counts, medianQuery={k: float(np.median([r[k] for r in ranks])) for k in ranks[0]},
                pooled=spectrum(total[np.ix_(features, features)]), reconstruction=fit,
                pairs=sorted(pairs, key=lambda p: -abs(p["cosine"])))


def compare(rows, fields, k):
    f = fields.index
    out = Counter(queries=0, gained=0, lost=0, goldChanged=0, budgetChanged=0)
    digests = {f(field): metric for field, metric in (
        ("rankedIdsDigest", "idsChanged"), ("memberDigest", "membersChanged"),
        ("scoreDigest", "scoreSequenceChanged")) if field in fields}
    for metric in digests.values():
        out[metric] = 0
    for a, b in rows:
        if a[f("questionId")] != b[f("questionId")]:
            raise ValueError("unaligned question IDs")
        left, right = a[f("goldRanks")], b[f("goldRanks")]
        if len(left) != len(right):
            raise ValueError("unaligned gold labels")
        out["queries"] += 1
        for index, metric in digests.items():
            if not a[index] or not b[index]:
                raise ValueError("missing digest")
            out[metric] += a[index] != b[index]
        out["goldChanged"] += left != right
        out["budgetChanged"] += a[f("budgetGoldRanks")] != b[f("budgetGoldRanks")]
        for x, y in zip(left, right, strict=True):
            hit_a, hit_b = 0 < (x or 0) <= k, 0 < (y or 0) <= k
            out["gained"] += hit_b and not hit_a
            out["lost"] += hit_a and not hit_b
            out["hitsA"] += hit_a
            out["hitsB"] += hit_b
    return out


def rankings(data, k):
    arms, fields = data["arms"], data["fields"]
    if k < 1 or len(set(arms)) != len(arms) or len(arms) < 2 or not data["corpora"]:
        raise ValueError("need distinct paired arms and positive k")
    for group in data["corpora"].values():
        if len(group) != len(arms) or not group[0]:
            raise ValueError("missing arm or empty corpus")
    pairs = []
    for i, j in combinations(range(len(arms)), 2):
        corpora = {ds: compare(zip(group[i], group[j], strict=True), fields, k)
                   for ds, group in data["corpora"].items()}
        total = Counter()
        for counts in corpora.values():
            total.update(counts)
        pairs.append(dict(a=arms[i], b=arms[j], total=total, corpora=corpora))
    return dict(k=k, budget=data["budget"], pairs=pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bank", type=Path)
    parser.add_argument("--queries", type=Path, action="append", default=[])
    parser.add_argument("--k", type=int, default=20)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not args.bank and not args.queries:
        parser.error("supply --bank or --queries")
    report = {}
    if args.bank:
        with args.bank.open(encoding="utf8") as stream:
            report["matrix"] = matrices(map(json.loads, stream))
    report["rankings"] = [
        dict(source=path.name, **rankings(json.loads(path.read_text(encoding="utf8")), args.k))
        for path in args.queries
    ]
    args.out.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf8")


if __name__ == "__main__":
    main()
