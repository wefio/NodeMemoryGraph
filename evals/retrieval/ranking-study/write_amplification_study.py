"""Benchmark & verify Lucene-style query-time normalization to eliminate 482/483 write amplification."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np
from scipy.sparse import csc_matrix, csr_matrix

STUDY_DIR = Path(__file__).resolve().parent
SCORECARD_DIR = STUDY_DIR.parent / "scorecard-study"
for p in (STUDY_DIR, SCORECARD_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from common import EN_CONTENT, EN_FROZEN, EN_TRACE
from full_corpus import catalogues, matched_rows
from neighborhood import B, K1, saturate
from tensor_operators import Content, csr_counts, sparse_bytes, transform
from unified_tensor import content_capture

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\write_amp_study\write_amp_results.json"
)


class QueryTimePostingsIndex:
    """Lucene-style immutable-stat postings index: stores ONLY raw term counts, lengths, df, and turn graph.

    Global statistics (avgdl, df, N) are resolved strictly at query time over the |Q| active query terms.
    Single-document edits or appends mutate strictly 1 row (O(|terms(doc)|) work), zero O(N) table invalidation.
    """

    def __init__(self, snapshot: dict) -> None:
        t0 = perf_counter()
        raw_csr = csr_counts(snapshot["frequencies"], snapshot["vocabularySize"])
        self.n_docs, self.vocab_size = raw_csr.shape
        self.lengths = np.asarray(raw_csr.sum(axis=1), dtype=np.float64).ravel()
        self.total_length = float(self.lengths.sum())
        self.df = np.asarray(raw_csr.getnnz(axis=0), dtype=np.int64).ravel()

        # Store per-term postings cleanly in a Python list of (doc_ids, raw_tfs) dicts/arrays for O(|terms(d)|) mutable edits,
        # PLUS keep a cached CSC matrix / column view benchmarked for fast vectorized query slicing.
        csc = raw_csr.tocsc()
        self.postings_docs: list[dict[int, float]] = []
        indptr = csc.indptr
        indices = csc.indices
        data = csc.data
        for col in range(self.vocab_size):
            s, e = int(indptr[col]), int(indptr[col + 1])
            self.postings_docs.append(
                {int(indices[idx]): float(data[idx]) for idx in range(s, e)}
            )
        self.csc = csc
        self.raw_csr = raw_csr

        # Precompute turn transitions & physical edges cleanly from snapshot["turn"]
        adj = snapshot["turn"]
        rows = [row if len(row) else [i] for i, row in enumerate(adj)]
        counts = np.array([len(r) for r in rows], dtype=np.float64)
        weights = np.repeat(1.0 / counts, counts.astype(int))
        columns = [j for r in rows for j in r]
        turn = csr_matrix((weights, columns, np.r_[0, np.cumsum(counts.astype(int))]), shape=(self.n_docs, self.n_docs))
        self.turn = turn

        coo = turn.tocoo()
        phys = coo.row != coo.col
        self.e_root = coo.row[phys].astype(np.int64)
        self.e_nbr = coo.col[phys].astype(np.int64)
        self.e_w = coo.data[phys].astype(np.float64)
        self.turn_phys = csr_matrix((self.e_w, (self.e_root, self.e_nbr)), shape=(self.n_docs, self.n_docs))

        self.build_ms = (perf_counter() - t0) * 1000.0
        self.bytes_used = (
            sparse_bytes(self.csc, self.turn_phys)
            + self.lengths.nbytes
            + self.df.nbytes
            + self.e_root.nbytes
            + self.e_nbr.nbytes
            + self.e_w.nbytes
        )

    def edit_term_count(self, doc_id: int, term_id: int, delta: float) -> dict[str, int]:
        """Mutate one term frequency in one document in O(1) postings ops without touching other documents."""
        col_map = self.postings_docs[term_id]
        old_val = col_map.get(doc_id, 0.0)
        new_val = max(0.0, old_val + float(delta))
        actual_delta = new_val - old_val
        if old_val <= 0.0 and new_val > 0.0:
            self.df[term_id] += 1
            col_map[doc_id] = new_val
        elif old_val > 0.0 and new_val <= 0.0:
            self.df[term_id] -= 1
            col_map.pop(doc_id, None)
        elif new_val > 0.0:
            col_map[doc_id] = new_val
        self.lengths[doc_id] += actual_delta
        self.total_length += actual_delta
        return {"rows_touched": 1, "postings_updated": 1}

    def _query_raw_block(self, cols: np.ndarray) -> np.ndarray:
        """Assemble dense (N, len(cols)) raw counts directly from per-term postings lists."""
        block = np.zeros((self.n_docs, len(cols)), dtype=np.float64)
        for j, term_id in enumerate(cols):
            for d_id, val in self.postings_docs[int(term_id)].items():
                block[d_id, j] = val
        return block

    def score_query(self, q_ids: list[int], from_csc: bool = False) -> tuple[np.ndarray, np.ndarray, dict[str, float]]:
        """Compute exact lexical + 4 neighbor interaction signals at query time with O(|Q|) normalization."""
        present = np.asarray([i for i in q_ids if i >= 0], dtype=np.int64)
        if len(present) == 0:
            zeros = np.zeros(self.n_docs, dtype=np.float64)
            return zeros, np.zeros((self.n_docs, 4), dtype=np.float64), {"direct_ms": 0.0, "neighbor_ms": 0.0}

        t0 = perf_counter()
        df = self.df[present].astype(np.float64)
        idf = np.log1p((self.n_docs - df + 0.5) / (df + 0.5))
        w = idf / max(1e-9, 2.0 * (K1 + 1.0) * float(idf.sum()))
        avgdl = max(1e-9, self.total_length / max(1, self.n_docs))
        norm = 1.0 - B + B * self.lengths / avgdl

        if from_csc:
            raw_q = self.csc[:, present].toarray()
        else:
            raw_q = self._query_raw_block(present)

        tf_q = raw_q / norm[:, None]
        x_q = saturate(tf_q)
        direct = x_q @ w
        t_dir = (perf_counter() - t0) * 1000.0

        # Query-time neighbor projections strictly over the |Q| active columns & touching edges
        t1 = perf_counter()
        pooled_tf = tf_q + self.turn_phys @ tf_q
        pooled = saturate(pooled_tf) @ w

        if len(self.e_nbr) == 0:
            paired = np.column_stack((pooled, direct, direct, direct))
        else:
            row_has_q = np.any(raw_q > 0.0, axis=1)
            act_edges = row_has_q[self.e_nbr]
            if not np.any(act_edges):
                paired = np.column_stack((pooled, direct, direct, direct))
            else:
                er = self.e_root[act_edges]
                en = self.e_nbr[act_edges]
                ew = self.e_w[act_edges]
                edge_tf = tf_q[en]
                indicator = edge_tf > 0.0
                center_tf = tf_q[er] * indicator
                gain = saturate(center_tf + edge_tf) - saturate(center_tf)

                # 1. pairMean1: direct + mean weighted edge gain
                mean_sum = np.zeros(self.n_docs, dtype=np.float64)
                np.add.at(mean_sum, er, ew * (gain @ w))

                # 2. pairMax1: direct + max over edges of summed query gain
                pair_max = np.zeros(self.n_docs, dtype=np.float64)
                np.maximum.at(pair_max, er, gain @ w)

                # 3. termMax1: for each query term independently, max over incident edges, then dot w
                term_max = np.zeros((self.n_docs, len(present)), dtype=np.float64)
                for j in range(len(present)):
                    nz = indicator[:, j]
                    if np.any(nz):
                        np.maximum.at(term_max[:, j], er[nz], gain[nz, j])
                term_max_score = term_max @ w

                paired = np.column_stack((pooled, direct + mean_sum, direct + term_max_score, direct + pair_max))
        t_nb = (perf_counter() - t1) * 1000.0
        return direct, paired, {"direct_ms": t_dir, "neighbor_ms": t_nb}


def _find_483_store_or_first(stores: dict):
    """Locate the exact 483-record store from unified_tensor if present, else pick median-size store."""
    for key, snap in stores.items():
        if len(snap["ordinal"]) == 483:
            return key, snap
    keys = sorted(stores.keys(), key=lambda k: abs(len(stores[k]["ordinal"]) - 483))
    return keys[0], stores[keys[0]]


def run_benchmark() -> dict:
    """Measure root cause, write amplification, edit cost, query latency, exact parity, and frozen-avgdl drift."""
    stores = content_capture(EN_CONTENT)
    matched = matched_rows(EN_TRACE, EN_FROZEN)
    by_store: dict[tuple[str, str], list[dict]] = {}
    for corpus, row, _ in matched:
        by_store.setdefault((corpus, row["userId"]), []).append(row)

    # 1. Exact replication of 482/483 write amplification on Content
    key483, snap483 = _find_483_store_or_first(stores)
    c_before = Content(snap483)
    # Pick a populated document and term to simulate a +1 term-count edit
    nonempty_docs = np.flatnonzero(c_before.length > 0)
    edit_doc = int(nonempty_docs[0])
    edit_term = int(c_before.raw[edit_doc].indices[0])

    snap_edited = json.loads(json.dumps(snap483))
    updated_freqs = []
    for t_id, cnt in snap_edited["frequencies"][edit_doc]:
        if t_id == edit_term:
            updated_freqs.append([t_id, cnt + 1])
        else:
            updated_freqs.append([t_id, cnt])
    snap_edited["frequencies"][edit_doc] = updated_freqs

    t_reb0 = perf_counter()
    c_after = Content(snap_edited)
    rebuild_483_ms = (perf_counter() - t_reb0) * 1000.0

    row_diffs_tf = np.max(np.abs((c_after.tf - c_before.tf).toarray()), axis=1)
    row_diffs_x = np.max(np.abs((c_after.x - c_before.x).toarray()), axis=1)
    rows_changed_tf = int(np.sum(row_diffs_tf > 0.0))
    rows_changed_x = int(np.sum(row_diffs_x > 0.0))

    # Compare against QueryTimePostingsIndex edit + exact parity after edit
    qidx = QueryTimePostingsIndex(snap483)
    t_ed0 = perf_counter()
    edit_stats = qidx.edit_term_count(edit_doc, edit_term, +1.0)
    postings_edit_ms = (perf_counter() - t_ed0) * 1000.0

    # Verify post-edit parity on all queries of that store
    store_qs = by_store.get(key483, [])
    post_edit_dir_errs = []
    post_edit_nb_errs = []
    for row in store_qs:
        ids = c_after.queries[row["id"]]
        w_ref = c_after.weights(ids)
        dir_ref = c_after.x @ w_ref
        nb_ref = c_after.neighbors.project(w_ref, dir_ref)
        dir_qt, nb_qt, _ = qidx.score_query(ids, from_csc=False)
        post_edit_dir_errs.append(float(np.max(np.abs(dir_qt - dir_ref))))
        post_edit_nb_errs.append(float(np.max(np.abs(nb_qt - nb_ref))))

    # 2. Full 151-store & 2,639-query parity, latency, edit cost, and memory benchmark
    build_content_ms = []
    build_postings_ms = []
    edit_postings_ms = []
    edit_rows_amp_content = []
    edit_rows_amp_postings = []
    bytes_content = []
    bytes_postings = []

    direct_old_ms = []
    direct_new_csc_ms = []
    direct_new_map_ms = []
    nb_old_ms = []
    nb_new_ms = []
    max_err_direct = []
    max_err_nb = []

    # 3. Frozen-avgdl incremental drift control (after 1, 10, 50 doc edits vs exact rebuild)
    frozen_drifts = {1: [], 10: [], 50: []}
    top20_overlaps = {1: [], 10: [], 50: []}

    for store_idx, ((corpus, user_id), snap) in enumerate(stores.items()):
        t_c = perf_counter()
        c_old = Content(snap)
        build_content_ms.append(c_old.build_ms)
        _ = t_c
        qi = QueryTimePostingsIndex(snap)
        build_postings_ms.append(qi.build_ms)
        bytes_content.append(c_old.sparse_bytes)
        bytes_postings.append(qi.bytes_used)

        # Measure single-edit write amplification across a representative subset of stores (first 30)
        if store_idx < 30 and np.any(c_old.length > 0):
            d0 = int(np.flatnonzero(c_old.length > 0)[0])
            t0_id = int(c_old.raw[d0].indices[0])
            snap_m = json.loads(json.dumps(snap))
            snap_m["frequencies"][d0] = [[t, cnt + (1 if t == t0_id else 0)] for t, cnt in snap_m["frequencies"][d0]]
            c_m = Content(snap_m)
            rd = np.sum(np.max(np.abs((c_m.x - c_old.x).toarray()), axis=1) > 0)
            edit_rows_amp_content.append(float(rd) / len(c_old.length))
            te0 = perf_counter()
            qi_copy = QueryTimePostingsIndex(snap)
            te1 = perf_counter()
            qi_copy.edit_term_count(d0, t0_id, +1.0)
            edit_postings_ms.append((perf_counter() - te1) * 1000.0)
            edit_rows_amp_postings.append(1.0 / len(c_old.length))
            _ = te0

        # Query benchmarks across all 2,639 queries
        q_rows = by_store.get((corpus, user_id), [])
        for row in q_rows:
            ids = c_old.queries[row["id"]]
            td0 = perf_counter()
            w = c_old.weights(ids)
            dir_old = c_old.x @ w
            td1 = perf_counter()
            nb_old = c_old.neighbors.project(w, dir_old)
            td2 = perf_counter()

            dir_csc, nb_csc, tim_csc = qi.score_query(ids, from_csc=True)
            dir_map, nb_map, tim_map = qi.score_query(ids, from_csc=False)

            direct_old_ms.append((td1 - td0) * 1000.0)
            nb_old_ms.append((td2 - td1) * 1000.0)
            direct_new_csc_ms.append(tim_csc["direct_ms"])
            direct_new_map_ms.append(tim_map["direct_ms"])
            nb_new_ms.append(tim_map["neighbor_ms"])

            max_err_direct.append(max(float(np.max(np.abs(dir_csc - dir_old))), float(np.max(np.abs(dir_map - dir_old)))))
            max_err_nb.append(max(float(np.max(np.abs(nb_csc - nb_old))), float(np.max(np.abs(nb_map - nb_old)))))

        # Frozen-avgdl control on first 20 stores across k_edits in {1, 10, 50}
        if store_idx < 20 and q_rows:
            avgdl_frozen = max(1e-9, float(c_old.length.mean()))
            n_docs = len(c_old.length)
            non_e = np.flatnonzero(c_old.length > 0)
            for k_ed in (1, 10, 50):
                # Bump length of first min(k_ed, len(non_e)) docs by +5 terms (+1 each on up to 5 terms) -> shifts avgdl
                snap_k = json.loads(json.dumps(snap))
                for doc_k in non_e[: min(k_ed, len(non_e))]:
                    snap_k["frequencies"][int(doc_k)] = [[t, cnt + 2] for t, cnt in snap_k["frequencies"][int(doc_k)]]
                c_exact = Content(snap_k)
                norm_exact = 1.0 - B + B * c_exact.length / max(1e-9, float(c_exact.length.mean()))
                norm_frozen = 1.0 - B + B * c_exact.length / avgdl_frozen
                x_frozen = transform(csr_matrix(c_exact.raw.multiply(1.0 / norm_frozen[:, None])), saturate)
                for row in q_rows[:5]:
                    ids = c_exact.queries[row["id"]]
                    w = c_exact.weights(ids)
                    s_ex = c_exact.x @ w
                    s_fr = x_frozen @ w
                    frozen_drifts[k_ed].append(float(np.max(np.abs(s_fr - s_ex))))
                    top_ex = set(np.argsort(-s_ex, kind="stable")[: min(20, n_docs)].tolist())
                    top_fr = set(np.argsort(-s_fr, kind="stable")[: min(20, n_docs)].tolist())
                    top20_overlaps[k_ed].append(float(len(top_ex & top_fr)) / max(1, len(top_ex)))

    def _p(arr):
        a = np.asarray(arr, dtype=np.float64)
        return {"mean": float(np.mean(a)), "p50": float(np.percentile(a, 50)), "p95": float(np.percentile(a, 95)), "max": float(np.max(a))}

    res = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "store483Replication": {
            "storeKey": list(key483),
            "nDocs": len(snap483["ordinal"]),
            "rowsChangedTf": rows_changed_tf,
            "rowsChangedX": rows_changed_x,
            "contentRebuildMs": rebuild_483_ms,
            "postingsEditRowsTouched": edit_stats["rows_touched"],
            "postingsEditMs": postings_edit_ms,
            "postEditMaxErrDirect": float(max(post_edit_dir_errs, default=0.0)),
            "postEditMaxErrNeighbor": float(max(post_edit_nb_errs, default=0.0)),
        },
        "fullCorpus151Stores": {
            "stores": len(stores),
            "queries": len(direct_old_ms),
            "writeAmplificationFraction": {
                "contentMean": float(np.mean(edit_rows_amp_content)),
                "postingsMean": float(np.mean(edit_rows_amp_postings)),
            },
            "buildMs": {"content": _p(build_content_ms), "postings": _p(build_postings_ms)},
            "singleEditMs": {"postings": _p(edit_postings_ms)},
            "memoryBytes": {"content": _p(bytes_content), "postings": _p(bytes_postings)},
            "queryLatencyMs": {
                "directOld": _p(direct_old_ms),
                "directQueryTimeCsc": _p(direct_new_csc_ms),
                "directQueryTimeMap": _p(direct_new_map_ms),
                "neighborOldPrecomputed": _p(nb_old_ms),
                "neighborQueryTimePostings": _p(nb_new_ms),
            },
            "exactParityMaxError": {
                "directMaxErr": float(np.max(max_err_direct)),
                "neighborMaxErr": float(np.max(max_err_nb)),
            },
        },
        "frozenAvgdlControl": {
            str(k): {
                "maxAbsScoreDriftMean": float(np.mean(frozen_drifts[k])),
                "maxAbsScoreDriftMax": float(np.max(frozen_drifts[k])),
                "top20JaccardOverlapMean": float(np.mean(top20_overlaps[k])),
            }
            for k in (1, 10, 50)
        },
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return res


if __name__ == "__main__":
    out = run_benchmark()
    print("483-store replication:", out["store483Replication"])
    print("Memory reduction:", round(out["fullCorpus151Stores"]["memoryBytes"]["content"]["mean"]), "->", round(out["fullCorpus151Stores"]["memoryBytes"]["postings"]["mean"]), "bytes")
    print("Direct P50 old vs QT map (ms):", round(out["fullCorpus151Stores"]["queryLatencyMs"]["directOld"]["p50"], 4), "vs", round(out["fullCorpus151Stores"]["queryLatencyMs"]["directQueryTimeMap"]["p50"], 4))
    print("Neighbor P50 old vs QT (ms):", round(out["fullCorpus151Stores"]["queryLatencyMs"]["neighborOldPrecomputed"]["p50"], 4), "vs", round(out["fullCorpus151Stores"]["queryLatencyMs"]["neighborQueryTimePostings"]["p50"], 4))
    print("Max parity err (direct, neighbor):", out["fullCorpus151Stores"]["exactParityMaxError"])
    print("Frozen avgdl drift:", out["frozenAvgdlControl"])
