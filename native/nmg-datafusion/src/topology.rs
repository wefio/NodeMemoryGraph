use std::cmp::Ordering;

use napi::bindgen_prelude::*;
use napi_derive::napi;

const BLOCK_SIZE: usize = 4096;

#[napi(object)]
pub struct TopologyColumnsResult {
    pub rrf2: Float64Array,
    pub topo_b_rank: Float64Array,
    pub topo_b_tidf: Float64Array,
}

struct ColumnSummary {
    rr: Option<Vec<f64>>,
    idf_min: f64,
    idf_span: f64,
    idf_weight: f64,
}

fn standardize_in_place(values: &mut [f64]) {
    let n = values.len();
    if n == 0 {
        return;
    }
    let mut sum = 0.0_f64;
    for &v in values.iter() {
        sum += v;
    }
    let mean = sum / n as f64;
    let mut sq = 0.0_f64;
    for &v in values.iter() {
        let d = v - mean;
        sq += d * d;
    }
    let std = (sq / n.max(1) as f64).sqrt();
    let denom = std.max(1e-6);
    for v in values.iter_mut() {
        *v = (*v - mean) / denom;
    }
}

fn finish_rr(mut sums: Vec<f64>, maxima: &[f64], active: usize) -> Vec<f64> {
    if active == 0 {
        return sums;
    }
    let inv = active as f64;
    for (s, &m) in sums.iter_mut().zip(maxima.iter()) {
        *s = *s / inv + 0.5 * m;
    }
    standardize_in_place(&mut sums);
    sums
}

fn cmp_desc(a: f64, b: f64) -> Ordering {
    if a > b {
        Ordering::Less
    } else if a < b {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

fn analyze_column(col: &[f64]) -> ColumnSummary {
    let n = col.len();
    if n == 0 {
        return ColumnSummary {
            rr: None,
            idf_min: 0.0,
            idf_span: 0.0,
            idf_weight: 0.0,
        };
    }
    let mut min = col[0];
    let mut max = min;
    let mut non_zero = 0_usize;
    for &v in col {
        if v < min {
            min = v;
        }
        if v > max {
            max = v;
        }
        if v != 0.0 {
            non_zero += 1;
        }
    }
    let span = max - min;
    if span.abs() <= 1e-12 {
        return ColumnSummary {
            rr: None,
            idf_min: 0.0,
            idf_span: 0.0,
            idf_weight: 0.0,
        };
    }

    let mut df = 0.0_f64;
    for &v in col {
        df += (v - min) / span;
    }
    let idf_weight = ((n + 1) as f64 / (df + 1.0)).ln();

    let mut rr = vec![0.0_f64; n];
    if min == 0.0 && non_zero * 2 < n {
        let mut order = Vec::with_capacity(non_zero);
        for (i, &v) in col.iter().enumerate() {
            if v > 0.0 {
                order.push(i as u32);
            }
        }
        order.sort_unstable_by(|&a, &b| cmp_desc(col[a as usize], col[b as usize]));
        let mut rank = 1_usize;
        if let Some(&first) = order.first() {
            let mut prev = col[first as usize];
            for (pos, &idx) in order.iter().enumerate() {
                let cur = col[idx as usize];
                if pos > 0 && cur != prev {
                    rank = pos + 1;
                    prev = cur;
                }
                rr[idx as usize] = 1.0 / (60.0 + rank as f64);
            }
        }
        let zero_rr = 1.0 / (60.0 + order.len() as f64 + 1.0);
        for (i, &v) in col.iter().enumerate() {
            if v == 0.0 {
                rr[i] = zero_rr;
            }
        }
    } else {
        let mut order: Vec<u32> = (0..n as u32).collect();
        order.sort_unstable_by(|&a, &b| cmp_desc(col[a as usize], col[b as usize]));
        let mut rank = 1_usize;
        let mut prev = col[order[0] as usize];
        for (pos, &idx) in order.iter().enumerate() {
            let cur = col[idx as usize];
            if pos > 0 && cur != prev {
                rank = pos + 1;
                prev = cur;
            }
            rr[idx as usize] = 1.0 / (60.0 + rank as f64);
        }
    }

    ColumnSummary {
        rr: Some(rr),
        idf_min: min,
        idf_span: span,
        idf_weight,
    }
}

pub fn compute_topology(columns: &mut [Float64Array], prefix_len: usize) -> Result<TopologyColumnsResult> {
    if columns.is_empty() {
        return Ok(TopologyColumnsResult {
            rrf2: Float64Array::new(Vec::new()),
            topo_b_rank: Float64Array::new(Vec::new()),
            topo_b_tidf: Float64Array::new(Vec::new()),
        });
    }
    let n = columns[0].len();
    for col in columns.iter() {
        if col.len() != n {
            return Err(Error::from_reason("topology columns must have equal length"));
        }
    }
    if prefix_len > columns.len() {
        return Err(Error::from_reason("invalid topology prefix length"));
    }

    let slices: Vec<&[f64]> = columns.iter().map(|c| c.as_ref()).collect();
    let summaries: Vec<ColumnSummary> = if n >= 512 && slices.len() > 1 {
        let width = slices
            .len()
            .min(std::thread::available_parallelism().map_or(1, usize::from))
            .clamp(1, 8);
        let chunk = slices.len().div_ceil(width);
        let mut parts = Vec::with_capacity(width);
        std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for group in slices.chunks(chunk) {
                handles.push(scope.spawn(move || group.iter().map(|c| analyze_column(c)).collect::<Vec<_>>()));
            }
            for handle in handles {
                parts.push(handle.join().unwrap());
            }
        });
        parts.into_iter().flatten().collect()
    } else {
        slices.iter().map(|c| analyze_column(c)).collect()
    };

    let mut sums = vec![0.0_f64; n];
    let mut maxima = vec![0.0_f64; n];
    let mut active = 0_usize;
    let mut rrf2: Option<Vec<f64>> = None;

    for (col_idx, summary) in summaries.iter().enumerate() {
        if col_idx == prefix_len {
            rrf2 = Some(finish_rr(sums.clone(), &maxima, active));
        }
        let Some(rr) = summary.rr.as_ref() else {
            continue;
        };
        active += 1;
        for i in 0..n {
            let v = rr[i];
            sums[i] += v;
            if v > maxima[i] {
                maxima[i] = v;
            }
        }
    }
    let topo_b_rank = finish_rr(sums, &maxima, active);
    let rrf2 = rrf2.unwrap_or_else(|| topo_b_rank.clone());

    let mut tidf = vec![0.0_f64; n];
    let mut weight_sq = 0.0_f64;
    let mut active_idf = Vec::with_capacity(summaries.len());
    for (col_idx, summary) in summaries.iter().enumerate() {
        if summary.rr.is_some() {
            active_idf.push((slices[col_idx], summary.idf_min, summary.idf_span, summary.idf_weight));
            weight_sq += summary.idf_weight * summary.idf_weight;
        }
    }
    let norm = weight_sq.sqrt();
    let mut start = 0;
    while start < n {
        let end = (start + BLOCK_SIZE).min(n);
        for &(col, min, span, weight) in &active_idf {
            for i in start..end {
                tidf[i] += weight * ((col[i] - min) / span);
            }
        }
        if norm > 1e-12 {
            for v in &mut tidf[start..end] {
                *v /= norm;
            }
        }
        start = end;
    }
    standardize_in_place(&mut tidf);

    if columns.len() > prefix_len {
        let offsets = &mut columns[prefix_len..];
        if n >= 512 && offsets.len() > 1 {
            std::thread::scope(|scope| {
                for col in offsets.iter_mut() {
                    let s = col.as_mut();
                    scope.spawn(move || standardize_in_place(s));
                }
            });
        } else {
            for col in offsets.iter_mut() {
                standardize_in_place(col.as_mut());
            }
        }
    }

    Ok(TopologyColumnsResult {
        rrf2: Float64Array::new(rrf2),
        topo_b_rank: Float64Array::new(topo_b_rank),
        topo_b_tidf: Float64Array::new(tidf),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analyzes_constant_sparse_and_tied_columns() {
        let a = analyze_column(&[5.0, 5.0, 1.0]);
        let b = analyze_column(&[8.0, 8.0, 8.0]);
        let c = analyze_column(&[0.0, 0.0, 0.0, 0.0, 3.0]);
        assert!(a.rr.is_some());
        assert!(b.rr.is_none());
        assert!(c.rr.is_some());
        let rr_a = a.rr.unwrap();
        assert_eq!(rr_a[0], rr_a[1]);
        assert!(rr_a[0] > rr_a[2]);
        let rr_c = c.rr.unwrap();
        assert!((rr_c[4] - 1.0 / 61.0).abs() < 1e-15);
        assert!((rr_c[0] - 1.0 / 62.0).abs() < 1e-15);
    }
}
