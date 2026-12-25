use std::collections::HashSet;

use datafusion::arrow::array::{
    Array, FixedSizeListArray, Float32Array as ArrowF32, Int32Array as ArrowI32, StringArray,
};

use crate::segment::{RowColumns, SegmentSnapshot};
use crate::vec_ops::dot_f32;

pub const WHITEN_COMPONENTS: usize = 5;
pub const WHITEN_OVERSAMPLE: usize = 5;
pub const WHITEN_MAX_SAMPLES: usize = 4096;
pub const WHITEN_SUBSPACE_ITERS: usize = 2;
pub const WHITEN_MIN_DRIFT_ROWS: usize = 64;
pub const WHITEN_DRIFT_FRACTION: f64 = 0.05;
const JACOBI_MAX_SWEEPS: usize = 40;
const EPS_NORM: f64 = 1e-6;
const EPS_NORM_SQ: f64 = 1e-12;

/// Cached corpus All-but-the-Top PCA whitening basis and per-slot inverse residual norms.
#[derive(Clone, Debug)]
pub struct WhiteningState {
    pub dims: usize,
    pub mu: Vec<f32>,
    pub pcs: Vec<Vec<f32>>,
    pub basis_rows: usize,
    pub mutations_since_fit: usize,
    pub inv_norms: std::sync::Arc<Vec<f32>>,
}

/// Borrowed vector slice referencing either a unified Arrow column or split MRL prefix/tail columns.
#[derive(Clone, Copy)]
enum RowVec<'a> {
    Full(&'a [f32]),
    Split(&'a [f32], &'a [f32]),
}

impl<'a> RowVec<'a> {
    #[inline]
    fn dot_slice(self, other: &[f32]) -> f64 {
        match self {
            RowVec::Full(v) => dot_f32(v, other),
            RowVec::Split(p, t) => {
                let pl = p.len();
                dot_f32(p, &other[..pl]) + dot_f32(t, &other[pl..])
            }
        }
    }

    #[inline]
    fn accum_f64(self, dst: &mut [f64], scale: f64) {
        match self {
            RowVec::Full(v) => {
                for (d, &x) in dst.iter_mut().zip(v.iter()) {
                    *d += scale * (x as f64);
                }
            }
            RowVec::Split(p, t) => {
                let pl = p.len();
                for (d, &x) in dst[..pl].iter_mut().zip(p.iter()) {
                    *d += scale * (x as f64);
                }
                for (d, &x) in dst[pl..].iter_mut().zip(t.iter()) {
                    *d += scale * (x as f64);
                }
            }
        }
    }

    #[inline]
    fn residual_norm_f64(self, mu: &[f32], pcs: &[Vec<f32>], proj: &[f64]) -> f64 {
        let mut res_sq = 0.0_f64;
        match self {
            RowVec::Full(v) => {
                for (d, (&x, &m)) in v.iter().zip(mu.iter()).enumerate() {
                    let mut r = (x as f64) - (m as f64);
                    for (j, u) in pcs.iter().enumerate() {
                        r -= proj[j] * (u[d] as f64);
                    }
                    res_sq += r * r;
                }
            }
            RowVec::Split(p, t) => {
                let pl = p.len();
                for (d, (&x, &m)) in p.iter().zip(mu[..pl].iter()).enumerate() {
                    let mut r = (x as f64) - (m as f64);
                    for (j, u) in pcs.iter().enumerate() {
                        r -= proj[j] * (u[d] as f64);
                    }
                    res_sq += r * r;
                }
                for (i, (&x, &m)) in t.iter().zip(mu[pl..].iter()).enumerate() {
                    let d = pl + i;
                    let mut r = (x as f64) - (m as f64);
                    for (j, u) in pcs.iter().enumerate() {
                        r -= proj[j] * (u[d] as f64);
                    }
                    res_sq += r * r;
                }
            }
        }
        res_sq.sqrt()
    }
}

#[derive(Clone, Copy)]
struct AliveRow<'a> {
    slot: usize,
    vec: RowVec<'a>,
}

fn collect_alive_rows<'a>(
    snapshot: &'a SegmentSnapshot,
    live_guard: &HashSet<String>,
) -> Vec<AliveRow<'a>> {
    let mut out = Vec::with_capacity(snapshot.total_rows);
    visit_alive_rows(snapshot, live_guard, |_, row| out.push(row));
    out
}

struct BatchRows<'a> {
    slots: &'a ArrowI32,
    ids: &'a StringArray,
    first: &'a [f32],
    width: usize,
    tail: Option<(&'a [f32], usize)>,
}

impl<'a> BatchRows<'a> {
    fn row(&self, i: usize) -> RowVec<'a> {
        let first = &self.first[i * self.width..(i + 1) * self.width];
        match self.tail {
            Some((tail, d)) => RowVec::Split(first, &tail[i * d..(i + 1) * d]),
            None => RowVec::Full(first),
        }
    }
}

fn batches(snapshot: &SegmentSnapshot) -> impl Iterator<Item = BatchRows<'_>> {
    let width = snapshot
        .mrl_prefix_dim
        .filter(|&p| p > 0 && p < snapshot.dims)
        .unwrap_or(snapshot.dims);
    snapshot
        .partitions
        .iter()
        .flat_map(|p| p.batches.iter())
        .filter(|b| b.num_rows() > 0)
        .map(move |batch| {
            let values = |i: usize, d: usize| {
                let list = batch
                    .column(i)
                    .as_any()
                    .downcast_ref::<FixedSizeListArray>()
                    .unwrap();
                let arr = list.values().as_any().downcast_ref::<ArrowF32>().unwrap();
                &arr.values()[list.offset() * d..]
            };
            let tail = snapshot.dims - width;
            BatchRows {
                slots: batch.column(0).as_any().downcast_ref().unwrap(),
                ids: batch.column(1).as_any().downcast_ref().unwrap(),
                first: values(7, width),
                width,
                tail: (tail > 0).then(|| (values(8, tail), tail)),
            }
        })
}

fn visible(
    snapshot: &SegmentSnapshot,
    guard: &HashSet<String>,
    slot: usize,
    batch: &BatchRows<'_>,
    i: usize,
) -> bool {
    if snapshot.delete_bitset.deleted_count() > 0 && snapshot.delete_bitset.is_deleted(slot) {
        return false;
    }
    if snapshot.forget_fence.is_empty() && guard.is_empty() {
        return true;
    }
    let id = batch.ids.value(i);
    !snapshot.forget_fence.contains(id) && !guard.contains(id)
}

fn visit_alive_rows<'a>(
    snapshot: &'a SegmentSnapshot,
    live_guard: &HashSet<String>,
    mut visit: impl FnMut(&str, AliveRow<'a>),
) {
    for batch in batches(snapshot) {
        for i in 0..batch.slots.len() {
            let Ok(slot) = usize::try_from(batch.slots.value(i)) else {
                continue;
            };
            if visible(snapshot, live_guard, slot, &batch, i) {
                visit(
                    batch.ids.value(i),
                    AliveRow {
                        slot,
                        vec: batch.row(i),
                    },
                );
            }
        }
    }
}

// Match the distinct f64 reductions in the JS bridge and Rocchio paths.
// Slot numbers survive compaction. Copy only the final page when appending a delta.
const PAGE: usize = 4096;
#[derive(Clone, Copy, Debug)]
struct Scales {
    bridge: f64,
    rocchio: f64,
}

#[derive(Clone, Debug, Default)]
pub struct FeedbackNorms(std::sync::Arc<Vec<std::sync::Arc<Vec<Scales>>>>);

impl FeedbackNorms {
    pub fn append(&mut self, vectors: &[f32], dims: usize, prefix: Option<usize>) {
        use std::sync::Arc;
        let pages = Arc::make_mut(&mut self.0);
        for x in vectors.chunks_exact(dims) {
            if pages.last().is_none_or(|p| p.len() == PAGE) {
                pages.push(Arc::new(Vec::new()));
            }
            let row = match prefix {
                Some(p) => RowVec::Split(&x[..p], &x[p..]),
                None => RowVec::Full(x),
            };
            let norm = x.iter().map(|&v| f64::from(v).powi(2)).sum::<f64>().sqrt();
            Arc::make_mut(pages.last_mut().unwrap()).push(Scales {
                bridge: 1.0 / row.dot_row(row).sqrt(),
                rocchio: if norm > 1e-12 { 1.0 / norm } else { 0.0 },
            });
        }
    }

    pub fn resident_bytes(&self, seen: &mut HashSet<usize>) -> usize {
        self.0
            .iter()
            .filter(|page| seen.insert(std::sync::Arc::as_ptr(page) as usize))
            .map(|page| page.capacity() * size_of::<Scales>())
            .sum()
    }

    fn get(&self, slot: usize) -> Scales {
        self.0[slot / PAGE][slot % PAGE]
    }
}

fn normalized_dot(row: RowVec<'_>, scale: f64, query: &[f32]) -> f64 {
    let (a, b) = match row {
        RowVec::Full(v) => (v, &[][..]),
        RowVec::Split(a, b) => (a, b),
    };
    a.iter()
        .chain(b)
        .zip(query)
        .map(|(&x, &y)| f64::from((f64::from(x) * scale) as f32) * f64::from(y))
        .sum()
}

pub(crate) fn score_normalized(
    snapshot: &SegmentSnapshot,
    wanted: &std::collections::HashMap<&str, Vec<usize>>,
    query: &[f32],
    out: &mut [f64],
) {
    let guard = snapshot.live_forget_fence.read().unwrap();
    visit_alive_rows(snapshot, &guard, |id, row| {
        if let Some(positions) = wanted.get(id) {
            let score = normalized_dot(
                row.vec,
                snapshot.feedback_norms.get(row.slot).rocchio,
                query,
            );
            for &i in positions {
                out[i] = score;
            }
        }
    });
}

// Cache physical addresses only. Every operation holds a fresh live fence read guard.
fn lookup_rows<'a>(
    snapshot: &'a SegmentSnapshot,
    guard: &'a HashSet<String>,
) -> impl Fn(i32) -> Option<RowVec<'a>> + Sync + 'a {
    let views: Vec<_> = batches(snapshot).collect();
    let locations = snapshot.feedback_locations.get_or_init(|| {
        let mut index = vec![[u32::MAX, 0]; snapshot.total_rows];
        for (b, view) in views.iter().enumerate() {
            for i in 0..view.slots.len() {
                let s = view.slots.value(i);
                if s >= 0 {
                    index[s as usize] = [b as u32, i as u32];
                }
            }
        }
        index
    });
    move |slot| {
        let slot = slot as usize;
        let &[b, i] = locations.get(slot)?;
        let view = views.get(b as usize)?;
        visible(snapshot, guard, slot, view, i as usize).then(|| view.row(i as usize))
    }
}

fn workers(snapshot: &SegmentSnapshot, n: usize) -> usize {
    if n.saturating_mul(snapshot.dims) < 1 << 20 {
        return 1;
    }
    snapshot
        .partitions
        .len()
        .min(std::thread::available_parallelism().map_or(1, usize::from))
        .clamp(1, 8)
}

// Disjoint output ranges preserve the input order and each dot product's reduction order.
fn parallel_rows(
    out: &mut [f64],
    extra: &mut [f64],
    width: usize,
    f: impl Fn(usize) -> Option<(f64, f64)> + Sync,
) -> bool {
    let run = |start: usize, dst: &mut [f64], second: &mut [f64]| {
        for (i, x) in dst.iter_mut().enumerate() {
            let Some((v, w)) = f(start + i) else {
                return false;
            };
            *x = v;
            if !second.is_empty() {
                second[i] = w;
            }
        }
        true
    };
    if width == 1 || out.is_empty() {
        return run(0, out, extra);
    }
    let chunk = out.len().div_ceil(width);
    std::thread::scope(|scope| {
        let mut rest = extra;
        let mut jobs = Vec::new();
        for (j, dst) in out.chunks_mut(chunk).enumerate() {
            let (second, next) = rest.split_at_mut(rest.len().min(dst.len()));
            rest = next;
            let run = &run;
            jobs.push(scope.spawn(move || run(j * chunk, dst, second)));
        }
        jobs.into_iter().all(|job| job.join().unwrap())
    })
}

pub(crate) fn score_slots(snapshot: &SegmentSnapshot, slots: &[i32], query: &[f32]) -> Vec<f64> {
    let guard = snapshot.live_forget_fence.read().unwrap();
    let lookup = lookup_rows(snapshot, &guard);
    let mut out = vec![f64::NAN; slots.len()];
    parallel_rows(&mut out, &mut [], workers(snapshot, slots.len()), |i| {
        let s = slots[i];
        Some((
            lookup(s).map_or(f64::NAN, |row| {
                normalized_dot(row, snapshot.feedback_norms.get(s as usize).rocchio, query)
            }),
            0.,
        ))
    });
    out
}

pub(crate) fn feedback_mean(
    snapshot: &SegmentSnapshot,
    slots: &[i32],
    next: &[i32],
    threshold: f64,
    bits: &mut [u8],
) -> Option<Vec<f64>> {
    let guard = snapshot.live_forget_fence.read().unwrap();
    let rows = lookup_rows(snapshot, &guard);
    let lookup = |slot: i32| {
        let row = rows(slot)?;
        let scale = snapshot.feedback_norms.get(slot as usize).bridge;
        scale.is_finite().then_some((row, scale))
    };
    let mut mean = vec![0.; snapshot.dims];
    bits.fill(0);
    // Keep the mean in candidate order. Adjacent-row comparisons are independent.
    let adjacency = |start: usize, bytes: &mut [u8]| {
        for (j, byte) in bytes.iter_mut().enumerate() {
            let first = start + 8 * j;
            for i in first..(first + 8).min(slots.len()) {
                if next[i] < 0 {
                    continue;
                }
                let (row, scale) = lookup(slots[i])?;
                let (other, g) = lookup(slots[next[i] as usize])?;
                if row.dot_row(other) * scale * g >= threshold {
                    *byte |= 1 << (i % 8);
                }
            }
        }
        Some(())
    };
    let width = workers(snapshot, slots.len());
    std::thread::scope(|scope| {
        let mut jobs = Vec::new();
        if width == 1 {
            adjacency(0, bits)?;
        } else {
            let size = bits.len().div_ceil(width - 1).max(1);
            for (j, bytes) in bits.chunks_mut(size).enumerate() {
                let adjacency = &adjacency;
                jobs.push(scope.spawn(move || adjacency(j * size * 8, bytes)));
            }
        }
        for &slot in slots {
            let (row, scale) = lookup(slot)?;
            row.accum_f64(&mut mean, scale);
        }
        for job in jobs {
            job.join().unwrap()?;
        }
        Some(())
    })?;
    for x in &mut mean {
        *x /= slots.len() as f64;
    }
    Some(mean)
}

pub(crate) fn feedback_max(
    snapshot: &SegmentSnapshot,
    slots: &[i32],
    queries: &[f32],
    offsets: &[f64],
    sessions: &[u32],
    out: &mut [f64],
    rocchio: Option<&[f32]>,
) -> bool {
    let guard = snapshot.live_forget_fence.read().unwrap();
    let lookup = lookup_rows(snapshot, &guard);
    let (best, feedback) = out.split_at_mut(slots.len());
    parallel_rows(best, feedback, workers(snapshot, slots.len()), |i| {
        let slot = slots[i];
        let row = lookup(slot)?;
        let scales = snapshot.feedback_norms.get(slot as usize);
        if !scales.bridge.is_finite() {
            return None;
        }
        let mut best = f64::NEG_INFINITY;
        for (j, q) in queries.chunks_exact(snapshot.dims).enumerate() {
            if !sessions.is_empty()
                && sessions[j] != 0
                && sessions[j] == sessions[offsets.len() + i]
            {
                continue;
            }
            let product = match row {
                RowVec::Full(a) => bridge_dot(a, q),
                RowVec::Split(a, b) => bridge_dot(a, &q[..a.len()]) + bridge_dot(b, &q[a.len()..]),
            };
            let score = product * scales.bridge - offsets[j];
            if score.is_nan() {
                best = score;
                break;
            }
            best = best.max(score);
        }
        Some((
            best,
            rocchio.map_or(0., |q| normalized_dot(row, scales.rocchio, q)),
        ))
    })
}

// Four independent double accumulators mirror the bridge's dot1Js.
fn bridge_dot(a: &[f32], b: &[f32]) -> f64 {
    let (mut x, mut y, mut z, mut w) = (0., 0., 0., 0.);
    let end = a.len() / 4 * 4;
    for (l, r) in a.chunks_exact(4).zip(b.chunks_exact(4)) {
        x += f64::from(l[0]) * f64::from(r[0]);
        y += f64::from(l[1]) * f64::from(r[1]);
        z += f64::from(l[2]) * f64::from(r[2]);
        w += f64::from(l[3]) * f64::from(r[3]);
    }
    for i in end..a.len() {
        x += f64::from(a[i]) * f64::from(b[i]);
    }
    (x + y) + (z + w)
}

impl RowVec<'_> {
    fn dot_row(self, other: Self) -> f64 {
        match (self, other) {
            (Self::Full(a), Self::Full(b)) => bridge_dot(a, b),
            (Self::Split(a, b), Self::Split(c, d)) => bridge_dot(a, c) + bridge_dot(b, d),
            _ => unreachable!("one vector layout per snapshot"),
        }
    }
}

fn deterministic_stride_sample<'a>(rows: &[AliveRow<'a>], max_samples: usize) -> Vec<RowVec<'a>> {
    let n = rows.len();
    if n <= max_samples {
        return rows.iter().map(|r| r.vec).collect();
    }
    let mut sample = Vec::with_capacity(max_samples);
    for i in 0..max_samples {
        let idx = (i as u128 * n as u128 / max_samples as u128) as usize;
        sample.push(rows[idx].vec);
    }
    sample
}

fn normalize_f32(src: &[f64]) -> Option<Vec<f32>> {
    let norm_sq: f64 = src.iter().map(|&x| x * x).sum();
    if norm_sq < EPS_NORM_SQ {
        return None;
    }
    let inv = 1.0 / norm_sq.sqrt();
    Some(src.iter().map(|&x| (x * inv) as f32).collect())
}

#[cfg(test)]
fn normalize_vec_f32(src: &[f32]) -> Option<Vec<f32>> {
    let norm_sq: f64 = src.iter().map(|&x| (x as f64) * (x as f64)).sum();
    if norm_sq < EPS_NORM_SQ {
        return None;
    }
    let inv = 1.0 / norm_sq.sqrt();
    Some(src.iter().map(|&x| (x as f64 * inv) as f32).collect())
}

/// Deterministic modified Gram-Schmidt orthonormalization producing up to `q.len()` unit f32 columns.
fn orthonormalize_columns(cols: &[Vec<f64>], dims: usize) -> Vec<Vec<f32>> {
    let mut basis: Vec<Vec<f64>> = Vec::with_capacity(cols.len());
    let mut work = vec![0.0_f64; dims];
    for c in cols {
        work.copy_from_slice(c);
        for prev in &basis {
            let proj: f64 = work.iter().zip(prev.iter()).map(|(&a, &b)| a * b).sum();
            for (w, &p) in work.iter_mut().zip(prev.iter()) {
                *w -= proj * p;
            }
        }
        // Re-orthogonalize once to keep columns numerically tight.
        for prev in &basis {
            let proj: f64 = work.iter().zip(prev.iter()).map(|(&a, &b)| a * b).sum();
            for (w, &p) in work.iter_mut().zip(prev.iter()) {
                *w -= proj * p;
            }
        }
        let norm_sq: f64 = work.iter().map(|&x| x * x).sum();
        if norm_sq >= EPS_NORM_SQ {
            let inv = 1.0 / norm_sq.sqrt();
            basis.push(work.iter().map(|&x| x * inv).collect());
        }
    }
    basis
        .into_iter()
        .map(|col| col.into_iter().map(|x| x as f32).collect())
        .collect()
}

/// Compute `Y = (X_c^T X_c) Q` without ever materializing an `N x dims` centered matrix.
fn apply_cov_to_basis(
    samples: &[RowVec<'_>],
    mu: &[f32],
    q: &[Vec<f32>],
    dims: usize,
) -> Vec<Vec<f64>> {
    let k = q.len();
    let mu_dots: Vec<f64> = q.iter().map(|col| dot_f32(mu, col)).collect();
    let mut y: Vec<Vec<f64>> = (0..k).map(|_| vec![0.0_f64; dims]).collect();
    let mut proj = vec![0.0_f64; k];
    let mut proj_sum = vec![0.0_f64; k];

    for &vec in samples {
        for j in 0..k {
            let p = vec.dot_slice(&q[j]) - mu_dots[j];
            proj[j] = p;
            proj_sum[j] += p;
        }
        for j in 0..k {
            let pj = proj[j];
            if pj != 0.0 {
                vec.accum_f64(&mut y[j], pj);
            }
        }
    }
    // Subtract `mu * sum_i ((v_i - mu) . q_j)` once at the end.
    for j in 0..k {
        let s = proj_sum[j];
        if s != 0.0 {
            for (dst, &m) in y[j].iter_mut().zip(mu.iter()) {
                *dst -= s * (m as f64);
            }
        }
    }
    y
}

/// Deterministic symmetric Jacobi eigendecomposition for a tiny `k x k` matrix.
/// Returns `(eigenvalues, eigenvectors)` sorted descending by eigenvalue.
fn jacobi_eigen_symmetric(mut a: Vec<f64>, k: usize) -> (Vec<f64>, Vec<Vec<f64>>) {
    let mut v = vec![0.0_f64; k * k];
    for i in 0..k {
        v[i * k + i] = 1.0;
    }
    for _ in 0..JACOBI_MAX_SWEEPS {
        let mut max_off = 0.0_f64;
        for p in 0..k {
            for q in (p + 1)..k {
                let apq = a[p * k + q];
                let abs_apq = apq.abs();
                if abs_apq > max_off {
                    max_off = abs_apq;
                }
                if abs_apq < 1e-14 {
                    continue;
                }
                let app = a[p * k + p];
                let aqq = a[q * k + q];
                let tau = (aqq - app) / (2.0 * apq);
                let t = if tau >= 0.0 {
                    1.0 / (tau + (1.0 + tau * tau).sqrt())
                } else {
                    -1.0 / (-tau + (1.0 + tau * tau).sqrt())
                };
                let c = 1.0 / (1.0 + t * t).sqrt();
                let s = t * c;
                a[p * k + p] = app - t * apq;
                a[q * k + q] = aqq + t * apq;
                a[p * k + q] = 0.0;
                a[q * k + p] = 0.0;
                for r in 0..k {
                    if r == p || r == q {
                        continue;
                    }
                    let arp = a[r * k + p];
                    let arq = a[r * k + q];
                    a[r * k + p] = c * arp - s * arq;
                    a[p * k + r] = a[r * k + p];
                    a[r * k + q] = s * arp + c * arq;
                    a[q * k + r] = a[r * k + q];
                }
                for r in 0..k {
                    let vrp = v[r * k + p];
                    let vrq = v[r * k + q];
                    v[r * k + p] = c * vrp - s * vrq;
                    v[r * k + q] = s * vrp + c * vrq;
                }
            }
        }
        if max_off < 1e-12 {
            break;
        }
    }
    let mut order: Vec<usize> = (0..k).collect();
    order.sort_by(|&i, &j| {
        a[j * k + j]
            .total_cmp(&a[i * k + i])
            .then_with(|| i.cmp(&j))
    });
    let evals: Vec<f64> = order.iter().map(|&idx| a[idx * k + idx]).collect();
    let evecs: Vec<Vec<f64>> = order
        .iter()
        .map(|&col| (0..k).map(|row| v[row * k + col]).collect())
        .collect();
    (evals, evecs)
}

fn fit_basis_from_samples(samples: &[RowVec<'_>], dims: usize) -> (Vec<f32>, Vec<Vec<f32>>) {
    let m = samples.len();
    let mut mu_acc = vec![0.0_f64; dims];
    for &vec in samples {
        vec.accum_f64(&mut mu_acc, 1.0);
    }
    let inv_m = 1.0 / (m as f64);
    let mu: Vec<f32> = mu_acc.into_iter().map(|x| (x * inv_m) as f32).collect();

    let r = WHITEN_COMPONENTS.min(m - 1).min(dims);
    let k = (WHITEN_COMPONENTS + WHITEN_OVERSAMPLE).min(m - 1).min(dims);
    if r == 0 || k == 0 {
        return (mu, vec![]);
    }

    // Deterministic sinusoidal initial sketch Q0 (dims x k), orthonormalized.
    let init_cols: Vec<Vec<f64>> = (0..k)
        .map(|c| {
            (0..dims)
                .map(|d| ((d + 1) as f64 * (c + 1) as f64 * 1.618_033_9).sin())
                .collect()
        })
        .collect();
    let mut q = orthonormalize_columns(&init_cols, dims);

    // 2-pass randomized block subspace iteration: Q <- orth((X_c^T X_c) Q).
    for _ in 0..WHITEN_SUBSPACE_ITERS {
        let y = apply_cov_to_basis(samples, &mu, &q, dims);
        let next_q = orthonormalize_columns(&y, dims);
        if next_q.is_empty() {
            return (mu, vec![]);
        }
        q = next_q;
    }

    // Single pass to form the tiny k x k projected covariance B = Q^T (X_c^T X_c) Q.
    let bk = q.len();
    let mu_dots: Vec<f64> = q.iter().map(|col| dot_f32(&mu, col)).collect();
    let mut b = vec![0.0_f64; bk * bk];
    let mut z = vec![0.0_f64; bk];
    for &vec in samples {
        for j in 0..bk {
            z[j] = vec.dot_slice(&q[j]) - mu_dots[j];
        }
        for i in 0..bk {
            let zi = z[i];
            for j in i..bk {
                b[i * bk + j] += zi * z[j];
            }
        }
    }
    for i in 0..bk {
        for j in 0..i {
            b[i * bk + j] = b[j * bk + i];
        }
    }

    let (evals, evecs) = jacobi_eigen_symmetric(b, bk);
    let mut pcs = Vec::with_capacity(r.min(bk));
    let mut lifted = vec![0.0_f64; dims];
    for c in 0..r.min(bk) {
        if evals[c] <= EPS_NORM_SQ {
            break;
        }
        lifted.fill(0.0);
        let ev = &evecs[c];
        for j in 0..bk {
            let w = ev[j];
            for (dst, &qv) in lifted.iter_mut().zip(q[j].iter()) {
                *dst += w * (qv as f64);
            }
        }
        if let Some(u) = normalize_f32(&lifted) {
            pcs.push(u);
        }
    }
    (mu, pcs)
}

#[inline]
fn compute_row_inv_norm(vec: RowVec<'_>, mu: &[f32], pcs: &[Vec<f32>], mu_pc_dots: &[f64]) -> f32 {
    let mut proj = [0.0_f64; WHITEN_COMPONENTS];
    let n_pcs = pcs.len().min(WHITEN_COMPONENTS);
    for j in 0..n_pcs {
        proj[j] = vec.dot_slice(&pcs[j]) - mu_pc_dots[j];
    }
    let res = vec.residual_norm_f64(mu, &pcs[..n_pcs], &proj[..n_pcs]);
    if res > EPS_NORM {
        (1.0 / res) as f32
    } else {
        0.0
    }
}

/// Fit corpus PCA whitening state directly from a `SegmentSnapshot`.
/// Returns `None` when `dims <= 5` or `alive.len() <= 6` (rank <= 5 after centering collapses to 0/0).
pub fn fit_whitening_state(snapshot: &SegmentSnapshot) -> Option<WhiteningState> {
    if snapshot.dims <= WHITEN_COMPONENTS {
        return None;
    }
    let live_guard = snapshot.live_forget_fence.read().unwrap();
    let alive = collect_alive_rows(snapshot, &live_guard);
    drop(live_guard);
    if alive.len() <= WHITEN_COMPONENTS + 1 {
        return None;
    }
    let samples = deterministic_stride_sample(&alive, WHITEN_MAX_SAMPLES);
    let (mu, pcs) = fit_basis_from_samples(&samples, snapshot.dims);
    let mu_pc_dots: Vec<f64> = pcs.iter().map(|u| dot_f32(&mu, u)).collect();
    let mut inv_norms = vec![0.0_f32; snapshot.total_rows];
    for row in &alive {
        if row.slot < inv_norms.len() {
            inv_norms[row.slot] = compute_row_inv_norm(row.vec, &mu, &pcs, &mu_pc_dots);
        }
    }
    Some(WhiteningState {
        dims: snapshot.dims,
        mu,
        pcs,
        basis_rows: alive.len(),
        mutations_since_fit: 0,
        inv_norms: std::sync::Arc::new(inv_norms),
    })
}

/// Return true when accumulated mutations exceed the lazy refit drift threshold.
pub fn should_refit(state: &WhiteningState, next_mutations: usize) -> bool {
    if state.basis_rows < WHITEN_MIN_DRIFT_ROWS {
        return next_mutations >= 1;
    }
    let threshold =
        WHITEN_MIN_DRIFT_ROWS.max((state.basis_rows as f64 * WHITEN_DRIFT_FRACTION) as usize);
    next_mutations >= threshold
}

/// Incrementally extend `inv_norms` for newly appended delta rows without refitting PCA.
pub fn update_inv_norms_for_delta(
    state: &WhiteningState,
    new_total_rows: usize,
    start_slot: usize,
    cols: &RowColumns,
    added_mutations: usize,
) -> WhiteningState {
    let dims = state.dims;
    let mu_pc_dots: Vec<f64> = state.pcs.iter().map(|u| dot_f32(&state.mu, u)).collect();
    let mut next_inv = (*state.inv_norms).clone();
    if next_inv.len() < new_total_rows {
        next_inv.resize(new_total_rows, 0.0_f32);
    }
    let n = cols.ids.len();
    for i in 0..n {
        let slot = start_slot + i;
        if slot < next_inv.len() {
            let v = &cols.vectors[i * dims..(i + 1) * dims];
            next_inv[slot] =
                compute_row_inv_norm(RowVec::Full(v), &state.mu, &state.pcs, &mu_pc_dots);
        }
    }
    WhiteningState {
        dims,
        mu: state.mu.clone(),
        pcs: state.pcs.clone(),
        basis_rows: state.basis_rows,
        mutations_since_fit: state.mutations_since_fit + added_mutations,
        inv_norms: std::sync::Arc::new(next_inv),
    }
}

/// Project and unit-normalize a query vector using the cached whitening basis.
/// Returns `(q_white, dot(q_white, mu))` so callers can evaluate:
/// `dot(q_white, whiten(v_i)) == (dot(q_white, v_i) - dot(q_white, mu)) * inv_norms[slot_i]`.
pub fn whiten_query(q_unit: &[f32], state: &WhiteningState) -> Option<(Vec<f32>, f64)> {
    if q_unit.len() != state.dims || state.dims <= WHITEN_COMPONENTS {
        return None;
    }
    let mut centered: Vec<f64> = q_unit
        .iter()
        .zip(state.mu.iter())
        .map(|(&q, &m)| (q as f64) - (m as f64))
        .collect();
    for _ in 0..2 {
        for u in &state.pcs {
            let p: f64 = centered
                .iter()
                .zip(u.iter())
                .map(|(&c, &uv)| c * (uv as f64))
                .sum();
            for (c, &uv) in centered.iter_mut().zip(u.iter()) {
                *c -= p * (uv as f64);
            }
        }
    }
    let q_white = normalize_f32(&centered)?;
    let q_white_dot_mu = dot_f32(&q_white, &state.mu);
    Some((q_white, q_white_dot_mu))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_vectors(n: usize, dims: usize) -> Vec<Vec<f32>> {
        let mut out = Vec::with_capacity(n);
        for i in 0..n {
            let mut v = vec![0.0_f32; dims];
            let s1 = ((i as f64) * 0.13).sin();
            let s2 = ((i as f64) * 0.37).cos();
            let s3 = ((i as f64) * 0.71).sin();
            for d in 0..dims {
                let noise = (((i * 31 + d * 17) as f64) * 0.618).sin() * 0.2;
                let spike = if d == 0 {
                    4.0 * s1 + 1.5
                } else if d == 1 {
                    3.0 * s2 - 0.8
                } else if d == 2 {
                    2.5 * s3 + 0.5
                } else if d == 3 {
                    2.0 * (s1 * s2)
                } else if d == 4 {
                    1.8 * (s2 - s3)
                } else {
                    0.0
                };
                v[d] = (spike + noise) as f32;
            }
            let unit = normalize_vec_f32(&v).unwrap();
            out.push(unit);
        }
        out
    }

    fn direct_whiten(v: &[f32], mu: &[f32], pcs: &[Vec<f32>]) -> Vec<f32> {
        let mut out: Vec<f32> = v.iter().zip(mu.iter()).map(|(&x, &m)| x - m).collect();
        for u in pcs {
            let p = dot_f32(&out, u);
            for (c, &uv) in out.iter_mut().zip(u.iter()) {
                *c -= (p as f32) * uv;
            }
        }
        normalize_vec_f32(&out).unwrap_or_else(|| vec![0.0; v.len()])
    }

    #[test]
    fn algebraic_identity_matches_direct_whitening() {
        let dims = 32;
        let vecs = synthetic_vectors(200, dims);
        let refs: Vec<RowVec<'_>> = vecs.iter().map(|v| RowVec::Full(v.as_slice())).collect();
        let (mu, pcs) = fit_basis_from_samples(&refs, dims);
        assert_eq!(pcs.len(), WHITEN_COMPONENTS);

        // Check orthonormality of learned PCs.
        for i in 0..pcs.len() {
            for j in 0..pcs.len() {
                let d = dot_f32(&pcs[i], &pcs[j]);
                let expected = if i == j { 1.0 } else { 0.0 };
                assert!((d - expected).abs() < 1e-4, "pc[{i}].pc[{j}] = {d}");
            }
        }

        let mu_pc_dots: Vec<f64> = pcs.iter().map(|u| dot_f32(&mu, u)).collect();
        let inv_norms: Vec<f32> = refs
            .iter()
            .map(|&r| compute_row_inv_norm(r, &mu, &pcs, &mu_pc_dots))
            .collect();
        let state = WhiteningState {
            dims,
            mu: mu.clone(),
            pcs: pcs.clone(),
            basis_rows: vecs.len(),
            mutations_since_fit: 0,
            inv_norms: std::sync::Arc::new(inv_norms.clone()),
        };

        let q = &vecs[0];
        let (q_white, q_white_dot_mu) = whiten_query(q, &state).unwrap();
        let q_white_direct = direct_whiten(q, &mu, &pcs);
        for (i, v) in vecs.iter().enumerate() {
            let direct = dot_f32(&q_white_direct, &direct_whiten(v, &mu, &pcs));
            let fast = (dot_f32(&q_white, v) - q_white_dot_mu) * (inv_norms[i] as f64);
            assert!(
                (direct - fast).abs() < 1e-4,
                "row {i}: direct={direct}, fast={fast}"
            );
        }
    }
}
