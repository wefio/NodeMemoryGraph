"""Shared query-memory property space Q/M, directional relations R, cross interactions, and pooling."""
from __future__ import annotations

from dataclasses import dataclass
from time import perf_counter

import numpy as np

from algebraic_basis import STATIC_CURVE_GROUP
from pooling_and_tidf import active_unit_columns, cov_dedup_weights, pool_statistics

SHARED_SHAPE = (4, 4)

BLOCK_NAMES = (
    "scale_density",
    "info_spectrum",
    "sparsity_conc",
    "temporal_geom",
)

COORD_NAMES = (
    "log_char_len",
    "log_distinct_terms",
    "log_term_mass",
    "info_density_per_char",
    "idf_mean",
    "idf_max",
    "idf_std",
    "idf_mass_log",
    "rare_term_share",
    "tf_concentration",
    "top_idf_ratio",
    "log_idf_l2",
    "temp_center_norm",
    "temp_log_span",
    "temp_is_bounded",
    "temp_mention_log_count",
)

R_LEX_NAMES = (
    "lex_dot_sat",
    "lex_dot_tf",
    "lex_dot_idf2",
    "lex_cosine",
    "lex_cov_q2m",
    "lex_prec_m2q",
    "lex_asym_diff",
    "lex_wjaccard",
    "lex_rare_anchor",
)

R_TEMP_NAMES = (
    "temp_signed_diff",
    "temp_neg_abs_dist",
    "temp_log_prox",
    "temp_inside",
    "temp_before_gap",
    "temp_after_gap",
)

R_MAT_NAMES = (
    "mat_cos_b0",
    "mat_cos_b1",
    "mat_cos_b2",
    "mat_cos_b3",
    "mat_dot_total",
    "mat_neg_l2",
    "mat_signed_density_diff",
    "mat_signed_idf_diff",
)

R_CROSS_NAMES = (
    *[f"col_bilin_c{i}_c{j}" for i in range(4) for j in range(4) if i != j],
    *[f"blk_bilin_b{i}_b{j}" for i in range(4) for j in range(4) if i != j],
    "cross_lex_cov_x_temp_in",
    "cross_lex_rare_x_temp_prox",
    "cross_lex_cov_x_midf_z",
)

ADDR_POOL_NAMES = (
    "addr_turn_lex_dot",
    "addr_turn_lex_cov",
    "addr_sess_lex_dot",
    "addr_sess_lex_cov",
    "addr_node_lex_dot",
    "addr_time_lex_dot",
    "addr_time_temp_in",
    "addr_turn_temp_in",
    "addr_local_contrast_tidf",
    "addr_joint_cov_idf_surprisal",
)


@dataclass
class StoreSharedProperties:
    """Query-independent shared memory tensor M (N x 4 x 4), mask, and store-only norms."""

    m_4x4: np.ndarray
    m_mask: np.ndarray
    m_std_4x4: np.ndarray
    m_mu16: np.ndarray
    m_sd16: np.ndarray
    term_idf: np.ndarray
    rare_thresh: float
    m_idf_mass: np.ndarray
    m_idf_l2: np.ndarray
    m_events: list[tuple[float, float] | None]
    m_mentions: list[list[tuple[float, float]]]
    t_min: float
    t_span: float
    m_pool_stats: dict[str, np.ndarray]
    extract_ms: float
    bytes_used: int


def build_shared_4x4_from_primitives(
    char_len: np.ndarray,
    has_char_len: np.ndarray,
    distinct_terms: np.ndarray,
    term_mass: np.ndarray,
    l2_tf: np.ndarray,
    idf_mean: np.ndarray,
    idf_max: np.ndarray,
    idf_std: np.ndarray,
    idf_mass: np.ndarray,
    idf_l2: np.ndarray,
    rare_share: np.ndarray,
    has_terms: np.ndarray,
    temp_center: np.ndarray,
    temp_span_days: np.ndarray,
    temp_is_bounded: np.ndarray,
    mention_count: np.ndarray,
    has_temp: np.ndarray,
    t_min: float,
    t_span: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Unified vectorized property extractor shared identically by Query (1x4x4) and Memory (Nx4x4)."""
    n = len(distinct_terms)
    vals = np.zeros((n, 4, 4), dtype=np.float64)
    mask = np.zeros((n, 4, 4), dtype=np.float64)

    hc = has_char_len.astype(np.float64)
    ht = has_terms.astype(np.float64)
    hp = has_temp.astype(np.float64)

    # Block 0: Scale & Information Density
    vals[:, 0, 0] = np.log1p(np.maximum(0.0, char_len)) * hc
    mask[:, 0, 0] = hc
    vals[:, 0, 1] = np.log1p(np.maximum(0.0, distinct_terms))
    mask[:, 0, 1] = 1.0
    vals[:, 0, 2] = np.log1p(np.maximum(0.0, term_mass))
    mask[:, 0, 2] = 1.0
    safe_chars = np.maximum(1.0, char_len)
    vals[:, 0, 3] = np.log1p(np.maximum(0.0, idf_mass) / safe_chars) * (hc * ht)
    mask[:, 0, 3] = hc * ht

    # Block 1: Information Spectrum
    vals[:, 1, 0] = idf_mean * ht
    vals[:, 1, 1] = idf_max * ht
    vals[:, 1, 2] = idf_std * ht
    vals[:, 1, 3] = np.log1p(np.maximum(0.0, idf_mass)) * ht
    mask[:, 1, :] = ht[:, None]

    # Block 2: Sparsity & Concentration
    vals[:, 2, 0] = rare_share * ht
    vals[:, 2, 1] = (l2_tf / np.maximum(1e-9, term_mass)) * ht
    vals[:, 2, 2] = (idf_max / np.maximum(1e-6, idf_mean)) * ht
    vals[:, 2, 3] = np.log1p(np.maximum(0.0, idf_l2)) * ht
    mask[:, 2, :] = ht[:, None]

    # Block 3: Temporal Geometry
    vals[:, 3, 0] = ((temp_center - t_min) / max(1.0, t_span)) * hp
    vals[:, 3, 1] = np.log1p(np.maximum(0.0, temp_span_days)) * hp
    vals[:, 3, 2] = temp_is_bounded * hp
    vals[:, 3, 3] = np.log1p(np.maximum(0.0, mention_count)) * hp
    mask[:, 3, :] = hp[:, None]

    return vals, mask


def _temporal_summary_from_candidates(
    cands_t: list[dict], order: np.ndarray
) -> tuple[list[tuple[float, float] | None], list[list[tuple[float, float]]], np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, float, float]:
    """Align candidate event/mention intervals into store order and extract store timeline bounds."""
    n = len(order)
    inv = np.argsort(order)
    events: list[tuple[float, float] | None] = [None] * n
    mentions: list[list[tuple[float, float]]] = [[] for _ in range(n)]
    centers = np.zeros(n, dtype=np.float64)
    spans = np.zeros(n, dtype=np.float64)
    bounded = np.zeros(n, dtype=np.float64)
    m_counts = np.zeros(n, dtype=np.float64)
    has_temp = np.zeros(n, dtype=np.float64)

    all_pts: list[float] = []
    for store_idx, row_idx in enumerate(order):
        tc = cands_t[int(row_idx)]
        ev = tc.get("event")
        ev_t = (float(ev[0]), float(ev[1])) if ev is not None and len(ev) == 2 else None
        events[store_idx] = ev_t
        ms_raw = tc.get("mentions") or ()
        ms_t = [(float(iv[0]), float(iv[1])) for iv in ms_raw if iv is not None and len(iv) == 2]
        mentions[store_idx] = ms_t
        m_counts[store_idx] = float(len(ms_t))

        ref = ev_t if ev_t is not None else (ms_t[0] if ms_t else None)
        if ref is not None:
            has_temp[store_idx] = 1.0
            centers[store_idx] = 0.5 * (ref[0] + ref[1])
            spans[store_idx] = max(0.0, ref[1] - ref[0])
            bounded[store_idx] = 1.0
        for a, b in ([ev_t] if ev_t is not None else []) + ms_t:
            all_pts.append(a)
            all_pts.append(b)

    t_min = float(min(all_pts)) if all_pts else 0.0
    t_max = float(max(all_pts)) if all_pts else 1.0
    t_span = max(1.0, t_max - t_min)
    _ = inv
    return events, mentions, centers, spans, bounded, m_counts, has_temp, t_min, t_span


def extract_store_shared_properties(
    snapshot: dict,
    content,
    row_sample: dict,
) -> StoreSharedProperties:
    """Compute query-independent M (N x 4 x 4) and store statistics once per memory store."""
    t0 = perf_counter()
    n_mem = len(snapshot["ordinal"])
    term_idf = np.log1p((n_mem - content.df + 0.5) / (content.df + 0.5))
    pos_idf = term_idf[content.df > 0]
    rare_thresh = float(np.median(pos_idf)) if len(pos_idf) > 0 else 0.0

    bin_mat = content.raw.copy()
    bin_mat.data = np.ones_like(bin_mat.data)
    nnz = np.diff(bin_mat.indptr).astype(np.float64)
    has_terms = nnz > 0
    nnz_safe = np.maximum(1.0, nnz)

    idf_mass = np.asarray(bin_mat @ term_idf, dtype=np.float64).ravel()
    idf_l2 = np.sqrt(np.asarray(bin_mat @ (term_idf ** 2), dtype=np.float64).ravel())
    idf_mean = np.where(has_terms, idf_mass / nnz_safe, 0.0)
    idf_sq_mean = np.where(has_terms, np.asarray(bin_mat @ (term_idf ** 2), dtype=np.float64).ravel() / nnz_safe, 0.0)
    idf_std = np.sqrt(np.maximum(0.0, idf_sq_mean - idf_mean ** 2))

    max_idf = np.zeros(n_mem, dtype=np.float64)
    coo = bin_mat.tocoo()
    if coo.nnz > 0:
        np.maximum.at(max_idf, coo.row, term_idf[coo.col])

    rare_vec = (term_idf >= rare_thresh).astype(np.float64)
    rare_cnt = np.asarray(bin_mat @ rare_vec, dtype=np.float64).ravel()
    rare_share = np.where(has_terms, rare_cnt / nnz_safe, 0.0)
    l2_tf = np.sqrt(np.asarray(content.raw.multiply(content.raw).sum(axis=1), dtype=np.float64).ravel())

    order = np.asarray(row_sample["idOrder"], dtype=np.int64)
    events, mentions, t_center, t_span_days, t_bounded, t_mcnt, has_temp, t_min, t_span = _temporal_summary_from_candidates(
        row_sample["temporal"]["candidates"], order
    )

    char_len = np.asarray(snapshot["statementCharacters"], dtype=np.float64)
    has_char_len = char_len > 0

    m_4x4, m_mask = build_shared_4x4_from_primitives(
        char_len=char_len,
        has_char_len=has_char_len,
        distinct_terms=nnz,
        term_mass=content.length.astype(np.float64),
        l2_tf=l2_tf,
        idf_mean=idf_mean,
        idf_max=max_idf,
        idf_std=idf_std,
        idf_mass=idf_mass,
        idf_l2=idf_l2,
        rare_share=rare_share,
        has_terms=has_terms,
        temp_center=t_center,
        temp_span_days=t_span_days,
        temp_is_bounded=t_bounded,
        mention_count=t_mcnt,
        has_temp=has_temp,
        t_min=t_min,
        t_span=t_span,
    )

    # Store-only standardization parameters over masked valid entries of M
    m16 = m_4x4.reshape(n_mem, 16)
    k16 = m_mask.reshape(n_mem, 16)
    mu16 = np.zeros(16, dtype=np.float64)
    sd16 = np.ones(16, dtype=np.float64)
    for col in range(16):
        valid = k16[:, col] > 0.5
        if np.any(valid):
            vals = m16[valid, col]
            mu16[col] = float(vals.mean())
            sd16[col] = max(1e-6, float(vals.std()))

    m_std16 = ((m16 - mu16[None, :]) / sd16[None, :]) * k16
    m_std_4x4 = m_std16.reshape(n_mem, 4, 4)

    # Corpus-level pooling summary P_M along memory addressing axis
    u_m, z_m, act_m = active_unit_columns(m16)
    m_stats_act = pool_statistics(u_m, z_m) if u_m.shape[1] else {}
    m_pool_stats = {
        "active_mask": act_m,
        "mean16": mu16,
        "std16": sd16,
        "m_tidf_cont16": np.zeros(16, dtype=np.float64),
    }
    if u_m.shape[1]:
        m_pool_stats["m_tidf_cont16"][act_m] = np.log((n_mem + 1.0) / (m_stats_act["dfCont"] + 1.0))

    elapsed_ms = (perf_counter() - t0) * 1000.0
    n_bytes = m_4x4.nbytes + m_mask.nbytes + m_std_4x4.nbytes + idf_mass.nbytes + idf_l2.nbytes + term_idf.nbytes
    return StoreSharedProperties(
        m_4x4=m_4x4,
        m_mask=m_mask,
        m_std_4x4=m_std_4x4,
        m_mu16=mu16,
        m_sd16=sd16,
        term_idf=term_idf,
        rare_thresh=rare_thresh,
        m_idf_mass=idf_mass,
        m_idf_l2=idf_l2,
        m_events=events,
        m_mentions=mentions,
        t_min=t_min,
        t_span=t_span,
        m_pool_stats=m_pool_stats,
        extract_ms=elapsed_ms,
        bytes_used=n_bytes,
    )


def extract_query_shared_properties(
    row: dict,
    content,
    store_props: StoreSharedProperties,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, dict]:
    """Extract query shared tensor Q (1 x 4 x 4), mask, standardized Q_std, and raw vocab/temp."""
    raw_ids = np.asarray(content.queries[row["id"]], dtype=np.int64)
    present_all = raw_ids[raw_ids >= 0]
    uniq_ids, counts = np.unique(present_all, return_counts=True) if len(present_all) else (np.zeros(0, dtype=np.int64), np.zeros(0, dtype=np.float64))
    counts = counts.astype(np.float64)

    has_terms = len(uniq_ids) > 0
    if has_terms:
        q_idfs = store_props.term_idf[uniq_ids]
        idf_mass = float(q_idfs.sum())
        idf_l2 = float(np.sqrt(np.sum(q_idfs ** 2)))
        idf_mean = float(q_idfs.mean())
        idf_max = float(q_idfs.max())
        idf_std = float(q_idfs.std())
        rare_share = float(np.mean(q_idfs >= store_props.rare_thresh))
        l2_tf = float(np.sqrt(np.sum(counts ** 2)))
        term_mass = float(counts.sum())
    else:
        idf_mass = idf_l2 = idf_mean = idf_max = idf_std = rare_share = l2_tf = term_mass = 0.0

    # Char length: exact inversion from EN queryInfo[0] when present, else cleanly masked (0.0) on ZH holdout
    if "queryInfo" in row and row["queryInfo"] is not None:
        char_len = float(np.expm1(max(0.0, float(row["queryInfo"][0]))))
        has_char_len = 1.0
    else:
        char_len = 0.0
        has_char_len = 0.0

    tq = row["temporal"]["query"]
    has_temp = 0.0
    temp_center = 0.0
    temp_span_days = 0.0
    temp_is_bounded = 0.0
    mention_count = 0.0
    q_kind = ""
    q_interval: tuple[float, float] | None = None
    if tq is not None and isinstance(tq.get("interval"), (list, tuple)) and len(tq["interval"]) == 2:
        a, b = tq["interval"]
        if a is not None and b is not None:
            has_temp = 1.0
            a_f, b_f = float(a), float(b)
            q_interval = (a_f, b_f)
            q_kind = str(tq.get("kind", "bounded"))
            temp_center = 0.5 * (a_f + b_f)
            temp_span_days = max(0.0, b_f - a_f)
            temp_is_bounded = 1.0 if q_kind == "bounded" else 0.0
            mention_count = 1.0

    q_4x4, q_mask = build_shared_4x4_from_primitives(
        char_len=np.array([char_len]),
        has_char_len=np.array([has_char_len]),
        distinct_terms=np.array([float(len(uniq_ids))]),
        term_mass=np.array([term_mass]),
        l2_tf=np.array([l2_tf]),
        idf_mean=np.array([idf_mean]),
        idf_max=np.array([idf_max]),
        idf_std=np.array([idf_std]),
        idf_mass=np.array([idf_mass]),
        idf_l2=np.array([idf_l2]),
        rare_share=np.array([rare_share]),
        has_terms=np.array([has_terms], dtype=bool),
        temp_center=np.array([temp_center]),
        temp_span_days=np.array([temp_span_days]),
        temp_is_bounded=np.array([temp_is_bounded]),
        mention_count=np.array([mention_count]),
        has_temp=np.array([has_temp]),
        t_min=store_props.t_min,
        t_span=store_props.t_span,
    )

    q_std16 = ((q_4x4.reshape(1, 16) - store_props.m_mu16[None, :]) / store_props.m_sd16[None, :]) * q_mask.reshape(1, 16)
    q_std_4x4 = q_std16.reshape(1, 4, 4)

    q_raw = {
        "uniq_ids": uniq_ids,
        "q_idfs": store_props.term_idf[uniq_ids] if has_terms else np.zeros(0, dtype=np.float64),
        "idf_mass": idf_mass,
        "idf_l2": idf_l2,
        "idf_max": idf_max,
        "q_kind": q_kind,
        "q_interval": q_interval,
        "has_temp": bool(has_temp > 0.5),
    }
    return q_4x4, q_mask, q_std_4x4, store_props.term_idf, q_raw


def _temp_match_score(q_kind: str, a_q: float, b_q: float, iv: tuple[float, float]) -> float:
    a_m, b_m = iv
    if q_kind in ("before", "asOf", "until"):
        if b_m <= b_q:
            return 1.0
        if a_m < b_q:
            return max(0.0, (b_q - a_m) / max(1.0, b_m - a_m))
        return 0.0
    if q_kind in ("after", "since"):
        if a_m >= a_q:
            return 1.0
        if b_m > a_q:
            return max(0.0, (b_m - a_q) / max(1.0, b_m - a_m))
        return 0.0
    # bounded overlap ratio
    inter = max(0.0, min(b_q, b_m) - max(a_q, a_m))
    span_m = max(1.0, b_m - a_m)
    span_q = max(1.0, b_q - a_q)
    return min(1.0, max(inter / span_m, inter / span_q))


def compute_relation_and_interactions(
    row: dict,
    content,
    inv: np.ndarray,
    store_props: StoreSharedProperties,
) -> dict:
    """Compute directional sparse lexical, masked temporal, shared 4x4 relations, and cross interactions."""
    t0 = perf_counter()
    q_4x4, q_mask, q_std_4x4, _, q_raw = extract_query_shared_properties(row, content, store_props)
    t_q = (perf_counter() - t0) * 1000.0

    m_4x4 = store_props.m_4x4[inv]
    m_mask = store_props.m_mask[inv]
    m_std_4x4 = store_props.m_std_4x4[inv]
    n_cand = len(inv)

    t1 = perf_counter()
    # 1. Sparse lexical directional relations (zero dense |V| materialization)
    r_lex = np.zeros((n_cand, len(R_LEX_NAMES)), dtype=np.float64)
    uniq = q_raw["uniq_ids"]
    q_idf = q_raw["q_idfs"]
    if len(uniq) > 0:
        sub_raw = content.raw[inv][:, uniq].toarray().astype(np.float64)
        sub_bin = (sub_raw > 0).astype(np.float64)
        sub_sat = content.x[inv][:, uniq].toarray().astype(np.float64)
        sub_tf = content.tf[inv][:, uniq].toarray().astype(np.float64)

        dot_sat = sub_sat @ q_idf
        dot_tf = sub_tf @ q_idf
        inter_idf = sub_bin @ q_idf
        dot_idf2 = sub_bin @ (q_idf ** 2)

        m_mass = np.maximum(1e-9, store_props.m_idf_mass[inv])
        m_l2 = np.maximum(1e-9, store_props.m_idf_l2[inv])
        q_mass = max(1e-9, q_raw["idf_mass"])
        q_l2 = max(1e-9, q_raw["idf_l2"])

        cos = dot_idf2 / (q_l2 * m_l2)
        cov_q2m = inter_idf / q_mass
        prec_m2q = np.where(store_props.m_idf_mass[inv] > 0, inter_idf / m_mass, 0.0)
        asym = cov_q2m - prec_m2q
        union_mass = np.maximum(1e-9, q_mass + store_props.m_idf_mass[inv] - inter_idf)
        wjaccard = inter_idf / union_mass
        rare_anchor = np.max(sub_bin * q_idf[None, :], axis=1) / max(1e-9, q_raw["idf_max"])
        r_lex = np.column_stack((dot_sat, dot_tf, dot_idf2, cos, cov_q2m, prec_m2q, asym, wjaccard, rare_anchor))

    # 2. Masked temporal relations
    r_temp = np.zeros((n_cand, len(R_TEMP_NAMES)), dtype=np.float64)
    if q_raw["has_temp"] and q_raw["q_interval"] is not None:
        a_q, b_q = q_raw["q_interval"]
        q_c = 0.5 * (a_q + b_q)
        q_kind = q_raw["q_kind"]
        t_span = max(1.0, store_props.t_span)
        for row_idx, store_idx in enumerate(inv):
            # Re-map back carefully: inv maps row->store? Careful!
            # In common.py: ids = row["idOrder"]; inv = np.argsort(ids)
            # So snapshot arrays indexed by [inv] give row-aligned arrays; i.e. store_idx = inv[row_idx]!
            ev = store_props.m_events[int(store_idx)]
            ms = store_props.m_mentions[int(store_idx)]
            all_ivs = ([ev] if ev is not None else []) + ms
            if not all_ivs:
                continue
            ref = ev if ev is not None else ms[0]
            m_c = 0.5 * (ref[0] + ref[1])
            diff = m_c - q_c
            best_inside = max(_temp_match_score(q_kind, a_q, b_q, iv) for iv in all_ivs)
            # Gap before a_q or after b_q across all candidate intervals
            min_before_gap = min(max(0.0, a_q - iv[1]) for iv in all_ivs)
            min_after_gap = min(max(0.0, iv[0] - b_q) for iv in all_ivs)
            r_temp[row_idx, 0] = diff / t_span
            r_temp[row_idx, 1] = -abs(diff) / t_span
            r_temp[row_idx, 2] = -np.log1p(abs(diff))
            r_temp[row_idx, 3] = best_inside
            r_temp[row_idx, 4] = -np.log1p(min_before_gap)
            r_temp[row_idx, 5] = -np.log1p(min_after_gap)

    # 3. Shared 4x4 matrix relations (strictly masked by K_Q * K_M)
    k_pair = q_mask * m_mask  # (N, 4, 4)
    q_s = q_std_4x4
    m_s = m_std_4x4
    hadamard = (q_s * m_s) * k_pair
    signed_diff = (m_s - q_s) * k_pair
    neg_abs_diff = -np.abs(m_s - q_s) * k_pair
    rel_norm_diff = ((m_s - q_s) / (np.abs(q_s) + np.abs(m_s) + 1e-2)) * k_pair

    r_mat = np.zeros((n_cand, len(R_MAT_NAMES)), dtype=np.float64)
    for b in range(4):
        kp_b = k_pair[:, b, :]
        q_b = q_s[:, b, :] * kp_b
        m_b = m_s[:, b, :] * kp_b
        num = np.sum(q_b * m_b, axis=1)
        den = np.sqrt(np.sum(q_b ** 2, axis=1)) * np.sqrt(np.sum(m_b ** 2, axis=1))
        r_mat[:, b] = np.divide(num, den, out=np.zeros_like(num), where=den > 1e-9)
    kp_cnt = np.maximum(1.0, k_pair.reshape(n_cand, 16).sum(axis=1))
    r_mat[:, 4] = hadamard.reshape(n_cand, 16).sum(axis=1) / kp_cnt
    r_mat[:, 5] = -np.sqrt(np.sum((signed_diff.reshape(n_cand, 16)) ** 2, axis=1) / kp_cnt)
    r_mat[:, 6] = signed_diff[:, 0, 3]
    r_mat[:, 7] = signed_diff[:, 1, 0]
    t_r = (perf_counter() - t1) * 1000.0

    # 4. Off-diagonal cross-property bilinear interactions
    t2 = perf_counter()
    q_eff = q_s[0] * q_mask[0]  # (4, 4)
    m_eff = m_s * m_mask        # (N, 4, 4)
    col_bilin = np.einsum("ab,nac->nbc", q_eff, m_eff)  # Q^T M_i : (N, 4, 4)
    blk_bilin = np.einsum("ab,ncb->nac", q_eff, m_eff)  # Q M_i^T : (N, 4, 4)
    off_idx = [(i, j) for i in range(4) for j in range(4) if i != j]
    col_off = np.column_stack([col_bilin[:, i, j] for i, j in off_idx])
    blk_off = np.column_stack([blk_bilin[:, i, j] for i, j in off_idx])

    cross_lt1 = r_lex[:, 4] * r_temp[:, 3]
    cross_lt2 = r_lex[:, 8] * np.exp(r_temp[:, 2])
    cross_lm = r_lex[:, 4] * np.tanh(m_eff[:, 1, 3])
    r_cross = np.column_stack((col_off, blk_off, cross_lt1, cross_lt2, cross_lm))
    t_cross = (perf_counter() - t2) * 1000.0

    r_core = np.column_stack((r_lex, r_temp, r_mat))
    return {
        "q_4x4": q_4x4,
        "q_mask": q_mask,
        "q_std_4x4": q_std_4x4,
        "m_4x4": m_4x4,
        "m_mask": m_mask,
        "m_std_4x4": m_std_4x4,
        "r_lex": r_lex,
        "r_temp": r_temp,
        "r_mat": r_mat,
        "r_core": r_core,
        "r_cross": r_cross,
        "r_elem_hadamard": hadamard.reshape(n_cand, 16),
        "r_elem_signed_diff": signed_diff.reshape(n_cand, 16),
        "r_elem_neg_abs_diff": neg_abs_diff.reshape(n_cand, 16),
        "r_elem_rel_diff": rel_norm_diff.reshape(n_cand, 16),
        "timings_ms": {
            "extract_Q_ms": t_q,
            "relation_R_ms": t_r,
            "cross_ms": t_cross,
        },
        "bytes_used": int(r_core.nbytes + r_cross.nbytes + q_4x4.nbytes * 2),
    }


def compute_addressing_pool_channels(
    content,
    inv: np.ndarray,
    rel: dict,
    store_props: StoreSharedProperties,
) -> tuple[np.ndarray, dict[str, np.ndarray], dict[str, float]]:
    """Compute Route A (M-pool -> W -> M_i), Route B (Pool(R) & TIDF(R)), and A*R addressing channels."""
    t0 = perf_counter()
    n_cand = len(inv)
    r_lex = rel["r_lex"]
    r_temp = rel["r_temp"]
    lex_sig = 0.5 * r_lex[:, 0] + 0.5 * r_lex[:, 4]  # dot_sat + cov_q2m
    temp_sig = r_temp[:, 3]  # temp_inside

    turn_rel = content.relations["turn"][np.ix_(inv, inv)]
    sess_rel = content.relations["session"][np.ix_(inv, inv)]
    node_rel = content.relations["node"][np.ix_(inv, inv)]
    time_rel = content.relations["time"][np.ix_(inv, inv)]

    # Pure addressing propagations on R_lex and R_temp
    turn_lex_dot = turn_rel @ r_lex[:, 0]
    turn_lex_cov = turn_rel @ r_lex[:, 4]
    sess_lex_dot = sess_rel @ r_lex[:, 0]
    sess_lex_cov = sess_rel @ r_lex[:, 4]
    node_lex_dot = node_rel @ r_lex[:, 0]
    time_lex_dot = time_rel @ r_lex[:, 0]
    time_temp_in = time_rel @ temp_sig
    turn_temp_in = turn_rel @ temp_sig

    # Continuous Tensor IDF prominence on R_core + local turn contrast
    u_r, z_r, act_r = active_unit_columns(rel["r_core"])
    if u_r.shape[1] > 0:
        stats_r = pool_statistics(u_r, z_r)
        w_tidf_r = np.log((n_cand + 1.0) / (stats_r["dfCont"] + 1.0))
        s_tidf_r = (u_r * w_tidf_r[None, :]).sum(axis=1) / max(1e-9, float(w_tidf_r.sum()))
        local_contrast = s_tidf_r - 0.15 * (turn_rel @ s_tidf_r)
    else:
        s_tidf_r = np.zeros(n_cand, dtype=np.float64)
        local_contrast = np.zeros(n_cand, dtype=np.float64)

    # Conditional joint surprisal between direct lexical match and neighbor turn propagation
    c_hit = r_lex[:, 4] > 0.25
    n_hit = turn_lex_cov > 0.15
    p_n_given_c = (np.sum(c_hit & n_hit) + 0.5) / max(1.0, float(np.sum(c_hit)) + 1.0)
    joint_surp = np.where(c_hit & n_hit, np.log(1.0 / max(1e-6, p_n_given_c)), 0.0)

    addr_cols = np.column_stack(
        (
            turn_lex_dot,
            turn_lex_cov,
            sess_lex_dot,
            sess_lex_cov,
            node_lex_dot,
            time_lex_dot,
            time_temp_in,
            turn_temp_in,
            local_contrast,
            joint_surp,
        )
    )
    t_pool = (perf_counter() - t0) * 1000.0

    # Route A: P = Pool_address(M), W = F(Q, P), S_i = Reduce(W * M_i) -- NO manual query categories!
    t_a0 = perf_counter()
    q_s16 = rel["q_std_4x4"].reshape(16)
    q_k16 = rel["q_mask"].reshape(16)
    m_s16 = rel["m_std_4x4"].reshape(n_cand, 16)
    m_k16 = rel["m_mask"].reshape(n_cand, 16)
    w_tidf_m = store_props.m_pool_stats["m_tidf_cont16"]
    # Info-density TIDF prior on M + query-aligned direction on shared masked coordinates
    w_route_a = 0.5 * w_tidf_m + 0.5 * np.tanh(q_s16) * q_k16
    # Neutralize constant bias when only shared prior applies; keep zero outside memory mask
    s_route_a = np.sum((m_s16 * m_k16) * w_route_a[None, :], axis=1) / np.maximum(1.0, np.sum(m_k16, axis=1))
    t_route_a = (perf_counter() - t_a0) * 1000.0

    # Standalone Route B scores strictly from shared R (zero #221 scorecards)
    t_b0 = perf_counter()
    scores: dict[str, np.ndarray] = {
        "RouteA_shared_M_pool": s_route_a,
        "RouteB_R_lex_temp_mean": _unit_score(np.column_stack((r_lex, r_temp)), mode="mean"),
        "RouteB_R_p90": _unit_score(rel["r_core"], mode="p90"),
        "RouteB_R_tidf": _unit_score(rel["r_core"], mode="tidf_cont"),
        "RouteB_R_tidf_dedup": _unit_score(rel["r_core"], mode="tidf_dedup"),
        "RouteB_R_Addr_p90": _unit_score(np.column_stack((rel["r_core"], addr_cols)), mode="p90"),
        "RouteB_R_Addr_tidf": _unit_score(np.column_stack((rel["r_core"], addr_cols)), mode="tidf_cont"),
        "RouteB_R_Addr_tidf_dedup": _unit_score(np.column_stack((rel["r_core"], addr_cols)), mode="tidf_dedup"),
    }
    t_route_b = (perf_counter() - t_b0) * 1000.0
    _ = lex_sig

    return addr_cols, scores, {
        "pooling_TIDF_ms": t_pool,
        "routeA_ms": t_route_a,
        "routeB_ms": t_route_b,
    }


def _unit_score(mat: np.ndarray, mode: str) -> np.ndarray:
    """Apply label-free pooling or Tensor IDF scoring onto any candidate feature matrix."""
    u, z, _ = active_unit_columns(mat)
    if u.shape[1] == 0:
        return np.zeros(len(mat), dtype=np.float64)
    n_cand = len(u)
    if mode == "mean":
        return u.mean(axis=1)
    if mode == "p90":
        p90 = np.percentile(u, 90, axis=0)
        return np.maximum(0.0, u - p90[None, :]).mean(axis=1)
    if mode == "tidf_cont":
        w = np.log((n_cand + 1.0) / (u.sum(axis=0) + 1.0))
        return (u * w[None, :]).sum(axis=1) / max(1e-9, float(w.sum()))
    if mode == "tidf_tail":
        p90 = np.percentile(u, 90, axis=0)
        w = np.log((n_cand + 1.0) / (np.sum(u >= p90[None, :], axis=0) + 1.0))
        return (u * w[None, :]).sum(axis=1) / max(1e-9, float(w.sum()))
    if mode == "tidf_dedup":
        w = np.log((n_cand + 1.0) / (u.sum(axis=0) + 1.0))
        return z @ cov_dedup_weights(z, w, ridge=0.25)
    raise ValueError(f"Unknown mode: {mode}")


def build_nested_spaces(values67: np.ndarray, rel: dict, addr_cols: np.ndarray) -> dict[str, np.ndarray]:
    """Build exact nested ablation feature matrices A1..A7."""
    m16 = (rel["m_std_4x4"] * rel["m_mask"]).reshape(len(values67), 16)
    q16 = np.broadcast_to((rel["q_std_4x4"] * rel["q_mask"]).reshape(1, 16), (len(values67), 16))
    return {
        "A1_58": values67[:, :58],
        "A1_67": values67,
        "A2_plus_Q": np.column_stack((values67, q16)),
        "A3_plus_M": np.column_stack((values67, m16)),
        "A4_plus_R": np.column_stack((values67, rel["r_core"])),
        "A5_plus_cross": np.column_stack((values67, rel["r_core"], rel["r_cross"])),
        "A6_plus_pool_tidf": np.column_stack((values67, rel["r_core"], addr_cols)),
        "A7_full_combo": np.column_stack((values67, m16, rel["r_core"], rel["r_cross"], addr_cols)),
    }


def score_nested_ablation(
    values67: np.ndarray,
    curves: np.ndarray,
    rel: dict,
    addr_cols: np.ndarray,
    route_scores: dict[str, np.ndarray],
) -> tuple[dict[str, np.ndarray], dict[str, float]]:
    """Score legacy #221 baselines, Route A/B shared-space arms, and A1..A7 nested ablations."""
    t0 = perf_counter()
    static_ref = values67[:, :58] * curves[25, STATIC_CURVE_GROUP][None, :]
    scores: dict[str, np.ndarray] = {
        "static_default_16": static_ref[:, :16].sum(axis=1),
        **route_scores,
    }
    spaces = build_nested_spaces(values67, rel, addr_cols)
    for name, mat in spaces.items():
        scores[f"{name}__p90"] = _unit_score(mat, mode="p90")
        scores[f"{name}__tidf_cont"] = _unit_score(mat, mode="tidf_cont")
        scores[f"{name}__tidf_dedup"] = _unit_score(mat, mode="tidf_dedup")

    # Family-balanced natural fusion for A7 (keeps #221 consensus + shared R + cross + addr balanced)
    u_a1, _, _ = active_unit_columns(values67)
    u_r, _, _ = active_unit_columns(rel["r_core"])
    u_c, _, _ = active_unit_columns(rel["r_cross"])
    u_a, _, _ = active_unit_columns(addr_cols)
    f_scores = []
    for sub in (u_a1, u_r, u_c, u_a):
        if sub.shape[1] > 0:
            w = np.log((len(sub) + 1.0) / (sub.sum(axis=0) + 1.0))
            sc = (sub * w[None, :]).sum(axis=1) / max(1e-9, float(w.sum()))
            p90 = np.percentile(sub, 90, axis=0)
            sc_p90 = np.maximum(0.0, sub - p90[None, :]).mean(axis=1)
            s_comb = (sc - sc.mean()) / max(1e-6, sc.std()) + (sc_p90 - sc_p90.mean()) / max(1e-6, sc_p90.std())
            f_scores.append(s_comb)
    scores["A7_family_balanced"] = np.mean(f_scores, axis=0) if f_scores else np.zeros(len(values67))

    scores_ms = (perf_counter() - t0) * 1000.0
    return scores, {"scoring_ms": scores_ms}
