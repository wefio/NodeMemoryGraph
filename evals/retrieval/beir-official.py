"""Score ordered BEIR heads with the local BEIR evaluator, retaining graded qrels."""
import argparse
import csv
import json
from pathlib import Path

from beir.retrieval.evaluation import EvaluateRetrieval


def evaluate(path: Path):
    data = json.loads(path.read_text(encoding="utf8"))
    for directory, queries in data["rankings"].items():
        golds = {}
        with (Path(directory) / "qrels/test.tsv").open(encoding="utf8") as handle:
            for q, doc, grade in list(csv.reader(handle, delimiter="\t"))[1:]:
                golds.setdefault(q, {})[doc] = int(grade)
        if not queries or set(golds) != set(queries):
            raise ValueError(f"Query mismatch in {directory}")
        scores = {}
        for j, name in enumerate(data["arms"]):
            # Synthetic decreasing scores preserve NMG's own tie order.
            run = {q: {d: float(20 - i) for i, d in enumerate(heads[j])}
                   for q, heads in queries.items()}
            if any(len(head) != 20 for head in run.values()):
                raise ValueError(f"Incomplete top 20 for {name}")
            ndcg, _, recall, _ = EvaluateRetrieval.evaluate(golds, run, [5, 10, 20])
            mrr = EvaluateRetrieval.evaluate_custom(golds, run, [20], "mrr")
            scores[name] = {**ndcg, **recall, **mrr}
        yield Path(directory).name, scores


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("runs", type=Path, nargs="+")
    args = parser.parse_args()
    reports = {}
    for source in args.runs:
        for dataset, scores in evaluate(source):
            results = reports.setdefault(dataset, {})
            for arm, metrics in scores.items():
                if arm in results and metrics != results[arm]:
                    raise ValueError(f"Conflicting runs for {dataset} {arm}")
                results[arm] = metrics
    if not reports:
        raise ValueError("Empty runs")
    print(json.dumps(reports, indent=2))
