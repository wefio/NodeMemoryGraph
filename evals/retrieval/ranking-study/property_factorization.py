"""Experiment 1: Algebraic factorization into Q, M, Relation, Address, and Reduction."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from time import perf_counter

import numpy as np

STUDY_DIR = Path(__file__).resolve().parent
if str(STUDY_DIR) not in sys.path:
    sys.path.insert(0, str(STUDY_DIR))

from common import iter_english_stores
from qkv_catalog import CONTRACT
from qkv_factor import generate
from qkv_replay import NEW
from unified_tensor import NAMES

SCRATCH_OUT = Path(
    r"C:\Users\LEGION\.gemini\antigravity\brain\46567c3b-bb58-4002-9f27-aaf8cae8b375"
    r"\scratch\ranking_study\exp1_factorization.json"
)

QUERY_FEATURE_NAMES = (
    "q_logCharLen",
    "q_logWordLen",
    "q_hasDigit",
    "q_hasWhen",
    "q_hasHowMany",
    "q_hasWho",
    "q_hasWhere",
    "q_hasTempInterval",
    "q_tempIsBounded",
    "q_tempIsOpenBefore",
    "q_tempIsOpenAfter",
    "q_tempLogSpan",
    "q_matchedTermLogCount",
    "q_oovTermLogCount",
    "q_meanIdf",
    "q_maxIdf",
    "q_rareTermFraction",
)

MEMORY_FEATURE_NAMES = (
    "m_logCharLen",
    "m_logTermCount",
    "m_logDistinctTerms",
    "m_tfNormL2",
    "m_meanIdf",
    "m_maxIdf",
    "m_rareTermShare",
    "m_hasEventDay",
    "m_mentionCountLog",
    "m_turnDegree",
    "m_logSessionSize",
    "m_logNodeSize",
    "m_hasTimeNeighbor",
    "m_relOrdinal",
)


def classify_69_directions() -> dict:
    """Factorize all 60 legacy/unified directions and 9 QKV directions into 5 operator roles."""
    roles: dict[str, dict[str, bool]] = {}
    counts = {k: 0 for k in ("query_only", "memory_only", "relation_match", "address_only", "reduce_eval")}
    for name in (*NAMES, *NEW):
        source = "qkv_new" if name in NEW else CONTRACT[name][0]
        q_only = source in ("attributes", "fields", "positions", "anchors", "intervals", "fts", "chunks") or name == "componentVector"
        m_only = source in ("attributes", "fields", "positions", "anchors", "intervals", "neighbors", "fts", "chunks", "offsets") or name == "componentVector"
        rel_match = source in ("fields", "positions", "intervals", "neighbors", "fts", "chunks", "response", "offsets", "qkv_new")
        addr_only = (
            source in ("anchors", "neighbors", "response", "offsets", "selected", "qkv_new")
            or name in ("recencyIntercept", "recencyAmplitude")
        )
        red_eval = True
        row = {
            "query_only": bool(q_only),
            "memory_only": bool(m_only),
            "relation_match": bool(rel_match),
            "address_only": bool(addr_only),
            "reduce_eval": bool(red_eval),
            "sourceFamily": source,
        }
        roles[name] = row
        for k in counts:
            counts[k] += int(row[k])

    gen_graphs = tuple(dict.fromkeys(generate()))
    gen_counts = {
        "total": len(gen_graphs),
        "address_only_or_relation": sum(1 for g in gen_graphs if g.op in ("offset", "relation")),
        "nonlinear_reduce": sum(1 for g in gen_graphs if g.op in ("saturate", "multiply", "max")),
        "linear_contrast": sum(1 for g in gen_graphs if g.op == "subtract"),
    }
    return {
        "directions69RoleCounts": counts,
        "generated216RoleCounts": gen_counts,
        "sampleFactorizations": {k: roles[k] for k in ("bm25f", "recencyIntercept", "event.endpoints", "neighbor.hop1", "past8", "relationCross")},
    }


def extract_query_vector(row: dict, content, term_idf: np.ndarray, rare_thresh: float) -> np.ndarray:
    """Extract independent query-side vector Q_q without leaking candidate scores or gold labels."""
    qinfo = np.asarray(row["queryInfo"], dtype=np.float64)
    tq = row["temporal"]["query"]
    has_temp = 1.0 if tq is not None else 0.0
    kind = tq.get("kind", "") if tq is not None else ""
    bounded = 1.0 if kind == "bounded" else 0.0
    open_before = 1.0 if kind in ("before", "until") else 0.0
    open_after = 1.0 if kind in ("after", "since") else 0.0
    span_log = 0.0
    if tq is not None and "interval" in tq and len(tq["interval"]) == 2:
        a, b = tq["interval"]
        if a is not None and b is not None:
            span_log = float(np.log1p(max(0, b - a)))

    raw_ids = np.asarray(content.queries[row["id"]], dtype=np.int64)
    present = raw_ids[raw_ids >= 0]
    oov = int(np.sum(raw_ids < 0))
    if len(present) > 0:
        q_idfs = term_idf[present]
        mean_idf = float(q_idfs.mean())
        max_idf = float(q_idfs.max())
        rare_frac = float(np.mean(q_idfs >= rare_thresh))
    else:
        mean_idf = 0.0
        max_idf = 0.0
        rare_frac = 0.0

    return np.array(
        [
            qinfo[0],
            qinfo[1],
            qinfo[2],
            qinfo[3],
            qinfo[4],
            qinfo[5],
            qinfo[6],
            has_temp,
            bounded,
            open_before,
            open_after,
            span_log,
            np.log1p(len(present)),
            np.log1p(oov),
            mean_idf,
            max_idf,
            rare_frac,
        ],
        dtype=np.float64,
    )


def _group_sizes(labels: np.ndarray) -> np.ndarray:
    valid = labels[labels >= 0]
    if len(valid) == 0:
        return np.ones(len(labels), dtype=np.float64)
    _, inv, counts = np.unique(valid, return_inverse=True, return_counts=True)
    out = np.ones(len(labels), dtype=np.float64)
    out[labels >= 0] = counts[inv]
    return out


def extract_store_memory_matrix(snapshot: dict, content, term_idf: np.ndarray, rare_thresh: float, row_sample: dict) -> np.ndarray:
    """Extract query-independent memory property matrix M (in store row order, shape N x 14)."""
    n_mem = len(snapshot["ordinal"])
    char_lens = np.log1p(np.asarray(snapshot["statementCharacters"], dtype=np.float64))
    term_counts = np.log1p(content.length)
    distinct_terms = np.log1p(np.diff(content.raw.indptr))

    bin_mat = content.raw.copy()
    bin_mat.data = np.ones_like(bin_mat.data)
    tf_norm = np.sqrt(np.asarray(content.tf.multiply(content.tf).sum(axis=1)).ravel())
    idf_sum = np.asarray(bin_mat @ term_idf).ravel()
    nnz_safe = np.maximum(1, np.diff(bin_mat.indptr))
    mean_idf = np.where(np.diff(bin_mat.indptr) > 0, idf_sum / nnz_safe, 0.0)

    rare_vec = (term_idf >= rare_thresh).astype(np.float64)
    rare_cnt = np.asarray(bin_mat @ rare_vec).ravel()
    rare_share = np.where(np.diff(bin_mat.indptr) > 0, rare_cnt / nnz_safe, 0.0)

    # Max IDF per candidate row
    coo = bin_mat.tocoo()
    max_idf = np.zeros(n_mem, dtype=np.float64)
    if coo.nnz > 0:
        np.maximum.at(max_idf, coo.row, term_idf[coo.col])

    # Temporal metadata aligned from row_sample via idOrder
    order = np.asarray(row_sample["idOrder"], dtype=np.int64)
    cands_t = row_sample["temporal"]["candidates"]
    has_event = np.zeros(n_mem, dtype=np.float64)
    mention_cnt = np.zeros(n_mem, dtype=np.float64)
    for row_idx, store_idx in enumerate(order):
        tc = cands_t[row_idx]
        if tc.get("event") is not None:
            has_event[store_idx] = 1.0
        mention_cnt[store_idx] = np.log1p(len(tc.get("mentions") or ()))

    turn = content.relations["turn"]
    turn_deg = (np.diff(turn.indptr) - (turn.diagonal() != 0)).astype(np.float64)
    sess_size = np.log1p(_group_sizes(np.asarray(snapshot["session"], dtype=np.int64)))
    node_size = np.log1p(_group_sizes(np.asarray(snapshot["node"], dtype=np.int64)))
    time_rel = content.relations["time"]
    has_time_nb = ((np.diff(time_rel.indptr) - (time_rel.diagonal() != 0)) > 0).astype(np.float64)
    ordinals = np.asarray(snapshot["ordinal"], dtype=np.float64)
    rel_ord = ordinals / max(1.0, float(ordinals.max()))

    return np.column_stack(
        (
            char_lens,
            term_counts,
            distinct_terms,
            tf_norm,
            mean_idf,
            max_idf,
            rare_share,
            has_event,
            mention_cnt,
            turn_deg,
            sess_size,
            node_size,
            has_time_nb,
            rel_ord,
        )
    )


def svd_summary(mat: np.ndarray, names: tuple[str, ...]) -> dict:
    """Centered & standardized SVD spectrum, effective rank, and condition statistics."""
    centered = mat - mat.mean(axis=0, keepdims=True)
    std = centered.std(axis=0)
    active = std > 1e-12
    normed = centered[:, active] / std[active]
    _, s_raw, _ = np.linalg.svd(centered[:, active], full_matrices=False)
    _, s_std, vt_std = np.linalg.svd(normed, full_matrices=False)
    energy = (s_std ** 2) / max(1e-15, float(np.sum(s_std ** 2)))
    cum = np.cumsum(energy)
    rank_90 = int(np.searchsorted(cum, 0.90) + 1)
    rank_95 = int(np.searchsorted(cum, 0.95) + 1)
    rank_99 = int(np.searchsorted(cum, 0.99) + 1)
    rank_1e10 = int(np.sum(s_std > s_std[0] * 1e-10))
    rank_raw = int(np.sum(s_raw > s_raw[0] * 1e-10))
    part_ratio = float((np.sum(s_std ** 2) ** 2) / max(1e-15, float(np.sum(s_std ** 4))))
    top_loadings = []
    act_names = [n for n, flag in zip(names, active) if flag]
    for comp in range(min(3, len(vt_std))):
        idx = np.argsort(-np.abs(vt_std[comp]))[:4]
        top_loadings.append(
            {
                "pc": comp + 1,
                "varShare": float(energy[comp]),
                "topVars": [{"name": act_names[i], "loading": float(vt_std[comp, i])} for i in idx],
            }
        )
    return {
        "rows": int(mat.shape[0]),
        "cols": int(mat.shape[1]),
        "activeCols": int(active.sum()),
        "rank1e10Raw": rank_raw,
        "rank1e10Std": rank_1e10,
        "rank90Var": rank_90,
        "rank95Var": rank_95,
        "rank99Var": rank_99,
        "participationRatio": part_ratio,
        "conditionNumberStd": float(s_std[0] / max(1e-15, s_std[-1])),
        "singularValuesStd": [float(x) for x in s_std],
        "topPCs": top_loadings,
    }


def run_experiment() -> dict:
    """Run full Experiment 1 across all 2,639 English queries and 151 stores."""
    started = perf_counter()
    q_rows = []
    q_corpora = []
    m_rows = []
    m_corpora = []
    directional_corrs = []

    for store in iter_english_stores(include_qkv=False):
        corpus = store["corpus"]
        snap = store["snapshot"]
        content = store["content"]
        n_mem = len(snap["ordinal"])
        term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
        rare_thresh = float(np.median(term_idf[content.df > 0])) if np.any(content.df > 0) else 0.0

        m_mat = extract_store_memory_matrix(snap, content, term_idf, rare_thresh, store["items"][0]["row"])
        m_rows.append(m_mat)
        m_corpora.extend([corpus] * len(m_mat))

        # Store-level means of M used to test directional coupling with Q properties via gold labels only as offline diagnostic
        for item in store["items"]:
            q_vec = extract_query_vector(item["row"], content, term_idf, rare_thresh)
            q_rows.append(q_vec)
            q_corpora.append(corpus)

            # Check whether query demands align with gold vs non-gold independent M properties
            gold_any = item["gold"].any(axis=1)
            if not np.any(gold_any) or np.all(gold_any):
                continue
            m_in_row = m_mat[item["inv"]]
            gold_m = m_in_row[gold_any].mean(axis=0)
            other_m = m_in_row[~gold_any].mean(axis=0)
            directional_corrs.append((q_vec, gold_m - other_m))

    q_all = np.vstack(q_rows)
    m_all = np.vstack(m_rows)

    # Between-corpus variance share of Q
    q_centered = q_all - q_all.mean(axis=0, keepdims=True)
    tot_ss = float(np.sum(q_centered ** 2))
    between_ss = 0.0
    for c in sorted(set(q_corpora)):
        mask = np.asarray([x == c for x in q_corpora])
        diff_mean = q_all[mask].mean(axis=0) - q_all.mean(axis=0)
        between_ss += float(mask.sum()) * float(np.sum(diff_mean ** 2))

    # Offline diagnostic: correlation between query properties Q and (gold_M - nongold_M) shifts
    deltas = np.vstack([d for _, d in directional_corrs])
    q_valid = np.vstack([q for q, _ in directional_corrs])
    q_to_m_pairs = (
        ("q_hasWhen", "m_hasEventDay"),
        ("q_hasWhen", "m_mentionCountLog"),
        ("q_hasWhen", "m_relOrdinal"),
        ("q_hasTempInterval", "m_hasEventDay"),
        ("q_rareTermFraction", "m_rareTermShare"),
        ("q_meanIdf", "m_maxIdf"),
        ("q_hasWho", "m_logNodeSize"),
        ("q_logWordLen", "m_logCharLen"),
    )
    coupling_stats = []
    for qn, mn in q_to_m_pairs:
        qi = QUERY_FEATURE_NAMES.index(qn)
        mi = MEMORY_FEATURE_NAMES.index(mn)
        qv = q_valid[:, qi]
        mv = deltas[:, mi]
        corr = float(np.corrcoef(qv, mv)[0, 1]) if qv.std() > 1e-12 and mv.std() > 1e-12 else 0.0
        coupling_stats.append(
            {
                "queryProp": qn,
                "memoryDeltaProp": mn,
                "corrWithGoldMinusNonGoldDelta": corr,
                "meanDeltaWhenQPositive": float(mv[qv > 0].mean()) if np.any(qv > 0) else 0.0,
                "meanDeltaAll": float(mv.mean()),
            }
        )

    out = {
        "runAt": datetime.now(timezone.utc).isoformat(),
        "elapsedSeconds": perf_counter() - started,
        "operatorFactorization": classify_69_directions(),
        "querySpaceQ": svd_summary(q_all, QUERY_FEATURE_NAMES),
        "queryBetweenCorpusVarShare": between_ss / max(1e-15, tot_ss),
        "memorySpaceM": svd_summary(m_all, MEMORY_FEATURE_NAMES),
        "meanIndependentMemoryPropertyDeltaGoldMinusNonGold": {
            n: float(deltas[:, i].mean()) for i, n in enumerate(MEMORY_FEATURE_NAMES)
        },
        "directionalCouplingDiagnostic": coupling_stats,
    }
    SCRATCH_OUT.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_OUT.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return out


if __name__ == "__main__":
    res = run_experiment()
    print(f"Exp1 done in {res['elapsedSeconds']:.1f}s")
    print("Q SVD:", {k: res["querySpaceQ"][k] for k in ("rows", "cols", "rank90Var", "rank95Var", "rank99Var", "participationRatio", "conditionNumberStd")})
    print("Q between-corpus var share:", round(res["queryBetweenCorpusVarShare"], 4))
    print("M SVD:", {k: res["memorySpaceM"][k] for k in ("rows", "cols", "rank90Var", "rank95Var", "rank99Var", "participationRatio", "conditionNumberStd")})
    print("Gold-NonGold M delta:", {k: round(v, 4) for k, v in res["meanIndependentMemoryPropertyDeltaGoldMinusNonGold"].items()})
    for c in res["directionalCouplingDiagnostic"]:
        print("  coupling:", c)
