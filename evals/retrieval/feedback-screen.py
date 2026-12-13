"""English-only screening. Track the original first witness of each gold before rendering."""

import argparse, collections, hashlib, json, os, re, sqlite3, time
from pathlib import Path

os.environ["OPENBLAS_NUM_THREADS"] = "1"
import numpy as np
import torch
from sentence_transformers import SentenceTransformer

PREFIXES = {
    "bge": "Represent this sentence for searching relevant passages: ",
    "direct": "Retrieve the direct answer to this question: ",
    "indirect": "Find indirectly related events and causes: ",
    "function": "Retrieve things serving the same purpose or function: ",
    "evidence": "Find supporting evidence for answering this question: ",
    "plain": "",
}


def encode(rows):
    model = SentenceTransformer("BAAI/bge-small-en-v1.5")
    model.encode(["warmup"])
    times = {}
    vectors = []
    for name, prefix in PREFIXES.items():
        start = time.perf_counter()
        vectors.append(
            model.encode(
                [prefix + a["query"] for a in rows],
                batch_size=64,
                normalize_embeddings=True,
                show_progress_bar=False,
            )
        )
        times[name] = round((time.perf_counter() - start) * 1000, 2)
    return np.stack(vectors), times


def load_vectors(root, key):
    dataset, user = key
    path = (
        root
        / "retrieval-stores"
        / dataset
        / (hashlib.sha256(user.encode()).hexdigest()[:24] + ".sqlite")
    )
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        return {
            id: np.frombuffer(b, "f") if b else np.array(json.loads(s), dtype="f")
            for id, b, s in db.execute(
                "select memory_id,vector_blob,vector_json from memory_embeddings where model like 'bge-small%'"
            )
        }
    finally:
        db.close()


def tokens(text):
    return collections.Counter(re.findall(r"[a-z0-9]+", text.lower()))


def rm3(query, docs, base):
    # Posterior over feedback records, truncated relevance model, then query interpolation.
    rows = [tokens(r[6]) for r in docs]
    posterior = np.exp(base[:8] - base.max())
    model = collections.Counter()
    for row, p in zip(rows, posterior / posterior.sum()):
        size = max(row.total(), 1)
        for t, count in row.items():
            model[t] += p * count / size
    expansion = collections.Counter(dict(model.most_common(16)))
    terms = collections.Counter()
    for dist, w in [(tokens(query), 0.7), (expansion, 0.3)]:
        for t, count in dist.items():
            terms[t] += w * count / dist.total()
    # Dirichlet-smoothed query likelihood, omitting document-independent constants.
    background = collections.Counter()
    for row in rows:
        background.update(row)
    mass = background.total()
    prior = {t: 500 * background[t] / mass for t in terms if background[t]}
    return np.array(
        [
            sum(
                terms[t] * np.log((row[t] + p) / (row.total() + 500))
                for t, p in prior.items()
            )
            for row in rows
        ]
    )


def z(x):
    return np.clip((x - x.mean()) / max(x.std(), 1e-6), -3, 3)


def responses(a, M, Q):
    docs = a["d"]
    base = np.array([r[1] for r in docs])
    yield "baseline", base
    yield "dense", np.array([r[3] for r in docs])
    sim = M @ Q.T
    for name, col in zip(PREFIXES, sim.T):
        yield name, col
        yield name + "+base", base + 0.5 * z(col)
    yield "intent-mean", sim.mean(1)
    yield "intent-mean+base", base + 0.5 * z(sim.mean(1))
    raw = M @ M[:3].mean(0)
    centered = raw - M @ M.mean(0)
    lexical = rm3(a["query"], docs, base)
    yield "rocchio", sim[:, 0] + 0.5 * raw
    for name, x in [
        ("raw", raw),
        ("centered", centered),
        ("rm3", lexical),
        ("combined", z(lexical) + z(centered)),
    ]:
        yield name, x
        for w in [0.25, 0.5, 1]:
            yield f"{name}+base@{w}", base + w * z(x)


def main():
    parser = argparse.ArgumentParser()
    for name in ["root", "bank", "out"]:
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    with args.bank.open(encoding="utf8") as stream:
        rows = [json.loads(line) for line in stream]
    if not rows or any(
        a["dataset"] not in ("locomo", "longmemeval", "beam", "personamem", "halumem")
        for a in rows
    ):
        raise ValueError("English bank required")
    Q, times = encode(rows)
    totals = collections.defaultdict(collections.Counter)
    last = None
    used = 0
    for i, a in enumerate(rows):
        docs = a["d"]
        gold = np.array([g - 1 for g in a["g"] if g], int)
        if not gold.size:
            continue
        key = a["dataset"], a["user"]
        if last != key:
            vectors = load_vectors(args.root, key)
            last = key
        M = np.stack([vectors[d[0]] for d in docs])
        M /= np.maximum(np.linalg.norm(M, axis=1, keepdims=True), 1e-8)
        used += 1
        for name, v in responses(a, M, Q[:, i, :]):
            positions = np.empty(len(v), int)
            positions[np.argsort(-v, kind="stable")] = np.arange(len(v))
            current = positions[gold]
            totals[name].update(
                hits5=int(sum(current < 5)),
                hits20=int(sum(current < 20)),
                gained=int(sum((current < 20) & (gold >= 20))),
                lost=int(sum((current >= 20) & (gold < 20))),
            )
    args.out.write_text(
        json.dumps(
            dict(
                rows=len(rows),
                used=used,
                encodingMs=times,
                peakCUDA=(
                    torch.cuda.max_memory_allocated()
                    if torch.cuda.is_available()
                    else None
                ),
                results=totals,
            ),
            indent=2,
        ),
        encoding="utf8",
    )


if __name__ == "__main__":
    main()
