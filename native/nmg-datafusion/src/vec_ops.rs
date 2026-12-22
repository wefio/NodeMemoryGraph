use std::sync::Arc;

use datafusion::arrow::array::{
    Array, ArrayRef, FixedSizeListArray, Float32Array as ArrowF32, Float64Array as ArrowF64,
};
use datafusion::arrow::datatypes::{DataType, Field};
use datafusion::common::{DataFusionError, Result as DFResult};
use datafusion::logical_expr::{ColumnarValue, ScalarUDF, Volatility};
use datafusion::prelude::create_udf;

use crate::runtime::CancelToken;

/// Portable scalar fallback 8-lane unrolled f32 dot product returning f64.
#[inline]
pub fn dot_f32_scalar(a: &[f32], b: &[f32]) -> f64 {
    debug_assert_eq!(a.len(), b.len());
    let mut s0 = 0.0_f32;
    let mut s1 = 0.0_f32;
    let mut s2 = 0.0_f32;
    let mut s3 = 0.0_f32;
    let mut s4 = 0.0_f32;
    let mut s5 = 0.0_f32;
    let mut s6 = 0.0_f32;
    let mut s7 = 0.0_f32;
    let mut i = 0;
    let len = a.len();
    while i + 8 <= len {
        s0 += a[i] * b[i];
        s1 += a[i + 1] * b[i + 1];
        s2 += a[i + 2] * b[i + 2];
        s3 += a[i + 3] * b[i + 3];
        s4 += a[i + 4] * b[i + 4];
        s5 += a[i + 5] * b[i + 5];
        s6 += a[i + 6] * b[i + 6];
        s7 += a[i + 7] * b[i + 7];
        i += 8;
    }
    let mut acc = ((s0 + s1) + (s2 + s3)) + ((s4 + s5) + (s6 + s7));
    while i < len {
        acc += a[i] * b[i];
        i += 1;
    }
    acc as f64
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2,fma")]
unsafe fn hsum256_ps(v: std::arch::x86_64::__m256) -> f32 {
    use std::arch::x86_64::*;
    let lo = _mm256_castps256_ps128(v);
    let hi = _mm256_extractf128_ps(v, 1);
    let sum4 = _mm_add_ps(lo, hi);
    let shuf = _mm_movehdup_ps(sum4);
    let sums = _mm_add_ps(sum4, shuf);
    let shuf2 = _mm_movehl_ps(sums, sums);
    let total = _mm_add_ss(sums, shuf2);
    _mm_cvtss_f32(total)
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2,fma")]
unsafe fn dot_f32_avx2_fma(a: &[f32], b: &[f32]) -> f64 {
    use std::arch::x86_64::*;
    let len = a.len();
    let ap = a.as_ptr();
    let bp = b.as_ptr();
    let mut acc0 = _mm256_setzero_ps();
    let mut acc1 = _mm256_setzero_ps();
    let mut acc2 = _mm256_setzero_ps();
    let mut acc3 = _mm256_setzero_ps();
    let mut i = 0;
    while i + 32 <= len {
        acc0 = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i)), _mm256_loadu_ps(bp.add(i)), acc0);
        acc1 = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i + 8)), _mm256_loadu_ps(bp.add(i + 8)), acc1);
        acc2 = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i + 16)), _mm256_loadu_ps(bp.add(i + 16)), acc2);
        acc3 = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i + 24)), _mm256_loadu_ps(bp.add(i + 24)), acc3);
        i += 32;
    }
    while i + 8 <= len {
        acc0 = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i)), _mm256_loadu_ps(bp.add(i)), acc0);
        i += 8;
    }
    let sum_v = _mm256_add_ps(_mm256_add_ps(acc0, acc1), _mm256_add_ps(acc2, acc3));
    let mut total = hsum256_ps(sum_v);
    while i < len {
        total += *ap.add(i) * *bp.add(i);
        i += 1;
    }
    total as f64
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2,fma")]
unsafe fn dot4_f32_avx2_fma(
    row: &[f32],
    q0: &[f32],
    q1: &[f32],
    q2: &[f32],
    q3: &[f32],
) -> [f64; 4] {
    use std::arch::x86_64::*;
    let len = row.len();
    let rp = row.as_ptr();
    let p0 = q0.as_ptr();
    let p1 = q1.as_ptr();
    let p2 = q2.as_ptr();
    let p3 = q3.as_ptr();

    let mut a0 = _mm256_setzero_ps();
    let mut a1 = _mm256_setzero_ps();
    let mut a2 = _mm256_setzero_ps();
    let mut a3 = _mm256_setzero_ps();
    let mut b0 = _mm256_setzero_ps();
    let mut b1 = _mm256_setzero_ps();
    let mut b2 = _mm256_setzero_ps();
    let mut b3 = _mm256_setzero_ps();

    let mut i = 0;
    while i + 16 <= len {
        let x0 = _mm256_loadu_ps(rp.add(i));
        let x1 = _mm256_loadu_ps(rp.add(i + 8));
        a0 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p0.add(i)), a0);
        a1 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p1.add(i)), a1);
        a2 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p2.add(i)), a2);
        a3 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p3.add(i)), a3);
        b0 = _mm256_fmadd_ps(x1, _mm256_loadu_ps(p0.add(i + 8)), b0);
        b1 = _mm256_fmadd_ps(x1, _mm256_loadu_ps(p1.add(i + 8)), b1);
        b2 = _mm256_fmadd_ps(x1, _mm256_loadu_ps(p2.add(i + 8)), b2);
        b3 = _mm256_fmadd_ps(x1, _mm256_loadu_ps(p3.add(i + 8)), b3);
        i += 16;
    }
    while i + 8 <= len {
        let x0 = _mm256_loadu_ps(rp.add(i));
        a0 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p0.add(i)), a0);
        a1 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p1.add(i)), a1);
        a2 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p2.add(i)), a2);
        a3 = _mm256_fmadd_ps(x0, _mm256_loadu_ps(p3.add(i)), a3);
        i += 8;
    }
    let mut r0 = hsum256_ps(_mm256_add_ps(a0, b0));
    let mut r1 = hsum256_ps(_mm256_add_ps(a1, b1));
    let mut r2 = hsum256_ps(_mm256_add_ps(a2, b2));
    let mut r3 = hsum256_ps(_mm256_add_ps(a3, b3));
    while i < len {
        let x = *rp.add(i);
        r0 += x * *p0.add(i);
        r1 += x * *p1.add(i);
        r2 += x * *p2.add(i);
        r3 += x * *p3.add(i);
        i += 1;
    }
    [r0 as f64, r1 as f64, r2 as f64, r3 as f64]
}

/// Portable runtime-dispatched f32 dot product returning f64.
/// Uses AVX2+FMA when supported by the host CPU without requiring `target-cpu=native`.
#[inline]
pub fn dot_f32(a: &[f32], b: &[f32]) -> f64 {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    {
        if std::is_x86_feature_detected!("avx2") && std::is_x86_feature_detected!("fma") {
            return unsafe { dot_f32_avx2_fma(a, b) };
        }
    }
    dot_f32_scalar(a, b)
}

/// Register-tiled 4-query dot product: loads each row chunk once and accumulates 4 queries.
#[inline]
pub fn dot4_f32(row: &[f32], q0: &[f32], q1: &[f32], q2: &[f32], q3: &[f32]) -> [f64; 4] {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    {
        if std::is_x86_feature_detected!("avx2") && std::is_x86_feature_detected!("fma") {
            return unsafe { dot4_f32_avx2_fma(row, q0, q1, q2, q3) };
        }
    }
    [
        dot_f32_scalar(row, q0),
        dot_f32_scalar(row, q1),
        dot_f32_scalar(row, q2),
        dot_f32_scalar(row, q3),
    ]
}

fn check_cancel(cancel: &CancelToken) -> DFResult<()> {
    if cancel.is_cancelled() {
        return Err(DataFusionError::Execution("query cancelled".to_string()));
    }
    Ok(())
}

fn with_f32_list<T, F>(val: &ColumnarValue, f: F) -> DFResult<T>
where
    F: FnOnce(&[f32], usize, usize) -> DFResult<T>,
{
    let arr = match val {
        ColumnarValue::Array(a) => a.clone(),
        ColumnarValue::Scalar(s) => s.to_array()?,
    };
    let list = arr
        .as_any()
        .downcast_ref::<FixedSizeListArray>()
        .ok_or_else(|| DataFusionError::Internal("expected FixedSizeListArray".to_string()))?;
    let dims = list.value_length() as usize;
    let rows = list.len();
    let vals = list
        .values()
        .as_any()
        .downcast_ref::<ArrowF32>()
        .ok_or_else(|| DataFusionError::Internal("expected Float32 values".to_string()))?;
    let start = list.offset() * dims;
    let end = start + rows * dims;
    f(&vals.values()[start..end], rows, dims)
}

/// ScalarUDF computing exact dot product over a single FixedSizeList(Float32, dims) column.
pub fn make_vec_dot_udf(
    name: &str,
    dims: usize,
    query: Arc<Vec<f32>>,
    cancel: CancelToken,
) -> ScalarUDF {
    let field = Arc::new(Field::new("item", DataType::Float32, false));
    let input_type = DataType::FixedSizeList(field, dims as i32);
    let func = Arc::new(move |args: &[ColumnarValue]| -> DFResult<ColumnarValue> {
        check_cancel(&cancel)?;
        let q = query.as_slice();
        with_f32_list(&args[0], |raw, rows, d| {
            let mut out = Vec::with_capacity(rows);
            for r in 0..rows {
                let start = r * d;
                out.push(dot_f32(&raw[start..start + d], q));
            }
            Ok(ColumnarValue::Array(Arc::new(ArrowF64::from(out)) as ArrayRef))
        })
    });
    create_udf(name, vec![input_type], DataType::Float64, Volatility::Volatile, func)
}

/// ScalarUDF computing exact dot product over split MRL columns [vec_p, vec_t] without
/// duplicating the full vector in memory.
pub fn make_vec_dot_split_udf(
    name: &str,
    prefix_dims: usize,
    tail_dims: usize,
    query: Arc<Vec<f32>>,
    cancel: CancelToken,
) -> ScalarUDF {
    let pf = Arc::new(Field::new("item", DataType::Float32, false));
    let tf = Arc::new(Field::new("item", DataType::Float32, false));
    let p_type = DataType::FixedSizeList(pf, prefix_dims as i32);
    let t_type = DataType::FixedSizeList(tf, tail_dims as i32);
    let func = Arc::new(move |args: &[ColumnarValue]| -> DFResult<ColumnarValue> {
        check_cancel(&cancel)?;
        let q_p = &query[0..prefix_dims];
        let q_t = &query[prefix_dims..prefix_dims + tail_dims];
        with_f32_list(&args[0], |p_raw, rows, pd| {
            with_f32_list(&args[1], |t_raw, _t_rows, td| {
                let mut out = Vec::with_capacity(rows);
                for r in 0..rows {
                    let ps = r * pd;
                    let ts = r * td;
                    out.push(dot_f32(&p_raw[ps..ps + pd], q_p) + dot_f32(&t_raw[ts..ts + td], q_t));
                }
                Ok(ColumnarValue::Array(Arc::new(ArrowF64::from(out)) as ArrayRef))
            })
        })
    });
    create_udf(
        name,
        vec![p_type, t_type],
        DataType::Float64,
        Volatility::Volatile,
        func,
    )
}

/// GEMM-style batched multi-query dot product over a single vector column.
/// Returns a FixedSizeList(Float64, query_count) so one Arrow scan scores all Q queries.
pub fn make_vec_dot_batch_udf(
    name: &str,
    dims: usize,
    query_matrix: Arc<Vec<f32>>,
    query_count: usize,
    cancel: CancelToken,
) -> ScalarUDF {
    let in_field = Arc::new(Field::new("item", DataType::Float32, false));
    let input_type = DataType::FixedSizeList(in_field, dims as i32);
    let out_field = Arc::new(Field::new("item", DataType::Float64, false));
    let output_type = DataType::FixedSizeList(out_field.clone(), query_count as i32);
    let func = Arc::new(move |args: &[ColumnarValue]| -> DFResult<ColumnarValue> {
        check_cancel(&cancel)?;
        let qm = query_matrix.as_slice();
        with_f32_list(&args[0], |raw, rows, d| {
            let mut flat = Vec::with_capacity(rows * query_count);
            for r in 0..rows {
                let row_vec = &raw[r * d..(r + 1) * d];
                for q in 0..query_count {
                    let q_vec = &qm[q * d..(q + 1) * d];
                    flat.push(dot_f32(row_vec, q_vec));
                }
            }
            let values = Arc::new(ArrowF64::from(flat)) as ArrayRef;
            let list = FixedSizeListArray::try_new(
                out_field.clone(),
                query_count as i32,
                values,
                None,
            )?;
            Ok(ColumnarValue::Array(Arc::new(list) as ArrayRef))
        })
    });
    create_udf(name, vec![input_type], output_type, Volatility::Volatile, func)
}

/// GEMM-style batched multi-query dot product over split MRL columns [vec_p, vec_t].
pub fn make_vec_dot_batch_split_udf(
    name: &str,
    prefix_dims: usize,
    tail_dims: usize,
    query_matrix: Arc<Vec<f32>>,
    query_count: usize,
    cancel: CancelToken,
) -> ScalarUDF {
    let dims = prefix_dims + tail_dims;
    let pf = Arc::new(Field::new("item", DataType::Float32, false));
    let tf = Arc::new(Field::new("item", DataType::Float32, false));
    let p_type = DataType::FixedSizeList(pf, prefix_dims as i32);
    let t_type = DataType::FixedSizeList(tf, tail_dims as i32);
    let out_field = Arc::new(Field::new("item", DataType::Float64, false));
    let output_type = DataType::FixedSizeList(out_field.clone(), query_count as i32);
    let func = Arc::new(move |args: &[ColumnarValue]| -> DFResult<ColumnarValue> {
        check_cancel(&cancel)?;
        let qm = query_matrix.as_slice();
        with_f32_list(&args[0], |p_raw, rows, pd| {
            with_f32_list(&args[1], |t_raw, _tr, td| {
                let mut flat = Vec::with_capacity(rows * query_count);
                for r in 0..rows {
                    let pv = &p_raw[r * pd..(r + 1) * pd];
                    let tv = &t_raw[r * td..(r + 1) * td];
                    for q in 0..query_count {
                        let qv = &qm[q * dims..(q + 1) * dims];
                        flat.push(dot_f32(pv, &qv[0..prefix_dims]) + dot_f32(tv, &qv[prefix_dims..dims]));
                    }
                }
                let values = Arc::new(ArrowF64::from(flat)) as ArrayRef;
                let list = FixedSizeListArray::try_new(
                    out_field.clone(),
                    query_count as i32,
                    values,
                    None,
                )?;
                Ok(ColumnarValue::Array(Arc::new(list) as ArrayRef))
            })
        })
    });
    create_udf(
        name,
        vec![p_type, t_type],
        output_type,
        Volatility::Volatile,
        func,
    )
}

/// Sparse BM25 scatter UDF: maps `slot -> score` via a compact HashMap built from only the
/// non-zero lexical hits (e.g. 12 hits = 96 bytes instead of an 800 KB dense Float32Array).
pub fn make_fts_scatter_udf(
    name: &str,
    slots_in: Arc<Vec<i32>>,
    scores_in: Arc<Vec<f32>>,
    cancel: CancelToken,
) -> ScalarUDF {
    let mut map = std::collections::HashMap::with_capacity(slots_in.len());
    for i in 0..slots_in.len().min(scores_in.len()) {
        let sc = scores_in[i] as f64;
        if sc != 0.0 && sc.is_finite() {
            map.insert(slots_in[i], sc);
        }
    }
    let lookup = Arc::new(map);
    let func = Arc::new(move |args: &[ColumnarValue]| -> DFResult<ColumnarValue> {
        check_cancel(&cancel)?;
        let arr = match &args[0] {
            ColumnarValue::Array(a) => a.clone(),
            ColumnarValue::Scalar(s) => s.to_array()?,
        };
        let slots = arr
            .as_any()
            .downcast_ref::<datafusion::arrow::array::Int32Array>()
            .ok_or_else(|| DataFusionError::Internal("expected Int32Array slot".to_string()))?;
        let mut out = Vec::with_capacity(slots.len());
        if lookup.is_empty() {
            out.resize(slots.len(), 0.0);
        } else {
            for i in 0..slots.len() {
                out.push(lookup.get(&slots.value(i)).copied().unwrap_or(0.0));
            }
        }
        Ok(ColumnarValue::Array(Arc::new(ArrowF64::from(out)) as ArrayRef))
    });
    create_udf(
        name,
        vec![DataType::Int32],
        DataType::Float64,
        Volatility::Volatile,
        func,
    )
}

/// ScalarUDF looking up precomputed per-slot inverse whitening residual norms.
pub fn make_white_inv_norm_udf(name: &str, inv_norms: Arc<Vec<f32>>) -> ScalarUDF {
    let func = Arc::new(move |args: &[ColumnarValue]| -> DFResult<ColumnarValue> {
        let arr = match &args[0] {
            ColumnarValue::Array(a) => a.clone(),
            ColumnarValue::Scalar(s) => s.to_array()?,
        };
        let slots = arr
            .as_any()
            .downcast_ref::<datafusion::arrow::array::Int32Array>()
            .ok_or_else(|| DataFusionError::Internal("expected Int32Array slot".to_string()))?;
        let mut out = Vec::with_capacity(slots.len());
        let len = inv_norms.len();
        for i in 0..slots.len() {
            let s = slots.value(i);
            let val = if s >= 0 && (s as usize) < len {
                inv_norms[s as usize] as f64
            } else {
                0.0
            };
            out.push(val);
        }
        Ok(ColumnarValue::Array(Arc::new(ArrowF64::from(out)) as ArrayRef))
    });
    create_udf(
        name,
        vec![DataType::Int32],
        DataType::Float64,
        Volatility::Immutable,
        func,
    )
}

#[derive(Clone, Debug)]
pub struct ScoredCandidate {
    pub score: f64,
    pub slot: i32,
    pub id: String,
}

impl ScoredCandidate {
    /// Returns true if `a` ranks strictly higher than `b` (`score DESC, id ASC`).
    #[inline]
    pub fn better_than(score_a: f64, id_a: &str, score_b: f64, id_b: &str) -> bool {
        score_a > score_b || (score_a == score_b && id_a < id_b)
    }
}

/// Ordered wrapper so Rust's max-heap acts as a min-heap (worst retained candidate at top).
#[derive(Clone, Debug)]
struct MinHeapItem(ScoredCandidate);

impl PartialEq for MinHeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.0.score == other.0.score && self.0.id == other.0.id
    }
}
impl Eq for MinHeapItem {}
impl PartialOrd for MinHeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for MinHeapItem {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // Reverse order: smaller score (or larger id on tie) compares GREATER so pop() evicts worst.
        other
            .0
            .score
            .total_cmp(&self.0.score)
            .then_with(|| self.0.id.cmp(&other.0.id))
    }
}

/// Maintain bounded per-query Top-K heaps inside Rust during a single pass over Arrow batches.
pub struct PerQueryTopKAccumulator {
    heaps: Vec<std::collections::BinaryHeap<MinHeapItem>>,
    k: usize,
}

impl PerQueryTopKAccumulator {
    pub fn new(query_count: usize, k: usize) -> Self {
        let cap = k.max(1);
        Self {
            heaps: (0..query_count)
                .map(|_| std::collections::BinaryHeap::with_capacity(cap + 1))
                .collect(),
            k: cap,
        }
    }

    #[inline]
    pub fn push(&mut self, query_idx: usize, score: f64, slot: i32, id: &str) {
        let heap = &mut self.heaps[query_idx];
        if heap.len() < self.k {
            heap.push(MinHeapItem(ScoredCandidate {
                score,
                slot,
                id: id.to_string(),
            }));
        } else if let Some(worst) = heap.peek() {
            if ScoredCandidate::better_than(score, id, worst.0.score, &worst.0.id) {
                heap.pop();
                heap.push(MinHeapItem(ScoredCandidate {
                    score,
                    slot,
                    id: id.to_string(),
                }));
            }
        }
    }

    pub fn merge_from(&mut self, other: Self) {
        for (q, mut oheap) in other.heaps.into_iter().enumerate() {
            for item in oheap.drain() {
                self.push(q, item.0.score, item.0.slot, &item.0.id);
            }
        }
    }

    pub fn finish(self) -> Vec<Vec<ScoredCandidate>> {
        self.heaps
            .into_iter()
            .map(|h| {
                let mut v: Vec<ScoredCandidate> = h.into_iter().map(|x| x.0).collect();
                v.sort_by(|a, b| {
                    b.score
                        .total_cmp(&a.score)
                        .then_with(|| a.id.cmp(&b.id))
                });
                v
            })
            .collect()
    }
}
