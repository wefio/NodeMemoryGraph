"""Cache the existing Qwen3 benchmark queries for a timed production frontier."""

import argparse
import json
from pathlib import Path

MODEL = "Qwen/Qwen3-Embedding-0.6B"
QUERY_PREFIX = (
    "Instruct: Given a memory recall query, retrieve relevant personal history passages that answer it"
    "\nQuery:"
)


def read_jsonl(path):
    with path.open(encoding="utf-8") as source:
        return [json.loads(line) for line in source if line.strip()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()

    import torch
    from transformers import AutoModel, AutoTokenizer

    keys = read_jsonl(args.release / "review-only/answer-key.jsonl")
    labeled = {key["id"] for key in keys if key.get("evidence_turns")}
    exams = [
        exam for exam in read_jsonl(args.release / "exam-inputs.jsonl") if exam["id"] in labeled
    ]
    tokenizer = AutoTokenizer.from_pretrained(MODEL, padding_side="left", local_files_only=True)
    model = AutoModel.from_pretrained(MODEL, dtype=torch.float16, local_files_only=True).cuda().eval()
    vectors = {}
    with torch.inference_mode():
        for start in range(0, len(exams), 32):
            batch = exams[start : start + 32]
            features = tokenizer(
                [QUERY_PREFIX + exam["question"] for exam in batch],
                padding=True, truncation=True, max_length=8192, return_tensors="pt",
            ).to("cuda")
            pooled = model(**features).last_hidden_state[:, -1].float()
            embeddings = torch.nn.functional.normalize(pooled).cpu().tolist()
            vectors.update(zip((exam["id"] for exam in batch), embeddings, strict=True))
    args.out.write_text(json.dumps(vectors), encoding="utf-8")


if __name__ == "__main__":
    main()
