"""Study LightGBM ranking on the frozen Converged export, with store-level holdout."""

import argparse
import base64
import json
from collections import defaultdict
from pathlib import Path

import lightgbm as lgb
import numpy as np
from sklearn.model_selection import GroupKFold


def load(path):
    """The live export stores one candidate matrix and evidence bitmask per query."""
    with path.open(encoding="utf-8") as source:
        for line in source:
            row = json.loads(line)
            size = row["nCand"]
            if not size:
                continue
            values = np.frombuffer(base64.b64decode(row["featuresB64"]), dtype="<f4")
            yield (
                (row["corpus"], row["userId"]),
                values.reshape(size, -1),
                np.asarray(row["goldMasks"], dtype=np.uint32),
                np.asarray(row["f0"]),
                row["nGold"],
            )


def fit(rows, objective):
    features = np.concatenate([row[1] for row in rows])
    labels = np.concatenate([row[2] != 0 for row in rows]).astype(np.int8)
    model = lgb.LGBMRanker(
        objective=objective,
        n_estimators=40,
        num_leaves=15,
        learning_rate=0.08,
        n_jobs=2,
        random_state=37,
        verbosity=-1,
        deterministic=True,
        force_col_wise=True,
    )
    return model.fit(features, labels, group=[len(row[1]) for row in rows])


def evaluate(rows, scores, totals):
    for row, values in zip(rows, scores, strict=True):
        group, _, masks, _, gold = row
        order = np.argsort(-values, kind="stable")
        for key in (group[0], "micro"):
            counts = totals[key]
            counts[0] += gold
            counts[1] += 1
            for j, k in enumerate((5, 10, 20), start=2):
                covered = np.bitwise_or.reduce(masks[order[:k]], initial=0)
                counts[j] += int(covered).bit_count()


def result(totals):
    return {
        name: {
            "golds": gold,
            "questions": count,
            "recallAt": {k: hits / gold if gold else None for k, hits in zip((5, 10, 20), recalls)},
        }
        for name, (gold, count, *recalls) in totals.items()
    }


def predict(model, rows):
    features = np.concatenate([row[1] for row in rows])
    ends = np.cumsum([len(row[1]) for row in rows])
    return np.split(model.predict(features), ends[:-1])


def out_of_fold(rows, objective):
    stores = ["\0".join(row[0]) for row in rows]
    totals = defaultdict(lambda: [0] * 5)
    for train, heldout in GroupKFold(n_splits=5).split(stores, groups=stores):
        model = fit([rows[i] for i in train], objective)
        test = [rows[i] for i in heldout]
        evaluate(test, predict(model, test), totals)
    return result(totals)


def baseline(rows):
    totals = defaultdict(lambda: [0] * 5)
    evaluate(rows, [row[3] for row in rows], totals)
    return result(totals)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--english", type=Path, required=True)
    parser.add_argument("--chinese", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    english = list(load(args.english))
    results = {"lightgbm": lgb.__version__, "english_oof": {"f0": baseline(english)}}
    objectives = ("lambdarank", "rank_xendcg")
    for objective in objectives:
        results["english_oof"][objective] = out_of_fold(english, objective)
    if args.chinese:
        chinese = list(load(args.chinese))
        results["chinese_english_fit"] = {"f0": baseline(chinese)}
        for objective in objectives:
            model = fit(english, objective)
            totals = defaultdict(lambda: [0] * 5)
            evaluate(chinese, predict(model, chinese), totals)
            results["chinese_english_fit"][objective] = result(totals)
    args.out.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
