"""Convert BRIGHT short documents to the BEIR fixture format, without reasoning traces."""

import argparse
import json
from pathlib import Path
import pyarrow.parquet as pq


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("documents", type=Path)
    parser.add_argument("examples", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    docs = pq.read_table(args.documents, columns=["id", "content"]).to_pylist()
    examples = pq.read_table(
        args.examples, columns=["query", "id", "gold_ids", "excluded_ids"]
    ).to_pylist()
    ids = {row["id"] for row in docs}
    assert len(ids) == len(docs)
    (args.out / "qrels").mkdir(parents=True, exist_ok=True)
    with (args.out / "corpus.jsonl").open("w", encoding="utf8") as out:
        for row in docs:
            print(json.dumps({"_id": row["id"], "text": row["content"]}), file=out)
    with (args.out / "queries.jsonl").open("w", encoding="utf8") as out, (
        args.out / "qrels/test.tsv"
    ).open("w", encoding="utf8") as qrels:
        print("query-id\tcorpus-id\tscore", file=qrels)
        for row in examples:
            excluded = row["excluded_ids"] or []
            golds = set(row["gold_ids"]) - set(excluded)
            assert golds and golds <= ids
            print(
                json.dumps(
                    {"_id": str(row["id"]), "text": row["query"], "excluded": excluded}
                ),
                file=out,
            )
            for gold in sorted(golds):
                print(row["id"], gold, 1, sep="\t", file=qrels)


if __name__ == "__main__":
    main()
