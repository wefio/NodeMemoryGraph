"""Leave one corpus out. Screen raw Top-20 readouts before HTTP budget validation."""
import argparse
from collections import Counter
import json
from pathlib import Path

import numpy as np
from sklearn.neural_network import MLPRegressor

FEATURES = ("zBm25", "zVector", "zF0", "rrf2", "topoBTidf", "litIdf", "offset3", "logLen")
SIGNALS = ("qNumTerms", "qGap20", "qHeadStd", "lexicalDenseAgreement", "offsetDisagreement")
FIXED = ("full", "anchor", "no3", "no4")


def load(path):
    rows = []
    seen = set()
    with path.open(encoding="utf8") as stream:
        for line in stream:
            rec = json.loads(line)
            study, names = rec["study"], rec["names"]
            key = rec["dataset"], study["questionId"]
            if key in seen:
                raise ValueError(f"duplicate capture {key}")
            seen.add(key)
            x = np.asarray(rec["rows"], dtype=float)
            if x.ndim != 2 or not np.isfinite(x).all() or len(x) == 0 or len(set(names)) != len(names):
                raise ValueError("bad matrix")
            if any(type(i) is not int or not 0 <= i < len(x) for ids in study["evidence"] for i in ids):
                raise ValueError("invalid evidence index")
            cols = dict(zip(names, x.T, strict=True))
            signals = [cols[k][0] for k in SIGNALS[:3]]
            signals += [np.mean(cols["zBm25"] * cols["zVector"]),
                        np.mean((cols["offset3"] - cols["offset4"]) ** 2)]
            scores = {name: cols[name] if name in cols else np.array(study[name]) for name in FIXED}
            rows.append(dict(dataset=key[0], evidence=study["evidence"], signals=signals,
                             x=np.column_stack([cols[k] for k in FEATURES]), y=cols["mlpResidual"],
                             scores=scores, calls=study["studyCalls"]))
    if len({q["dataset"] for q in rows}) < 2:
        raise ValueError("need multiple corpora")
    return rows


def compact(train):
    # Fit the bounded production residual, never the held-out labels.
    x = np.vstack([q["x"] for q in train])
    y = np.concatenate([q["y"] for q in train])
    mean, std = x.mean(0), np.maximum(x.std(0), 1e-8)
    z = np.clip((x - mean) / std, -4, 4)
    i, j = np.triu_indices(len(FEATURES))

    def ridge(a):
        design = np.column_stack((np.ones(len(a)), a))
        return np.linalg.solve(design.T @ design + .1 * np.eye(design.shape[1]), design.T @ y)

    linear = ridge(z)
    quad = ridge(np.column_stack((z, z[:, i] * z[:, j])))
    # A fixed training schedule avoids selecting epochs on the evaluation corpus.
    rng = np.random.default_rng(243)
    sample = rng.choice(len(y), min(40000, len(y)), replace=False)
    net = MLPRegressor(hidden_layer_sizes=(8,), activation="tanh", random_state=243,
                       batch_size=512, max_iter=60, tol=.0005, n_iter_no_change=4)
    net.fit(z[sample], y[sample])
    return dict(mean=mean.tolist(), std=std.tolist(), linear=linear.tolist(), quad=quad.tolist(),
                hidden=net.coefs_[0].T.tolist(), bias=net.intercepts_[0].tolist(),
                output=net.coefs_[1].ravel().tolist(), intercept=float(net.intercepts_[1][0]))


def predict(model, x):
    z = np.clip((x - model["mean"]) / model["std"], -4, 4)
    i, j = np.triu_indices(z.shape[1])
    base = np.column_stack((np.ones(len(z)), z))
    hidden = np.tanh(z @ np.asarray(model["hidden"]).T + model["bias"])
    return {"linear": base @ model["linear"],
            "quad": np.column_stack((base, z[:, i] * z[:, j])) @ model["quad"],
            "tiny": hidden @ model["output"] + model["intercept"]}


def measure(q, scores):
    if scores.shape != q["y"].shape or not np.isfinite(scores).all():
        raise ValueError("invalid scores")
    top = np.argsort(-scores, kind="stable")[:20]
    pos = np.full(len(scores), 21)
    pos[top] = np.arange(1, len(top)+1)
    ranks = np.array([min(pos[ids], default=21) for ids in q["evidence"]], dtype=int)
    hits = ranks <= 20
    ideal = np.sum(1 / np.log2(np.arange(min(20, len(ranks)))+2))
    return hits, (1 / ranks.min() if hits.any() else 0.), float(
        np.sum(1 / np.log2(ranks[hits]+1)) / ideal if ideal else 0.)


def fit_gate(train):
    # One split. Equal gain retains the simpler, unsplit readout.
    signals = np.array([q["signals"] for q in train])
    gains = np.array([[q["results"][k][0].sum() for k in FIXED] for q in train])
    total = gains.sum(0)
    best = dict(low=FIXED[total.argmax()], high=FIXED[total.argmax()], signal=0, threshold=0.)
    score = total.max()
    for col in range(signals.shape[1]):
        for cutoff in np.quantile(signals[:, col], [.25, .5, .75]):
            low = signals[:, col] <= cutoff
            if min(low.sum(), (~low).sum()) < 20:
                continue
            a, b = gains[low].sum(0), gains[~low].sum(0)
            if a.max() + b.max() > score:
                score = a.max() + b.max()
                best = dict(signal=col, threshold=float(cutoff), low=FIXED[a.argmax()], high=FIXED[b.argmax()])
    return best


def summary(rows):
    report = {}
    for key in rows[0]["results"]:
        metrics = [q["results"][key] for q in rows]
        hits = np.concatenate([m[0] for m in metrics])
        base = np.concatenate([q["results"]["full"][0] for q in rows])
        report[key] = dict(hits=int(hits.sum()), labels=len(hits), gained=int((hits & ~base).sum()),
                           lost=int((base & ~hits).sum()), mrr=float(np.mean([m[1] for m in metrics])),
                           ndcg=float(np.mean([m[2] for m in metrics])))
    return report


def study(rows):
    for q in rows:
        q["results"] = {k: measure(q, v) for k, v in q["scores"].items()}
    folds = {}
    for name in sorted({q["dataset"] for q in rows}):
        train = [q for q in rows if q["dataset"] != name]
        test = [q for q in rows if q["dataset"] == name]
        gate, model = fit_gate(train), compact(train)
        choices = Counter()
        for q in test:
            for key, pred in predict(model, q["x"]).items():
                q["results"][key] = measure(q, q["scores"]["anchor"] + np.clip(pred, -.85, .85))
            side = "low" if q["signals"][gate["signal"]] <= gate["threshold"] else "high"
            choices[gate[side]] += 1
            q["results"]["gate"] = q["results"][gate[side]]
        folds[name] = dict(gate=gate, model=model, choices=choices, metrics=summary(test))
    return dict(features=FEATURES, signals=SIGNALS, queries=len(rows), candidates=sum(len(q["x"]) for q in rows),
                calls=Counter(q["calls"] for q in rows), folds=folds, metrics=summary(rows))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bank", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    result = study(load(args.bank))
    args.out.write_text(json.dumps(result, indent=2, allow_nan=False), encoding="utf8")
    print(json.dumps(result["metrics"], indent=2))
