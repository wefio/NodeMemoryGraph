"""Shared frozen loaders, evaluation metrics, and stratified sampling for PR #222."""
from __future__ import annotations

from collections import defaultdict
from itertools import groupby
import json
from pathlib import Path
import sys
from typing import Iterator

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
SCORECARD_DIR = STUDY_DIR.parent / "scorecard-study"
if str(SCORECARD_DIR) not in sys.path:
    sys.path.insert(0, str(SCORECARD_DIR))

from full_corpus import STATIC, catalogues, matched_rows, score_arrays
from qkv_factor_replay import character_selection
from qkv_kernels import OffsetMatch, kernel_bank, ring_bank
from qkv_replay import NEW, REBUILT, reconstruct
from scorecards import evidence_matrix
from tensor_operators import Content
from unified_tensor import NAMES, content_capture, response

EN_TRACE = Path(r"D:\Github\.benchmarks\results\nmg-full-corpus-20261206\full.jsonl")
EN_CONTENT = Path(r"D:\Github\.benchmarks\results\nmg-qkv-factorized-20261206\content.jsonl")
EN_FROZEN = Path(r"D:\Github\.benchmarks\results\nmg-learned-scorecards-20261204\capture.json")
EN_FOLDS = Path(r"D:\Github\.benchmarks\results\nmg-learned-scorecards-20261204\ranks.json")

ZH_TRACE = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\bench22_eval\bench22_full.jsonl"
)

KS = (5, 10, 20, 50, 100)
CHAR_BUDGETS = (4096, 16000)


def pad_curves_26(curves_raw: np.ndarray) -> np.ndarray:
    """Return exact 26-row curve matrix (slots 1..25 plus slot 60)."""
    if len(curves_raw) == 26:
        return np.ascontiguousarray(curves_raw, dtype=np.float64)
    return np.ascontiguousarray(np.vstack((curves_raw[:25], curves_raw[25:26])), dtype=np.float64)


def rank_descending(scores: np.ndarray, tie_order: np.ndarray | None = None) -> np.ndarray:
    """Sort candidates descending by score with deterministic tie breaking."""
    n_cand = len(scores)
    tie = np.arange(n_cand) if tie_order is None else np.asarray(tie_order, dtype=np.int64)
    return np.lexsort((tie, -np.asarray(scores, dtype=np.float64)))


def mean_pairwise_jaccard(binary_terms, selected: np.ndarray) -> float:
    """Compute mean pairwise Jaccard similarity across selected candidates."""
    if len(selected) < 2:
        return 0.0
    sub = binary_terms[selected]
    lengths = np.asarray(sub.sum(axis=1), dtype=np.float64).ravel()
    inter = (sub @ sub.T).toarray()
    m_len = len(selected)
    total = 0.0
    pairs = 0
    for i in range(m_len):
        for j in range(i + 1, m_len):
            denom = lengths[i] + lengths[j] - inter[i, j]
            if denom > 0:
                total += float(inter[i, j] / denom)
            pairs += 1
    return total / pairs if pairs else 0.0


def stage1_ceiling(gold: np.ndarray, order: np.ndarray, pool_limit: int = 100) -> dict[str, float]:
    """Compute full-corpus ceiling vs truncated stage-1 candidate-pool ceiling."""
    n_gold = gold.shape[1]
    pool = order[: min(pool_limit, len(order))]
    pool_cov = int(gold[pool].any(axis=0).sum()) if len(pool) else 0
    full_cov = int(gold.any(axis=0).sum())
    return {
        "goldCount": float(n_gold),
        "fullCeilingHits": float(full_cov),
        "fullCeilingAny": float(full_cov >= 1),
        "fullCeilingAll": float(full_cov == n_gold),
        "poolCeilingHits": float(pool_cov),
        "poolCeilingAny": float(pool_cov >= 1),
        "poolCeilingAll": float(pool_cov == n_gold),
    }


def evaluate_order(
    order: np.ndarray,
    gold: np.ndarray,
    sizes: np.ndarray,
    binary_terms=None,
) -> dict[str, float]:
    """Compute R@K, Any@K, All@K, character-budget recalls/completeness, and redundancy."""
    n_gold = gold.shape[1]
    out: dict[str, float] = {"goldCount": float(n_gold)}
    for k in KS:
        cov = int(gold[order[:k]].any(axis=0).sum())
        out[f"hits@{k}"] = float(cov)
        out[f"any@{k}"] = float(cov >= 1)
        out[f"all@{k}"] = float(cov == n_gold)
    for budget in CHAR_BUDGETS:
        chosen = character_selection(order, sizes, budget)
        cov = int(gold[chosen].any(axis=0).sum())
        out[f"charHits@{budget}"] = float(cov)
        out[f"charAny@{budget}"] = float(cov >= 1)
        out[f"charAll@{budget}"] = float(cov == n_gold)
        out[f"charCount@{budget}"] = float(len(chosen))
        out[f"charUsed@{budget}"] = float(sizes[chosen].sum())
        if binary_terms is not None and budget == 4096:
            out["redundancy@char4096"] = mean_pairwise_jaccard(binary_terms, chosen)
    if binary_terms is not None:
        out["redundancy@20"] = mean_pairwise_jaccard(binary_terms, order[:20])
    return out


class MetricAccumulator:
    """Aggregate per-query metrics into macro-corpus and micro summaries."""

    def __init__(self) -> None:
        self.by_corpus: dict[str, list[dict[str, float]]] = defaultdict(list)

    def add(self, corpus: str, rec: dict[str, float]) -> None:
        self.by_corpus[corpus].append(rec)

    def summarize(self) -> dict:
        per_corpus = {}
        all_recs = []
        for corpus, recs in sorted(self.by_corpus.items()):
            all_recs.extend(recs)
            per_corpus[corpus] = _reduce_group(recs)
        micro = _reduce_group(all_recs)
        macro = {}
        for key in per_corpus[next(iter(per_corpus))]:
            if key in ("queries", "goldTurns"):
                continue
            macro[key] = float(np.mean([vals[key] for vals in per_corpus.values()]))
        return {
            "queries": len(all_recs),
            "goldTurns": int(sum(r["goldCount"] for r in all_recs)),
            "macro": macro,
            "micro": micro,
            "perCorpus": per_corpus,
        }


def _reduce_group(recs: list[dict[str, float]]) -> dict[str, float]:
    total_gold = max(1.0, sum(r["goldCount"] for r in recs))
    n_q = len(recs)
    res: dict[str, float] = {"queries": n_q, "goldTurns": int(total_gold)}
    for k in KS:
        res[f"R@{k}"] = float(sum(r[f"hits@{k}"] for r in recs) / total_gold)
        res[f"Any@{k}"] = float(sum(r[f"any@{k}"] for r in recs) / n_q)
        res[f"All@{k}"] = float(sum(r[f"all@{k}"] for r in recs) / n_q)
    for budget in CHAR_BUDGETS:
        res[f"char{budget}"] = float(sum(r[f"charHits@{budget}"] for r in recs) / total_gold)
        res[f"Any@char{budget}"] = float(sum(r[f"charAny@{budget}"] for r in recs) / n_q)
        res[f"All@char{budget}"] = float(sum(r[f"charAll@{budget}"] for r in recs) / n_q)
        res[f"meanCount@char{budget}"] = float(np.mean([r[f"charCount@{budget}"] for r in recs]))
        res[f"meanUsed@char{budget}"] = float(np.mean([r[f"charUsed@{budget}"] for r in recs]))
    if "redundancy@20" in recs[0]:
        res["redundancy@20"] = float(np.mean([r["redundancy@20"] for r in recs]))
        res["redundancy@char4096"] = float(np.mean([r["redundancy@char4096"] for r in recs]))
    if "ms" in recs[0]:
        ms = np.asarray([r["ms"] for r in recs], dtype=np.float64)
        res["msP50"] = float(np.percentile(ms, 50))
        res["msP95"] = float(np.percentile(ms, 95))
    return res


def iter_english_stores(
    trace_path: Path = EN_TRACE,
    frozen_path: Path = EN_FROZEN,
    content_path: Path = EN_CONTENT,
    include_qkv: bool = True,
    sample_ids: set[tuple[str, str, str]] | None = None,
) -> Iterator[dict]:
    """Stream all 151 English stores and 2,639 matched queries with aligned arrays."""
    cats = catalogues(trace_path)
    stores = content_capture(content_path)
    trace = matched_rows(trace_path, frozen_path)
    rebuilt_pos = [i if i < STATIC else i - 2 for i in map(NAMES.index, REBUILT)]
    for (corpus, user_id), group in groupby(trace, key=lambda item: (item[0], item[1]["userId"])):
        if sample_ids is not None:
            group = [item for item in group if (corpus, user_id, item[1]["id"]) in sample_ids]
            if not group:
                continue
        snapshot = stores[(corpus, user_id)]
        content = Content(snapshot)
        match = OffsetMatch(content.relations["turn"], snapshot["ordinal"]) if include_qkv else None
        bank = kernel_bank(match.offsets) if match is not None else None
        ring = ring_bank(match.offsets) if match is not None else None
        compiled = match.compile(bank, [True] * len(bank)) if match is not None else None
        items = []
        for _, row, prev in group:
            ids = np.asarray(row["idOrder"], dtype=np.int64)
            inv = np.argsort(ids)
            matrix, coarse, link, overlap = score_arrays(row, cats[corpus])
            extras, _, _ = response(content, row, verify=False)
            static58 = np.column_stack((matrix, coarse, extras))
            if include_qkv:
                actual, new9, _ = reconstruct(content, match, bank, ring, compiled, row)
                assert float(np.max(np.abs(static58[:, rebuilt_pos] - actual))) <= 1e-11
                values67 = np.column_stack((static58, new9))
            else:
                values67 = static58
            items.append(
                {
                    "row": row,
                    "prev": prev,
                    "ids": ids,
                    "inv": inv,
                    "sizes_row": np.asarray(snapshot["statementCharacters"], dtype=np.int64)[inv],
                    "gold": evidence_matrix(row),
                    "values": values67,
                    "curves": pad_curves_26(np.asarray(row["curves"], dtype=np.float64)),
                    "link": link,
                    "overlap": overlap,
                }
            )
        yield {
            "corpus": corpus,
            "userId": user_id,
            "snapshot": snapshot,
            "content": content,
            "match": match,
            "items": items,
        }


def iter_zh_stores(
    trace_path: Path = ZH_TRACE,
    include_qkv: bool = True,
) -> Iterator[dict]:
    """Stream Chinese hold-out stores (628 queries) strictly for final frozen checks."""
    cats = catalogues(trace_path)
    persona = None
    grouped: dict[tuple[str, str], list[dict]] = defaultdict(list)
    with trace_path.open(encoding="utf-8") as stream:
        for line in stream:
            rec = json.loads(line)
            if "dataset" in rec:
                persona = rec["dataset"]
            elif "row" in rec:
                assert persona is not None
                grouped[(persona, rec["row"]["userId"])].append(rec["row"])
    for (corpus, user_id), rows in grouped.items():
        items = []
        for row in rows:
            snap = row["tensorContent"]
            content = Content(snap)
            match = OffsetMatch(content.relations["turn"], snap["ordinal"]) if include_qkv else None
            bank = kernel_bank(match.offsets) if match is not None else None
            ring = ring_bank(match.offsets) if match is not None else None
            compiled = match.compile(bank, [True] * len(bank)) if match is not None else None
            ids = np.asarray(row["idOrder"], dtype=np.int64)
            inv = np.argsort(ids)
            matrix, coarse, link, overlap = score_arrays(row, cats[corpus])
            extras, _, _ = response(content, row, verify=False)
            static58 = np.column_stack((matrix, coarse, extras))
            if include_qkv:
                actual, new9, _ = reconstruct(content, match, bank, ring, compiled, row)
                values67 = np.column_stack((static58, new9))
            else:
                values67 = static58
            items.append(
                {
                    "row": row,
                    "prev": None,
                    "ids": ids,
                    "inv": inv,
                    "sizes_row": np.asarray(snap["statementCharacters"], dtype=np.int64)[inv],
                    "gold": evidence_matrix(row),
                    "values": values67,
                    "curves": pad_curves_26(np.asarray(row["curves"], dtype=np.float64)),
                    "link": link,
                    "overlap": overlap,
                    "snapshot": snap,
                    "content": content,
                    "match": match,
                }
            )
        yield {
            "corpus": corpus,
            "userId": user_id,
            "snapshot": rows[0]["tensorContent"],
            "content": None,
            "match": None,
            "items": items,
        }


def stratified_sample_ids(trace_path: Path = EN_TRACE, frozen_path: Path = EN_FROZEN, per_corpus: int = 30) -> set[tuple[str, str, str]]:
    """Deterministic evenly-spaced stratified sample across all 5 English corpora."""
    by_corpus: dict[str, list[tuple[str, str, str]]] = defaultdict(list)
    for corpus, row, _ in matched_rows(trace_path, frozen_path):
        by_corpus[corpus].append((corpus, row["userId"], row["id"]))
    selected: set[tuple[str, str, str]] = set()
    for rows in by_corpus.values():
        count = min(per_corpus, len(rows))
        idxs = ((np.arange(count) + 0.5) * len(rows) / count).astype(int)
        for idx in idxs:
            selected.add(rows[int(idx)])
    return selected
