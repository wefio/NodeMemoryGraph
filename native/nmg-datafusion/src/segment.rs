use std::cmp::Ordering;
use std::collections::HashSet;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use async_trait::async_trait;
use datafusion::arrow::array::{
    Array, ArrayRef, BooleanArray, FixedSizeListArray, Float32Array as ArrowF32,
    Float64Array as ArrowF64, Int32Array as ArrowI32, Int64Array as ArrowI64, StringArray,
};
use datafusion::arrow::compute::{concat_batches, filter_record_batch, SortOptions};
use datafusion::arrow::datatypes::{DataType, Field, Schema, SchemaRef};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::catalog::{Session, TableProvider};
use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::common::{DataFusionError, Result as DFResult};
use datafusion::datasource::TableType;
use datafusion::execution::{SendableRecordBatchStream, TaskContext};
use datafusion::physical_expr::expressions::Column;
use datafusion::physical_expr::{
    EquivalenceProperties, Partitioning, PhysicalExpr, PhysicalSortExpr,
};
use datafusion::physical_plan::execution_plan::{Boundedness, EmissionType};
use datafusion::physical_plan::{
    DisplayAs, DisplayFormatType, ExecutionPlan, PlanProperties, RecordBatchStream,
};
use datafusion::prelude::Expr;
use futures::Stream;

use crate::runtime::CancelToken;

pub const DEFAULT_BATCH_SIZE: usize = 8192;
pub const COMPACT_TOMBSTONE_THRESHOLD: f64 = 0.15;

/// Deterministic session hash matching across Sealed and Growing segments.
#[inline]
pub fn hash_session_partition(session_id: &str, partition_count: usize) -> usize {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    session_id.hash(&mut h);
    (h.finish() as usize) % partition_count.max(1)
}

/// Immutable, copy-on-write tombstone bitset indexed by global row slot.
#[derive(Clone, Debug)]
pub struct DeleteBitset {
    bits: Arc<Vec<u64>>,
    len: usize,
    deleted_count: usize,
}

impl DeleteBitset {
    pub fn empty(len: usize) -> Self {
        let words = (len + 63) / 64;
        Self {
            bits: Arc::new(vec![0_u64; words]),
            len,
            deleted_count: 0,
        }
    }

    pub fn grow_to(&self, new_len: usize) -> Self {
        if new_len <= self.len {
            return self.clone();
        }
        let words = (new_len + 63) / 64;
        let mut next = Vec::with_capacity(words);
        next.extend_from_slice(&self.bits);
        next.resize(words, 0_u64);
        Self {
            bits: Arc::new(next),
            len: new_len,
            deleted_count: self.deleted_count,
        }
    }

    pub fn with_deleted(&self, slots: &[usize]) -> Self {
        let mut next = (*self.bits).clone();
        let mut count = self.deleted_count;
        for &slot in slots {
            if slot < self.len {
                let word = slot / 64;
                let mask = 1_u64 << (slot % 64);
                if next[word] & mask == 0 {
                    next[word] |= mask;
                    count += 1;
                }
            }
        }
        Self {
            bits: Arc::new(next),
            len: self.len,
            deleted_count: count,
        }
    }

    #[inline]
    pub fn is_deleted(&self, slot: usize) -> bool {
        if slot >= self.len {
            return false;
        }
        (self.bits[slot / 64] & (1_u64 << (slot % 64))) != 0
    }

    pub fn deleted_count(&self) -> usize {
        self.deleted_count
    }

    pub fn len(&self) -> usize {
        self.len
    }
}

/// Build the Arrow schema based strictly on `dims` and optional `mrl_prefix_dim`
/// (never any model name).
pub fn build_segment_schema(dims: usize, mrl_prefix_dim: Option<usize>) -> SchemaRef {
    let mut fields = vec![
        Field::new("slot", DataType::Int32, false),
        Field::new("id", DataType::Utf8, false),
        Field::new("session_id", DataType::Utf8, false),
        Field::new("turn_ord", DataType::Int32, false),
        Field::new("ts_ms", DataType::Int64, false),
        Field::new("speaker", DataType::Utf8, false),
        Field::new("lex", DataType::Float64, false),
    ];
    match mrl_prefix_dim {
        Some(p) if p > 0 && p < dims => {
            let tail = dims - p;
            fields.push(Field::new(
                "vec_p",
                DataType::FixedSizeList(
                    Arc::new(Field::new("item", DataType::Float32, false)),
                    p as i32,
                ),
                false,
            ));
            fields.push(Field::new(
                "vec_t",
                DataType::FixedSizeList(
                    Arc::new(Field::new("item", DataType::Float32, false)),
                    tail as i32,
                ),
                false,
            ));
        }
        _ => {
            fields.push(Field::new(
                "vec",
                DataType::FixedSizeList(
                    Arc::new(Field::new("item", DataType::Float32, false)),
                    dims as i32,
                ),
                false,
            ));
        }
    }
    Arc::new(Schema::new(fields))
}

/// Raw columnar input row payload passed from JS/SQLite loader.
pub struct RowColumns {
    pub slots: Vec<i32>,
    pub ids: Vec<String>,
    pub session_ids: Vec<String>,
    pub turn_ords: Vec<i32>,
    pub ts_ms: Vec<i64>,
    pub speakers: Vec<String>,
    pub lex: Vec<f64>,
    pub vectors: Vec<f32>, // flat rows * dims
}

/// Compare two rows by canonical key `(session_id ASC, turn_ord ASC, id ASC)`.
#[inline]
fn cmp_row_keys(
    s1: &str,
    t1: i32,
    i1: &str,
    s2: &str,
    t2: i32,
    i2: &str,
) -> Ordering {
    s1.cmp(s2)
        .then_with(|| t1.cmp(&t2))
        .then_with(|| i1.cmp(i2))
}

/// Build sorted RecordBatches for a single partition from row indices.
pub fn build_sorted_batches(
    schema: &SchemaRef,
    cols: &RowColumns,
    mut indices: Vec<usize>,
    dims: usize,
    mrl_prefix_dim: Option<usize>,
    batch_size: usize,
) -> DFResult<Vec<RecordBatch>> {
    if indices.is_empty() {
        return Ok(vec![]);
    }
    indices.sort_by(|&a, &b| {
        cmp_row_keys(
            &cols.session_ids[a],
            cols.turn_ords[a],
            &cols.ids[a],
            &cols.session_ids[b],
            cols.turn_ords[b],
            &cols.ids[b],
        )
    });

    let split_prefix = match mrl_prefix_dim {
        Some(p) if p > 0 && p < dims => Some(p),
        _ => None,
    };

    let mut batches = Vec::new();
    for chunk in indices.chunks(batch_size.max(1)) {
        let len = chunk.len();
        let mut slots = Vec::with_capacity(len);
        let mut ids = Vec::with_capacity(len);
        let mut sids = Vec::with_capacity(len);
        let mut turns = Vec::with_capacity(len);
        let mut ts = Vec::with_capacity(len);
        let mut speakers = Vec::with_capacity(len);
        let mut lex = Vec::with_capacity(len);

        for &idx in chunk {
            slots.push(cols.slots[idx]);
            ids.push(cols.ids[idx].as_str());
            sids.push(cols.session_ids[idx].as_str());
            turns.push(cols.turn_ords[idx]);
            ts.push(cols.ts_ms[idx]);
            speakers.push(cols.speakers[idx].as_str());
            lex.push(cols.lex[idx]);
        }

        let mut arrays: Vec<ArrayRef> = vec![
            Arc::new(ArrowI32::from(slots)),
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(sids)),
            Arc::new(ArrowI32::from(turns)),
            Arc::new(ArrowI64::from(ts)),
            Arc::new(StringArray::from(speakers)),
            Arc::new(ArrowF64::from(lex)),
        ];

        match split_prefix {
            Some(p) => {
                let tail = dims - p;
                let mut vp = Vec::with_capacity(len * p);
                let mut vt = Vec::with_capacity(len * tail);
                for &idx in chunk {
                    let base = idx * dims;
                    vp.extend_from_slice(&cols.vectors[base..base + p]);
                    vt.extend_from_slice(&cols.vectors[base + p..base + dims]);
                }
                let pf = Arc::new(Field::new("item", DataType::Float32, false));
                let tf = Arc::new(Field::new("item", DataType::Float32, false));
                arrays.push(Arc::new(FixedSizeListArray::try_new(
                    pf,
                    p as i32,
                    Arc::new(ArrowF32::from(vp)),
                    None,
                )?));
                arrays.push(Arc::new(FixedSizeListArray::try_new(
                    tf,
                    tail as i32,
                    Arc::new(ArrowF32::from(vt)),
                    None,
                )?));
            }
            None => {
                let mut vecs = Vec::with_capacity(len * dims);
                for &idx in chunk {
                    let base = idx * dims;
                    vecs.extend_from_slice(&cols.vectors[base..base + dims]);
                }
                let f = Arc::new(Field::new("item", DataType::Float32, false));
                arrays.push(Arc::new(FixedSizeListArray::try_new(
                    f,
                    dims as i32,
                    Arc::new(ArrowF32::from(vecs)),
                    None,
                )?));
            }
        }
        batches.push(RecordBatch::try_new(schema.clone(), arrays)?);
    }
    Ok(batches)
}

/// Immutable per-partition segment holding canonical sorted batches (merged on write so
/// read paths are ALWAYS zero-copy, even when Growing deltas were appended).
#[derive(Clone, Debug)]
pub struct PartitionSegment {
    pub batches: Arc<Vec<RecordBatch>>,
    pub sealed_rows: usize,
    pub growing_rows: usize,
    pub tombstones_in_partition: usize,
}

impl PartitionSegment {
    pub fn total_rows(&self) -> usize {
        self.sealed_rows + self.growing_rows
    }

    pub fn tombstone_ratio(&self) -> f64 {
        let total = self.total_rows();
        if total == 0 {
            0.0
        } else {
            self.tombstones_in_partition as f64 / total as f64
        }
    }
}

/// Immutable MVCC snapshot of all partitions at a single revision.
#[derive(Clone, Debug)]
pub struct SegmentSnapshot {
    pub revision: u64,
    pub schema: SchemaRef,
    pub dims: usize,
    pub mrl_prefix_dim: Option<usize>,
    pub partitions: Arc<Vec<PartitionSegment>>,
    pub delete_bitset: DeleteBitset,
    pub forget_fence: Arc<HashSet<String>>,
    pub total_rows: usize,
    /// Shared real-time fence for explicit `forgetTopic` revocation so even draining
    /// older snapshots immediately suppress newly forgotten records.
    pub live_forget_fence: Arc<std::sync::RwLock<HashSet<String>>>,
    /// Immutable physical batch and row per slot. No cached visibility decisions.
    pub(crate) feedback_locations: Arc<std::sync::OnceLock<Vec<[u32; 2]>>>,
    /// Write-time raw vector scales, independent of the whitening basis.
    pub feedback_norms: crate::whitening::FeedbackNorms,
    /// Optional cached corpus PCA whitening basis + per-slot inverse residual norms.
    pub whitening: Option<Arc<crate::whitening::WhiteningState>>,
}

/// Filter a RecordBatch (already projected down to only needed columns + optional temp slot/id)
/// by DeleteBitset and forget_fence (including live real-time fence).
fn filter_visible(
    batch: &RecordBatch,
    slot_col_idx: Option<usize>,
    id_col_idx: Option<usize>,
    delete_bitset: &DeleteBitset,
    forget_fence: &HashSet<String>,
    live_forget_fence: &std::sync::RwLock<HashSet<String>>,
) -> DFResult<RecordBatch> {
    let n = batch.num_rows();
    if n == 0 {
        return Ok(batch.clone());
    }
    let live_guard = live_forget_fence.read().unwrap();
    let has_deletes = delete_bitset.deleted_count() > 0;
    let has_fences = !forget_fence.is_empty() || !live_guard.is_empty();
    if !has_deletes && !has_fences {
        return Ok(batch.clone());
    }
    let slots = slot_col_idx.and_then(|ci| batch.column(ci).as_any().downcast_ref::<ArrowI32>());
    let ids = id_col_idx.and_then(|ci| batch.column(ci).as_any().downcast_ref::<StringArray>());

    let mut all_visible = true;
    let mut mask = Vec::with_capacity(n);
    for i in 0..n {
        let del = match (has_deletes, slots) {
            (true, Some(s)) => {
                let slot = s.value(i);
                slot >= 0 && delete_bitset.is_deleted(slot as usize)
            }
            _ => false,
        };
        let fenced = match (!del && has_fences, ids) {
            (true, Some(id_arr)) => {
                let id = id_arr.value(i);
                forget_fence.contains(id) || live_guard.contains(id)
            }
            _ => false,
        };
        let keep = !del && !fenced;
        if !keep {
            all_visible = false;
        }
        mask.push(keep);
    }
    drop(live_guard);
    if all_visible {
        return Ok(batch.clone());
    }
    let bool_arr = BooleanArray::from(mask);
    filter_record_batch(batch, &bool_arr).map_err(|e| DataFusionError::ArrowError(Box::new(e), None))
}

/// Return true when each non-empty batch's last `(session_id, turn_ord, id)` key is
/// <= the next batch's first key, allowing `finish_load` to skip vector merging in O(1).
pub fn batches_are_non_overlapping(batches: &[RecordBatch]) -> bool {
    if batches.len() <= 1 {
        return true;
    }
    let mut prev_last: Option<(&str, i32, &str)> = None;
    for b in batches {
        let n = b.num_rows();
        if n == 0 {
            continue;
        }
        let sid = b.column(2).as_any().downcast_ref::<StringArray>().unwrap();
        let turn = b.column(3).as_any().downcast_ref::<ArrowI32>().unwrap();
        let id = b.column(1).as_any().downcast_ref::<StringArray>().unwrap();
        let first = (sid.value(0), turn.value(0), id.value(0));
        if let Some(prev) = prev_last {
            if cmp_row_keys(prev.0, prev.1, prev.2, first.0, first.1, first.2) == Ordering::Greater {
                return false;
            }
        }
        let last = n - 1;
        prev_last = Some((sid.value(last), turn.value(last), id.value(last)));
    }
    true
}

/// 2-way ordered merge of two sorted sequences of RecordBatches keyed by `(session_id, turn_ord, id)`.
/// Strictly preserves canonical ordering even when the same session spans Sealed and Growing!
pub fn merge_sorted_batches(
    schema: &SchemaRef,
    sealed: &[RecordBatch],
    growing: &[RecordBatch],
) -> DFResult<Vec<RecordBatch>> {
    if growing.is_empty() {
        return Ok(sealed.to_vec());
    }
    if sealed.is_empty() {
        return Ok(growing.to_vec());
    }
    let a = concat_batches(schema, sealed)?;
    let b = concat_batches(schema, growing)?;
    if a.num_rows() == 0 {
        return Ok(vec![b]);
    }
    if b.num_rows() == 0 {
        return Ok(vec![a]);
    }

    let a_sid = a.column(2).as_any().downcast_ref::<StringArray>().unwrap();
    let a_turn = a.column(3).as_any().downcast_ref::<ArrowI32>().unwrap();
    let a_id = a.column(1).as_any().downcast_ref::<StringArray>().unwrap();
    let b_sid = b.column(2).as_any().downcast_ref::<StringArray>().unwrap();
    let b_turn = b.column(3).as_any().downcast_ref::<ArrowI32>().unwrap();
    let b_id = b.column(1).as_any().downcast_ref::<StringArray>().unwrap();

    let na = a.num_rows();
    let nb = b.num_rows();
    let mut i = 0;
    let mut j = 0;
    let mut combined = Vec::with_capacity(na + nb);
    // Encode source: (0, idx) for a, (1, idx) for b
    while i < na && j < nb {
        let ord = cmp_row_keys(
            a_sid.value(i),
            a_turn.value(i),
            a_id.value(i),
            b_sid.value(j),
            b_turn.value(j),
            b_id.value(j),
        );
        if ord != Ordering::Greater {
            combined.push((0_u8, i));
            i += 1;
        } else {
            combined.push((1_u8, j));
            j += 1;
        }
    }
    while i < na {
        combined.push((0_u8, i));
        i += 1;
    }
    while j < nb {
        combined.push((1_u8, j));
        j += 1;
    }

    // Materialize merged batches using interleave for zero per-float JS overhead.
    let sources: [&RecordBatch; 2] = [&a, &b];
    let mut out = Vec::new();
    for chunk in combined.chunks(DEFAULT_BATCH_SIZE) {
        let idx_pairs: Vec<(usize, usize)> = chunk.iter().map(|&(s, r)| (s as usize, r)).collect();
        let mut cols = Vec::with_capacity(schema.fields().len());
        for c in 0..schema.fields().len() {
            let arrs = [sources[0].column(c).as_ref(), sources[1].column(c).as_ref()];
            let merged_col = datafusion::arrow::compute::interleave(&arrs, &idx_pairs)
                .map_err(|e| DataFusionError::ArrowError(Box::new(e), None))?;
            cols.push(merged_col);
        }
        out.push(RecordBatch::try_new(schema.clone(), cols)?);
    }
    Ok(out)
}

/// Cooperative cancellation-aware stream that PROJECTS FIRST before visibility filtering,
/// ensuring non-vector queries (e.g. W4) never copy 4 KB vector columns when tombstones exist.
struct CancelableBatchStream {
    batches: Arc<Vec<RecordBatch>>,
    idx: usize,
    schema: SchemaRef,
    scan_projection: Option<Vec<usize>>,
    final_projection: Option<Vec<usize>>,
    slot_col_idx: Option<usize>,
    id_col_idx: Option<usize>,
    need_visibility: bool,
    delete_bitset: DeleteBitset,
    forget_fence: Arc<HashSet<String>>,
    live_forget_fence: Arc<std::sync::RwLock<HashSet<String>>>,
    cancel: CancelToken,
}

impl Stream for CancelableBatchStream {
    type Item = DFResult<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.cancel.is_cancelled() {
            return Poll::Ready(Some(Err(DataFusionError::Execution(
                "query cancelled".to_string(),
            ))));
        }
        while self.idx < self.batches.len() {
            let idx = self.idx;
            self.idx += 1;
            let raw = &self.batches[idx];
            // Step 1: Project down to ONLY required columns (+ temp slot/id if filtering).
            let slim = match &self.scan_projection {
                Some(proj) => match raw.project(proj) {
                    Ok(p) => p,
                    Err(e) => {
                        return Poll::Ready(Some(Err(DataFusionError::ArrowError(Box::new(e), None))))
                    }
                },
                None => raw.clone(),
            };
            // Step 2: Filter visibility on the slim projected batch (vectors never touched if unprojected!).
            let visible = if self.need_visibility {
                match filter_visible(
                    &slim,
                    self.slot_col_idx,
                    self.id_col_idx,
                    &self.delete_bitset,
                    &self.forget_fence,
                    &self.live_forget_fence,
                ) {
                    Ok(b) => b,
                    Err(e) => return Poll::Ready(Some(Err(e))),
                }
            } else {
                slim
            };
            if visible.num_rows() == 0 {
                continue;
            }
            // Step 3: Drop temporary slot/id columns added purely for visibility filtering.
            let out = match &self.final_projection {
                Some(fp) => match visible.project(fp) {
                    Ok(p) => p,
                    Err(e) => {
                        return Poll::Ready(Some(Err(DataFusionError::ArrowError(Box::new(e), None))))
                    }
                },
                None => visible,
            };
            return Poll::Ready(Some(Ok(out)));
        }
        Poll::Ready(None)
    }
}

impl RecordBatchStream for CancelableBatchStream {
    fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }
}

#[derive(Debug)]
struct ClusteredSegmentExec {
    snapshot: SegmentSnapshot,
    projected_schema: SchemaRef,
    scan_projection: Option<Vec<usize>>,
    final_projection: Option<Vec<usize>>,
    slot_col_idx: Option<usize>,
    id_col_idx: Option<usize>,
    need_visibility: bool,
    properties: Arc<PlanProperties>,
    cancel: CancelToken,
}

impl DisplayAs for ClusteredSegmentExec {
    fn fmt_as(&self, _t: DisplayFormatType, f: &mut fmt::Formatter) -> fmt::Result {
        let growing_parts = self
            .snapshot
            .partitions
            .iter()
            .filter(|p| p.growing_rows > 0)
            .count();
        write!(
            f,
            "ClusteredSegmentExec: rev={}, partitions={}, growing_partitions={}, cols={}",
            self.snapshot.revision,
            self.snapshot.partitions.len(),
            growing_parts,
            self.projected_schema.fields().len()
        )
    }
}

impl ExecutionPlan for ClusteredSegmentExec {
    fn name(&self) -> &str {
        "ClusteredSegmentExec"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.properties
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![]
    }

    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> DFResult<TreeNodeRecursion>,
    ) -> DFResult<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn with_new_children(
        self: Arc<Self>,
        _children: Vec<Arc<dyn ExecutionPlan>>,
    ) -> DFResult<Arc<dyn ExecutionPlan>> {
        Ok(self)
    }

    fn execute(
        &self,
        partition: usize,
        _context: Arc<TaskContext>,
    ) -> DFResult<SendableRecordBatchStream> {
        let part = &self.snapshot.partitions[partition];
        // Always zero-copy: Sealed + Growing are merged once on write per touched partition.
        Ok(Box::pin(CancelableBatchStream {
            batches: part.batches.clone(),
            idx: 0,
            schema: self.projected_schema.clone(),
            scan_projection: self.scan_projection.clone(),
            final_projection: self.final_projection.clone(),
            slot_col_idx: self.slot_col_idx,
            id_col_idx: self.id_col_idx,
            need_visibility: self.need_visibility,
            delete_bitset: self.snapshot.delete_bitset.clone(),
            forget_fence: self.snapshot.forget_fence.clone(),
            live_forget_fence: self.snapshot.live_forget_fence.clone(),
            cancel: self.cancel.clone(),
        }))
    }
}

/// DataFusion TableProvider backed by a pre-partitioned, pre-sorted MVCC SegmentSnapshot.
/// Always includes slot + id columns internally when tombstones/fences are active so visibility
/// filtering happens before projection drop.
#[derive(Debug)]
pub struct ClusteredSegmentTable {
    snapshot: SegmentSnapshot,
    cancel: CancelToken,
}

impl ClusteredSegmentTable {
    pub fn new(snapshot: SegmentSnapshot, cancel: CancelToken) -> Self {
        Self { snapshot, cancel }
    }
}

#[async_trait]
impl TableProvider for ClusteredSegmentTable {
    fn schema(&self) -> SchemaRef {
        self.snapshot.schema.clone()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        _state: &dyn Session,
        projection: Option<&[usize]>,
        _filters: &[Expr],
        _limit: Option<usize>,
    ) -> DFResult<Arc<dyn ExecutionPlan>> {
        let proj_vec = projection.map(|p| p.to_vec());
        let projected_schema = match &proj_vec {
            Some(p) => Arc::new(self.snapshot.schema.project(p)?),
            None => self.snapshot.schema.clone(),
        };

        let find_proj_idx = |name: &str| -> Option<usize> {
            projected_schema.fields().iter().position(|f| f.name() == name)
        };

        let mut eq_props = EquivalenceProperties::new(projected_schema.clone());
        // Declare physical ordering (session_id ASC, turn_ord ASC, id ASC) when present in projection.
        if let (Some(si), Some(ti), Some(ii)) = (
            find_proj_idx("session_id"),
            find_proj_idx("turn_ord"),
            find_proj_idx("id"),
        ) {
            let asc = SortOptions {
                descending: false,
                nulls_first: false,
            };
            let order = vec![
                PhysicalSortExpr::new(Arc::new(Column::new("session_id", si)), asc),
                PhysicalSortExpr::new(Arc::new(Column::new("turn_ord", ti)), asc),
                PhysicalSortExpr::new(Arc::new(Column::new("id", ii)), asc),
            ];
            eq_props.add_ordering(order);
        }

        // Declare hash partitioning by session_id so DataFusion eliminates RepartitionExec.
        let part_count = self.snapshot.partitions.len().max(1);
        let partitioning = match find_proj_idx("session_id") {
            Some(si) => {
                Partitioning::Hash(vec![Arc::new(Column::new("session_id", si))], part_count)
            }
            None => Partitioning::UnknownPartitioning(part_count),
        };

        let props = Arc::new(PlanProperties::new(
            eq_props,
            partitioning,
            EmissionType::Incremental,
            Boundedness::Bounded,
        ));

        let need_deletes = self.snapshot.delete_bitset.deleted_count() > 0;
        let need_fences = !self.snapshot.forget_fence.is_empty()
            || !self.snapshot.live_forget_fence.read().unwrap().is_empty();
        let need_visibility = need_deletes || need_fences;

        // Build scan_projection (requested cols + temp slot/id only if needed) and final_projection
        // so `filter_visible` runs AFTER projection drop.
        let (scan_projection, final_projection, slot_col_idx, id_col_idx) = match &proj_vec {
            None => (
                None,
                None,
                if need_deletes { Some(0) } else { None },
                if need_fences { Some(1) } else { None },
            ),
            Some(req) => {
                if !need_visibility {
                    (Some(req.clone()), None, None, None)
                } else {
                    let mut scan = req.clone();
                    let slot_idx = if need_deletes {
                        match scan.iter().position(|&c| c == 0) {
                            Some(pos) => Some(pos),
                            None => {
                                scan.push(0);
                                Some(scan.len() - 1)
                            }
                        }
                    } else {
                        None
                    };
                    let id_idx = if need_fences {
                        match scan.iter().position(|&c| c == 1) {
                            Some(pos) => Some(pos),
                            None => {
                                scan.push(1);
                                Some(scan.len() - 1)
                            }
                        }
                    } else {
                        None
                    };
                    let final_proj = if scan.len() == req.len() {
                        None
                    } else {
                        Some((0..req.len()).collect())
                    };
                    (Some(scan), final_proj, slot_idx, id_idx)
                }
            }
        };

        Ok(Arc::new(ClusteredSegmentExec {
            snapshot: self.snapshot.clone(),
            projected_schema,
            scan_projection,
            final_projection,
            slot_col_idx,
            id_col_idx,
            need_visibility,
            properties: props,
            cancel: self.cancel.clone(),
        }))
    }
}
