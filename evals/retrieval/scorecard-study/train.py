"""Compare frozen, global, and query-conditioned scorecard mixes out of fold."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

SEED = 4317
FOLDS = 5
PAIRS = 64
EPOCHS = 35
REPRESENTATIVE_CURVES = np.array([0, 7, 15, 24, 25])

def fold_assignment(rows):
    groups = defaultdict(list)
    for i, row in enumerate(rows):
        groups[(row["dataset"], row["userId"])].append(i)
    by_corpus = defaultdict(list)
    for group, indices in groups.items():
        by_corpus[group[0]].append((group, indices))
    fold_of = np.full(len(rows), -1)
    overall = np.zeros(FOLDS, dtype=int)
    for corpus, items in sorted(by_corpus.items()):
        dataset_count = np.zeros(FOLDS, dtype=int)
        for (unused, user), indices in sorted(
            items, key=lambda pair: (-len(pair[1]), sha256(pair[0][1].encode()).digest())
        ):
            f = min(range(FOLDS), key=lambda k: (dataset_count[k], overall[k], k))
            fold_of[indices] = f
            dataset_count[f] += len(indices)
            overall[f] += len(indices)
    assert np.all(fold_of >= 0) and np.all(overall > 0)
    assert all(len(set(fold_of[indices])) == 1 for indices in groups.values())
    return fold_of

def encode(row):
    a = np.asarray(row["features"], dtype=np.float64)
    x = np.r_[row["queryInfo"], np.log1p(len(a)), np.mean(a, axis=0), np.std(a, axis=0),
              np.quantile(a, .9, axis=0), np.max(a, axis=0), np.mean(np.abs(a) > 1e-10, axis=0)]
    assert np.all(np.isfinite(x))
    return x

def make_pairs(row, curves, rng):
    a = np.asarray(row["features"], dtype=np.float64)
    observed = np.array([bool(m) for m in row["matches"]])
    positives = np.flatnonzero(observed)
    negatives = np.flatnonzero(~observed)
    if not len(positives) or not len(negatives):
        return None
    hard = np.array([i for i in row["order"][:100] if not observed[i]], dtype=int)
    p = rng.choice(positives, size=PAIRS)
    n = np.r_[rng.choice(hard if len(hard) else negatives, size=PAIRS//2),
              rng.choice(negatives, size=PAIRS//2)]
    use_curves = curves[REPRESENTATIVE_CURVES]
    j = rng.integers(len(use_curves), size=PAIRS)
    scale = np.maximum(np.std(a @ use_curves.T, axis=0), 1e-6)
    return ((a[p] - a[n]) * use_curves[j] / scale[j, None]).astype(np.float32)

class Mix(nn.Module):
    def __init__(self, mode, inputs):
        super().__init__()
        self.mode = mode
        if mode == "global":
            self.constant = nn.Parameter(torch.zeros(4))
        else:
            self.net = nn.Sequential(nn.Linear(inputs, 12), nn.Tanh(), nn.Linear(12, 4))
            nn.init.zeros_(self.net[-1].weight)
            nn.init.zeros_(self.net[-1].bias)

    def forward(self, x):
        change = self.constant.expand(len(x), -1) if self.mode == "global" else self.net(x)
        return 1 + 0.75 * change.tanh()

def fit(mode, x_train, differences, weight, x_test, seed):
    torch.manual_seed(seed)
    model = Mix(mode, x_train.shape[1])
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.01, weight_decay=0.01)
    x, d, importance = [torch.tensor(a, dtype=torch.float32) for a in (x_train, differences, weight)]
    generator = torch.Generator().manual_seed(seed)
    for _ in range(EPOCHS):
        for idx in torch.randperm(len(x), generator=generator).split(256):
            mix = model(x[idx])
            score_delta = d[idx, :, 0] + torch.einsum("bpi,bi->bp", d[idx, :, 1:], mix)
            pair_loss = F.softplus(-score_delta).mean(dim=1)
            change_cost = 0.02 * (mix - 1).square().mean(dim=1)
            loss = ((pair_loss + change_cost) * importance[idx]).sum() / importance[idx].sum()
            optimizer.zero_grad()
            loss.backward()
            optimizer.step()
    with torch.no_grad():
        result = model(torch.tensor(x_test, dtype=torch.float32)).numpy().astype(np.float64)
    assert np.all(np.isfinite(result)) and np.all((result >= .25) & (result <= 1.75))
    return result

def rerank(features, curve, mix, window):
    a = np.asarray(features, dtype=np.float64).copy()
    a[:, 1:] *= mix
    candidates = len(a)
    used = np.zeros(candidates, dtype=bool)
    order = []

    def scores(weights):
        # Match the production left-to-right addition and candidate-index tie break.
        return a[:, 0] + weights[1]*a[:, 1] + weights[2]*a[:, 2] + weights[3]*a[:, 3] + weights[4]*a[:, 4]

    for w in curve[:min(25, candidates, window)]:
        score = scores(w)
        score[used] = -np.inf
        best = int(np.argmax(score))
        used[best] = True
        order.append(best)
    remaining = np.flatnonzero(~used)
    if len(order) < window:
        tail = scores(curve[-1])[remaining]
        chosen = remaining[np.argsort(-tail, kind="stable")[:window-len(order)]]
        used[chosen] = True
        order.extend(chosen.tolist())
    order.extend(np.flatnonzero(~used).tolist())
    assert len(order) == candidates and len(set(order)) == candidates
    return order

def gold_ranks(row, order):
    ranks = [None] * row["goldCount"]
    for i, candidate in enumerate(order, 1):
        for g in row["matches"][candidate]:
            if ranks[g] is None:
                ranks[g] = i
    return ranks

def run(capture, path, allow_sample, seed):
    assert capture["completedDatasets"] == 5
    rows = [
        {**row, "dataset": ds["dataset"]}
        for ds in capture["datasets"] for row in ds["rows"]
    ]
    if not allow_sample:
        assert len(rows) == 2639
    assert rows and len({(r["dataset"], r["id"]) for r in rows}) == len(rows)
    curves = np.asarray(rows[0]["curves"], dtype=np.float64)
    assert curves.shape == (26, 5)
    assert all(np.array_equal(row["curves"], curves) for row in rows)
    folds = fold_assignment(rows)
    x = np.stack([encode(row) for row in rows]).astype(np.float32)
    pairs = [make_pairs(row, curves, np.random.default_rng(seed+i)) for i, row in enumerate(rows)]
    eligible = np.array([pair is not None for pair in pairs])
    schemes = ("fixed", "learned-global", "learned-query")
    predicted = {mode: np.ones((len(rows), 4)) for mode in schemes}
    training = []
    for fold in range(FOLDS):
        train = np.flatnonzero((folds != fold) & eligible)
        test = np.flatnonzero(folds == fold)
        assert len(train) and len(test)
        standard_mean = x[train].mean(axis=0)
        standard_sd = np.maximum(x[train].std(axis=0), 1e-5)
        standardized = np.clip((x - standard_mean) / standard_sd, -6, 6)
        census = Counter(rows[i]["dataset"] for i in train)
        importance = np.array([1 / census[rows[i]["dataset"]] for i in train], dtype=np.float32)
        partition = {"fold": fold, "train": len(train), "test": len(test),
                     "testByDataset": dict(Counter(rows[i]["dataset"] for i in test))}
        training.append(partition)
        for name, mode in (("learned-global", "global"), ("learned-query", "query")):
            predicted[name][test] = fit(mode, standardized[train], np.stack([pairs[i] for i in train]),
                                        importance, standardized[test], seed + fold)
        print("Fold", fold, "train", len(train), "held out", len(test), flush=True)
    result_rows = []
    for i, row in enumerate(rows):
        ranked = {mode: rerank(row["features"], curves, predicted[mode][i], capture["window"]) for mode in schemes}
        assert ranked["fixed"] == row["order"], ("Production rank parity", row["dataset"], row["id"])
        labels = {mode: gold_ranks(row, order) for mode, order in ranked.items()}
        assert labels["fixed"] == row["scored"]["goldRanks"]
        assert len(set(sum(v is not None for v in labels[mode]) for mode in schemes)) == 1
        result_rows.append({
            "dataset": row["dataset"], "id": row["id"], "userId": row["userId"], "category": row["category"],
            "fold": int(folds[i]), "rankChanged": {mode: ranked[mode] != ranked["fixed"] for mode in schemes},
            "scores": labels, "mix": {mode: predicted[mode][i].tolist() for mode in schemes},
        })
    return {
        "capture": str(path), "revision": capture["revision"], "window": capture["window"],
        "measuredAt": datetime.now(timezone.utc).isoformat(), "featureNames": capture["featureNames"],
        "folds": training, "counts": {"questions": len(rows), "withTrainingPairs": int(eligible.sum())},
        "inputStats": "query length/type flags and frozen pool score statistics",
        "training": {"seed": seed, "epochs": EPOCHS, "pairsPerQuestion": PAIRS, "curveSlots": [1, 8, 16, 25, 60],
                     "loss": "pairwise logistic over entire candidate pool plus regularization around the fixed mix",
                     "hiddenSize": 12, "learnedScaleRange": [0.25, 1.75], "frozenCoefficient": "base"},
        "rows": result_rows
    }

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--allow-sample", action="store_true")
    parser.add_argument("--seed", type=int, default=SEED)
    args = parser.parse_args()
    torch.set_num_threads(4)
    capture = json.loads(args.capture.read_text(encoding="utf-8"))
    report = run(capture, args.capture.resolve(), args.allow_sample, args.seed)
    args.out.write_text(json.dumps(report, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
