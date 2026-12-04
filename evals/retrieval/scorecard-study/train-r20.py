"""Train weight-profile selection on exact top-20 evidence hits with grouped cross-validation."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
from itertools import product
import json
from pathlib import Path
import sys

import numpy as np
import torch
from torch import nn

CUTOFF = 20
SCALES = (0.5, 1.0, 1.5)
PROFILES = np.array(sorted(product(SCALES, repeat=4),
                           key=lambda xs: (sum((x - 1)**2 for x in xs), xs)))
assert np.all(PROFILES[0] == 1)
EPOCHS = 35

def profile_hits(row, curves):
    """Evaluate all profiles using the same greedy choices as production."""
    a = np.asarray(row["features"], dtype=np.float64)
    relevant = np.zeros((len(a), row["goldCount"]), dtype=bool)
    for i, labels in enumerate(row["matches"]):
        relevant[i, labels] = True
    scaled = [PROFILES[:, j, None] * a[None, :, j+1] for j in range(4)]
    selected = np.zeros((len(PROFILES), min(CUTOFF, len(a))), dtype=np.int32)
    used = np.zeros((len(PROFILES), len(a)), dtype=bool)
    all_profiles = np.arange(len(PROFILES))
    for k, w in enumerate(curves[:selected.shape[1]]):
        score = a[None, :, 0] + w[1]*scaled[0] + w[2]*scaled[1] + w[3]*scaled[2] + w[4]*scaled[3]
        score[used] = -np.inf
        winner = np.argmax(score, axis=1)
        used[all_profiles, winner] = True
        selected[:, k] = winner
    assert selected[0].tolist() == row["order"][:CUTOFF], ("Fixed score parity", row["dataset"], row["id"])
    per_profile = relevant[selected].any(axis=1).sum(axis=1)
    assert per_profile[0] == sum(rank is not None and rank <= CUTOFF for rank in row["scored"]["goldRanks"])
    return per_profile.astype(np.int16)

def fit_chooser(x_train, gains, importance, x_test, mean_gain, seed):
    """Predict each profile's incremental number of covered gold records."""
    torch.manual_seed(seed)
    model = nn.Sequential(nn.Linear(x_train.shape[1], 12), nn.Tanh(), nn.Linear(12, len(PROFILES)))
    nn.init.zeros_(model[-1].weight)
    nn.init.zeros_(model[-1].bias)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.008, weight_decay=0.02)
    data, y, w, prior = [torch.tensor(a, dtype=torch.float32) for a in (x_train, gains, importance, mean_gain)]
    generator = torch.Generator().manual_seed(seed)
    for _ in range(EPOCHS):
        for idx in torch.randperm(len(data), generator=generator).split(256):
            residual = model(data[idx])
            residual = residual - residual[:, :1]
            error = (prior + residual - y[idx]).square().mean(dim=1)
            penalty = 0.05 * residual.square().mean(dim=1)
            loss = ((error + penalty) * w[idx]).sum() / w[idx].sum()
            optimizer.zero_grad()
            loss.backward()
            optimizer.step()
    with torch.no_grad():
        residual = model(torch.tensor(x_test, dtype=torch.float32))
        scores = (prior + residual - residual[:, :1]).numpy()
    assert np.all(np.isfinite(scores))
    return np.argmax(scores, axis=1)

def choose_out_of_fold(rows, features, rewards, folds, seed):
    global_choice = np.full(len(rows), -1, dtype=int)
    query_choice = np.full(len(rows), -1, dtype=int)
    gains = (rewards - rewards[:, :1]).astype(np.float32)
    for fold in sorted(set(folds)):
        train = np.flatnonzero(folds != fold)
        test = np.flatnonzero(folds == fold)
        assert len(train) and len(test)
        mean = features[train].mean(axis=0)
        sd = np.maximum(features[train].std(axis=0), 1e-5)
        x = np.clip((features - mean) / sd, -6, 6)
        golds = Counter()
        for i in train:
            golds[rows[i]["dataset"]] += rows[i]["goldCount"]
        importance = np.array([1/golds[rows[i]["dataset"]] for i in train], dtype=np.float32)
        mean_gain = np.average(gains[train], axis=0, weights=importance)
        global_choice[test] = np.argmax(mean_gain)
        query_choice[test] = fit_chooser(x[train], gains[train], importance, x[test], mean_gain, seed + int(fold))
    assert np.all(global_choice >= 0) and np.all(query_choice >= 0)
    return global_choice, query_choice

def main(args, shared):
    capture = json.loads(args.capture.read_text(encoding="utf-8"))
    assert capture["completedDatasets"] == 5
    assert capture["window"] == 100
    rows = [{**row, "dataset": dataset["dataset"]} for dataset in capture["datasets"] for row in dataset["rows"]]
    assert rows and (args.smoke or len(rows) == 2639)
    features = np.stack([shared.encode(row) for row in rows]).astype(np.float32)
    folds = shared.fold_assignment(rows)
    curves = np.asarray(rows[0]["curves"], dtype=np.float64)
    assert curves.shape == (26, 5) and all(np.array_equal(row["curves"], curves) for row in rows)
    rewards = []
    for i, row in enumerate(rows, 1):
        rewards.append(profile_hits(row, curves))
        if i % 400 == 0:
            print(f"Exact R@20 rewards {i}/{len(rows)}", flush=True)
    rewards = np.stack(rewards)
    oracle = {}
    for dataset in capture["datasets"]:
        indices = [i for i, row in enumerate(rows) if row["dataset"] == dataset["dataset"]]
        selected = rewards[indices]
        golds = sum(rows[i]["goldCount"] for i in indices)
        maxima = selected.max(axis=1)
        oracle[dataset["dataset"]] = {
            "fixed": int(selected[:, 0].sum()) / golds,
            "oracle": int(maxima.sum()) / golds,
            "improvableQuestions": int(np.count_nonzero(maxima > selected[:, 0])),
            "changeableQuestions": int(np.count_nonzero(np.ptp(selected, axis=1))),
        }
    labels = ["fixed", "whole-global", "whole-query", "r20-global", "r20-query"]
    results = []
    for seed in args.seeds:
        refname = "smoke-ranks.json" if args.smoke else ("ranks.json" if seed == 4317 else f"ranks-{seed}.json")
        reference = json.loads((args.prior / refname).read_text(encoding="utf-8"))
        assert reference["revision"] == capture["revision"] and reference["training"]["seed"] == seed
        refs = {(row["dataset"], row["id"]): row for row in reference["rows"]}
        assert len(refs) == len(rows)
        globals_, queries = choose_out_of_fold(rows, features, rewards, folds, seed)
        output = []
        for i, row in enumerate(rows):
            ref = refs[(row["dataset"], row["id"])]
            assert ref["fold"] == folds[i] and ref["userId"] == row["userId"]
            assert ref["scores"]["fixed"] == row["scored"]["goldRanks"]
            scores = dict(zip(labels[:3], [ref["scores"][k] for k in ["fixed", "learned-global", "learned-query"]]))
            selected_profiles = {"r20-global": int(globals_[i]), "r20-query": int(queries[i])}
            covered = {}
            for arm, profile in selected_profiles.items():
                order = shared.rerank(row["features"], curves, PROFILES[profile], capture["window"])
                scores[arm] = shared.gold_ranks(row, order)
                covered[arm] = sum(rank is not None and rank <= CUTOFF for rank in scores[arm])
                assert covered[arm] == rewards[i, profile]
                assert sum(rank is not None for rank in scores[arm]) == sum(rank is not None for rank in scores["fixed"])
            output.append({k: row[k] for k in ("dataset", "id", "userId", "category", "goldCount")}
                          | {"fold": int(folds[i]), "profiles": selected_profiles, "scores": scores})
        results.append({"seed": seed, "rows": output})
        print(f"Seed {seed} complete. Query policy selected {len(set(queries))} profiles.", flush=True)
    artifact = {
        "measuredAt": datetime.now(timezone.utc).isoformat(), "revision": capture["revision"], "cutoff": CUTOFF,
        "window": capture["window"], "capture": str(args.capture.resolve()), "questions": len(rows),
        "profileScales": SCALES, "profiles": PROFILES.tolist(), "arms": labels,
        "features": capture["featureNames"], "epochs": EPOCHS, "hiddenSize": 12,
        "cutoffCouldChangeQuestions": int(np.count_nonzero(np.ptp(rewards, axis=1))),
        "executableScore": "fixed production score curves and full greedy selection with four group multipliers",
        "trainingSignal": "exact change in the number of unique labelled gold items in the first twenty places",
        "oracle": oracle,
        "results": results,
    }
    args.out.write_text(json.dumps(artifact, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prior", type=Path, required=True)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--seeds", type=int, nargs="+", default=[4317, 4318, 4319])
    parser.add_argument("--smoke", action="store_true")
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    import train as shared
    torch.set_num_threads(4)
    main(args, shared)
