mod expr_api;
mod plan_api;
mod runtime;
mod segment;
mod topology;
mod vec_ops;
mod whitening;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use datafusion::arrow::array::{
    Array, BooleanArray, FixedSizeListArray, Float32Array as ArrowF32, Int32Array as ArrowI32,
    StringArray,
};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::execution::runtime_env::RuntimeEnv;
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::plan_api::DfPlan;
use crate::runtime::{build_runtime_env, CancelToken};
use crate::segment::{
    batches_are_non_overlapping, build_segment_schema, build_sorted_batches,
    hash_session_partition, merge_sorted_batches, DeleteBitset, PartitionSegment, RowColumns,
    SegmentSnapshot, COMPACT_TOMBSTONE_THRESHOLD, DEFAULT_BATCH_SIZE,
};
use crate::vec_ops::{dot4_f32, dot_f32, PerQueryTopKAccumulator};
use crate::whitening::{
    fit_whitening_state, should_refit, update_inv_norms_for_delta, whiten_query, WhiteningState,
};

#[napi(object)]
pub struct EngineConfig {
    pub dims: u32,
    pub mrl_prefix_dim: Option<u32>,
    pub partition_count: u32,
    pub memory_limit_mb: Option<u32>,
    pub spill_dir: Option<String>,
    /// Maximum number of snapshots retained in memory for historical MVCC reads (default 2).
    pub max_retained_revisions: Option<u32>,
}

#[napi(object)]
pub struct RowBatchInput {
    pub ids: Vec<String>,
    pub session_ids: Vec<String>,
    pub turn_ords: Int32Array,
    pub ts_ms: Float64Array,
    pub speakers: Vec<String>,
    pub lex: Float64Array,
    /// Flat row-major FP32 vector array: rows * dims
    pub vectors: Float32Array,
}

#[napi(object)]
pub struct SnapshotOptions {
    pub exact_revision: Option<f64>,
    pub min_revision: Option<f64>,
}

#[napi(object)]
pub struct EngineStats {
    pub latest_revision: f64,
    pub total_rows: u32,
    pub deleted_rows: u32,
    pub partition_count: u32,
    pub growing_rows: u32,
    pub is_split_mrl: bool,
    pub dims: u32,
    pub mrl_prefix_dim: Option<u32>,
    pub retained_revisions: u32,
}

#[napi(object)]
pub struct CompactResult {
    pub compacted_partitions: Vec<u32>,
    pub new_revision: f64,
    pub reclaimed_tombstones: u32,
}

#[napi(object)]
pub struct BatchQueryTopK {
    pub ids: Vec<String>,
    pub slots: Int32Array,
    pub scores: Float64Array,
}

#[napi(object)]
pub struct WhiteningQueryResult {
    pub q_white: Float32Array,
    pub q_white_dot_mu: f64,
}

#[napi]
pub struct DfCancelHandle {
    token: CancelToken,
}

#[napi]
impl DfCancelHandle {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            token: CancelToken::new(),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.token.cancel();
    }

    #[napi]
    pub fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }
}

struct LoadStaging {
    feedback_norms: whitening::FeedbackNorms,
    revision: Option<u64>,
    next_slot: i32,
    id_to_slot: HashMap<String, (usize, usize)>,
    part_batches: Vec<Vec<RecordBatch>>,
    part_rows: Vec<usize>,
}

struct EngineState {
    dims: usize,
    mrl_prefix_dim: Option<usize>,
    partition_count: usize,
    schema: datafusion::arrow::datatypes::SchemaRef,
    next_slot: i32,
    id_to_slot: HashMap<String, (usize, usize)>, // id -> (slot, partition)
    latest_revision: u64,
    revisions: HashMap<u64, SegmentSnapshot>,
    current: SegmentSnapshot,
    memory_limit_bytes: usize,
    /// Shared across ALL queries on this engine (real FairSpillPool hard cap, zero per-query init).
    runtime_env: Arc<RuntimeEnv>,
    max_retained_revisions: usize,
    live_forget_fence: Arc<RwLock<HashSet<String>>>,
    staging: Option<LoadStaging>,
}

#[napi]
pub struct NmgEngine {
    state: RwLock<EngineState>,
}

fn input_to_columns(input: &RowBatchInput, start_slot: i32, dims: usize) -> Result<RowColumns> {
    let n = input.ids.len();
    if input.session_ids.len() != n
        || input.turn_ords.len() != n
        || input.ts_ms.len() != n
        || input.speakers.len() != n
        || input.lex.len() != n
        || input.vectors.len() != n * dims
    {
        return Err(Error::from_reason("RowBatchInput column length mismatch"));
    }
    let slots: Vec<i32> = (start_slot..start_slot + n as i32).collect();
    let ts_ms: Vec<i64> = input.ts_ms.iter().map(|v| *v as i64).collect();
    Ok(RowColumns {
        slots,
        ids: input.ids.clone(),
        session_ids: input.session_ids.clone(),
        turn_ords: input.turn_ords.to_vec(),
        ts_ms,
        speakers: input.speakers.clone(),
        lex: input.lex.to_vec(),
        vectors: input.vectors.to_vec(),
    })
}

fn prune_old_revisions(state: &mut EngineState) {
    if state.revisions.len() <= state.max_retained_revisions {
        return;
    }
    let mut keys: Vec<u64> = state.revisions.keys().copied().collect();
    keys.sort_unstable();
    let drop_count = keys.len().saturating_sub(state.max_retained_revisions);
    for k in keys.into_iter().take(drop_count) {
        if k != state.latest_revision {
            state.revisions.remove(&k);
        }
    }
}

fn filter_batch_for_compaction(
    batch: RecordBatch,
    bitset: &DeleteBitset,
    fence: &HashSet<String>,
    live_fence: &HashSet<String>,
) -> Result<(Option<RecordBatch>, usize, u32)> {
    let n = batch.num_rows();
    let slots = batch
        .column(0)
        .as_any()
        .downcast_ref::<ArrowI32>()
        .unwrap();
    let ids = batch
        .column(1)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let has_fence = !fence.is_empty() || !live_fence.is_empty();
    let mut mask = Vec::with_capacity(n);
    let mut all_keep = true;
    let mut reclaimed = 0_u32;
    for i in 0..n {
        let s = slots.value(i);
        let del = s >= 0 && bitset.is_deleted(s as usize);
        let fenced = if !del && has_fence {
            let id = ids.value(i);
            fence.contains(id) || live_fence.contains(id)
        } else {
            false
        };
        let keep = !del && !fenced;
        if !keep {
            all_keep = false;
            reclaimed += 1;
        }
        mask.push(keep);
    }
    if all_keep {
        return Ok((Some(batch), n, reclaimed));
    }
    let bool_arr = BooleanArray::from(mask);
    let filtered = datafusion::arrow::compute::filter_record_batch(&batch, &bool_arr)
        .map_err(|e| Error::from_reason(e.to_string()))?;
    let rows = filtered.num_rows();
    if rows == 0 {
        Ok((None, 0, reclaimed))
    } else {
        Ok((Some(filtered), rows, reclaimed))
    }
}

fn score_partition_batch_top_k(
    part: &PartitionSegment,
    dims: usize,
    mrl_prefix_dim: Option<usize>,
    query_matrix: &[f32],
    query_count: usize,
    top_k: usize,
    bitset: &DeleteBitset,
    fence: &HashSet<String>,
    live_fence: &HashSet<String>,
    cancel: &CancelToken,
) -> std::result::Result<PerQueryTopKAccumulator, String> {
    let mut acc = PerQueryTopKAccumulator::new(query_count, top_k);
    let has_deletes = bitset.deleted_count() > 0;
    let has_fence = !fence.is_empty() || !live_fence.is_empty();
    let split = match mrl_prefix_dim {
        Some(p) if p > 0 && p < dims => Some(p),
        _ => None,
    };

    for batch in part.batches.iter() {
        if cancel.is_cancelled() {
            return Err("query cancelled".to_string());
        }
        let rows = batch.num_rows();
        if rows == 0 {
            continue;
        }
        let slots = batch.column(0).as_any().downcast_ref::<ArrowI32>().unwrap();
        let ids = batch.column(1).as_any().downcast_ref::<StringArray>().unwrap();

        match split {
            Some(p) => {
                let tail = dims - p;
                let p_list = batch.column(7).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                let t_list = batch.column(8).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                let p_vals = p_list.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                let t_vals = t_list.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                let p_off = p_list.offset() * p;
                let t_off = t_list.offset() * tail;
                for r in 0..rows {
                    let slot = slots.value(r);
                    if has_deletes && slot >= 0 && bitset.is_deleted(slot as usize) {
                        continue;
                    }
                    let id = ids.value(r);
                    if has_fence && (fence.contains(id) || live_fence.contains(id)) {
                        continue;
                    }
                    let pv = &p_vals[p_off + r * p..p_off + (r + 1) * p];
                    let tv = &t_vals[t_off + r * tail..t_off + (r + 1) * tail];
                    let mut q = 0;
                    while q + 4 <= query_count {
                        let q0 = &query_matrix[q * dims..(q + 1) * dims];
                        let q1 = &query_matrix[(q + 1) * dims..(q + 2) * dims];
                        let q2 = &query_matrix[(q + 2) * dims..(q + 3) * dims];
                        let q3 = &query_matrix[(q + 3) * dims..(q + 4) * dims];
                        let sp = dot4_f32(pv, &q0[0..p], &q1[0..p], &q2[0..p], &q3[0..p]);
                        let st = dot4_f32(tv, &q0[p..dims], &q1[p..dims], &q2[p..dims], &q3[p..dims]);
                        acc.push(q, sp[0] + st[0], slot, id);
                        acc.push(q + 1, sp[1] + st[1], slot, id);
                        acc.push(q + 2, sp[2] + st[2], slot, id);
                        acc.push(q + 3, sp[3] + st[3], slot, id);
                        q += 4;
                    }
                    while q < query_count {
                        let qv = &query_matrix[q * dims..(q + 1) * dims];
                        let s = dot_f32(pv, &qv[0..p]) + dot_f32(tv, &qv[p..dims]);
                        acc.push(q, s, slot, id);
                        q += 1;
                    }
                }
            }
            None => {
                let v_list = batch.column(7).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                let v_vals = v_list.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                let v_off = v_list.offset() * dims;
                for r in 0..rows {
                    let slot = slots.value(r);
                    if has_deletes && slot >= 0 && bitset.is_deleted(slot as usize) {
                        continue;
                    }
                    let id = ids.value(r);
                    if has_fence && (fence.contains(id) || live_fence.contains(id)) {
                        continue;
                    }
                    let vv = &v_vals[v_off + r * dims..v_off + (r + 1) * dims];
                    let mut q = 0;
                    while q + 4 <= query_count {
                        let s = dot4_f32(
                            vv,
                            &query_matrix[q * dims..(q + 1) * dims],
                            &query_matrix[(q + 1) * dims..(q + 2) * dims],
                            &query_matrix[(q + 2) * dims..(q + 3) * dims],
                            &query_matrix[(q + 3) * dims..(q + 4) * dims],
                        );
                        acc.push(q, s[0], slot, id);
                        acc.push(q + 1, s[1], slot, id);
                        acc.push(q + 2, s[2], slot, id);
                        acc.push(q + 3, s[3], slot, id);
                        q += 4;
                    }
                    while q < query_count {
                        let qv = &query_matrix[q * dims..(q + 1) * dims];
                        acc.push(q, dot_f32(vv, qv), slot, id);
                        q += 1;
                    }
                }
            }
        }
    }
    Ok(acc)
}

#[napi]
impl NmgEngine {
    #[napi(constructor)]
    pub fn new(config: EngineConfig) -> Result<Self> {
        let dims = config.dims as usize;
        if dims == 0 {
            return Err(Error::from_reason("dims must be > 0"));
        }
        let mrl_prefix_dim = config.mrl_prefix_dim.and_then(|p| {
            let pu = p as usize;
            if pu > 0 && pu < dims { Some(pu) } else { None }
        });
        let partition_count = (config.partition_count as usize).max(1);
        let schema = build_segment_schema(dims, mrl_prefix_dim);
        let empty_parts = vec![
            PartitionSegment {
                batches: Arc::new(vec![]),
                sealed_rows: 0,
                growing_rows: 0,
                tombstones_in_partition: 0,
            };
            partition_count
        ];
        let live_forget_fence = Arc::new(RwLock::new(HashSet::new()));
        let initial = SegmentSnapshot {
            feedback_locations: Default::default(),
            revision: 0,
            schema: schema.clone(),
            dims,
            mrl_prefix_dim,
            partitions: Arc::new(empty_parts),
            delete_bitset: DeleteBitset::empty(0),
            forget_fence: Arc::new(HashSet::new()),
            total_rows: 0,
            live_forget_fence: live_forget_fence.clone(),
            feedback_norms: Default::default(),
            whitening: None,
        };
        let mut revisions = HashMap::new();
        revisions.insert(0, initial.clone());
        let mem_mb = config.memory_limit_mb.unwrap_or(512) as usize;
        let memory_limit_bytes = mem_mb * 1024 * 1024;
        let runtime_env = build_runtime_env(memory_limit_bytes, config.spill_dir.map(PathBuf::from))
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let max_retained_revisions = config.max_retained_revisions.unwrap_or(2).max(1) as usize;

        Ok(Self {
            state: RwLock::new(EngineState {
                dims,
                mrl_prefix_dim,
                partition_count,
                schema,
                next_slot: 0,
                id_to_slot: HashMap::new(),
                latest_revision: 0,
                revisions,
                current: initial,
                memory_limit_bytes,
                runtime_env,
                max_retained_revisions,
                live_forget_fence,
                staging: None,
            }),
        })
    }

    /// Begin streaming cold-start ingestion (prevents holding a second full 819 MB copy in JS).
    #[napi]
    pub fn begin_load(&self, revision: Option<f64>) -> Result<()> {
        let mut state = self.state.write().unwrap();
        let pc = state.partition_count;
        state.staging = Some(LoadStaging {
            feedback_norms: Default::default(),
            revision: revision.map(|r| r as u64),
            next_slot: 0,
            id_to_slot: HashMap::new(),
            part_batches: vec![vec![]; pc],
            part_rows: vec![0; pc],
        });
        Ok(())
    }

    /// Append a small chunk (e.g. 4,096 rows = ~16 MB) directly into per-partition Arrow batches.
    #[napi]
    pub fn append_load_chunk(&self, input: RowBatchInput) -> Result<u32> {
        let mut state = self.state.write().unwrap();
        let dims = state.dims;
        let mrl_prefix_dim = state.mrl_prefix_dim;
        let pc = state.partition_count;
        let schema = state.schema.clone();
        let staging = state
            .staging
            .as_mut()
            .ok_or_else(|| Error::from_reason("beginLoad() must be called before appendLoadChunk()"))?;
        let start_slot = staging.next_slot;
        let cols = input_to_columns(&input, start_slot, dims)?;
        let n = cols.ids.len();

        let mut buckets: Vec<Vec<usize>> = vec![vec![]; pc];
        for i in 0..n {
            let p = hash_session_partition(&cols.session_ids[i], pc);
            buckets[p].push(i);
            staging.id_to_slot.insert(cols.ids[i].clone(), (start_slot as usize + i, p));
        }

        for (p, bucket) in buckets.into_iter().enumerate() {
            if bucket.is_empty() {
                continue;
            }
            let added = bucket.len();
            let chunk_batches = build_sorted_batches(
                &schema,
                &cols,
                bucket,
                dims,
                mrl_prefix_dim,
                DEFAULT_BATCH_SIZE,
            )
            .map_err(|e| Error::from_reason(e.to_string()))?;
            if staging.part_batches[p].is_empty() {
                staging.part_batches[p] = chunk_batches;
            } else {
                // Keep staging chunks sorted incrementally by appending and merging once in finish_load.
                staging.part_batches[p].extend(chunk_batches);
            }
            staging.part_rows[p] += added;
        }
        staging.feedback_norms.append(&cols.vectors, dims, mrl_prefix_dim);
        staging.next_slot += n as i32;
        Ok(n as u32)
    }

    /// Finalize streaming cold-start ingestion: sort/merge each partition sequentially, publish snapshot,
    /// and drop staging + superseded revisions immediately.
    #[napi]
    pub fn finish_load(&self) -> Result<f64> {
        let mut state = self.state.write().unwrap();
        let staging = state
            .staging
            .take()
            .ok_or_else(|| Error::from_reason("no active streaming load to finish"))?;
        let schema = state.schema.clone();
        let mut parts = Vec::with_capacity(state.partition_count);
        let mut total_rows = 0_usize;

        for (batches, count) in staging.part_batches.into_iter().zip(staging.part_rows) {
            total_rows += count;
            let canonical = if batches.len() <= 1 || batches_are_non_overlapping(&batches) {
                batches
            } else {
                // Merge sorted chunk runs in a balanced binary tree (keeps temporary peak memory small).
                let mut runs: Vec<Vec<RecordBatch>> = batches.into_iter().map(|b| vec![b]).collect();
                while runs.len() > 1 {
                    let mut next_runs = Vec::with_capacity((runs.len() + 1) / 2);
                    let mut iter = runs.into_iter();
                    while let Some(a) = iter.next() {
                        if let Some(b) = iter.next() {
                            let merged = merge_sorted_batches(&schema, &a, &b)
                                .map_err(|e| Error::from_reason(e.to_string()))?;
                            next_runs.push(merged);
                        } else {
                            next_runs.push(a);
                        }
                    }
                    runs = next_runs;
                }
                runs.pop().unwrap_or_default()
            };
            parts.push(PartitionSegment {
                batches: Arc::new(canonical),
                sealed_rows: count,
                growing_rows: 0,
                tombstones_in_partition: 0,
            });
        }

        let rev = staging.revision.unwrap_or(state.latest_revision + 1);
        let mut snap = SegmentSnapshot {
            feedback_locations: Default::default(),
            revision: rev,
            schema,
            dims: state.dims,
            mrl_prefix_dim: state.mrl_prefix_dim,
            partitions: Arc::new(parts),
            delete_bitset: DeleteBitset::empty(total_rows),
            forget_fence: state.current.forget_fence.clone(),
            total_rows,
            live_forget_fence: state.live_forget_fence.clone(),
            feedback_norms: staging.feedback_norms,
            whitening: None,
        };
        snap.whitening = fit_whitening_state(&snap).map(Arc::new);
        state.next_slot = total_rows as i32;
        state.id_to_slot = staging.id_to_slot;
        state.latest_revision = rev;
        state.current = snap.clone();
        state.revisions.insert(rev, snap);
        prune_old_revisions(&mut state);
        Ok(rev as f64)
    }

    /// Replace all Sealed segments in one shot (convenience wrapper over streaming load).
    #[napi]
    pub fn load_sealed(&self, input: RowBatchInput, revision: Option<f64>) -> Result<f64> {
        self.begin_load(revision)?;
        self.append_load_chunk(input)?;
        self.finish_load()
    }

    /// Append incremental rows and merge ONCE on write ONLY for touched partitions.
    /// Read paths remain 100% zero-copy with zero `interleave` overhead.
    #[napi]
    pub fn apply_delta(&self, input: RowBatchInput, revision: Option<f64>) -> Result<f64> {
        let mut state = self.state.write().unwrap();
        let start_slot = state.next_slot;
        let cols = input_to_columns(&input, start_slot, state.dims)?;
        let n = cols.ids.len();

        let mut next_parts = (*state.current.partitions).clone();
        let mut deleted_slots = Vec::new();
        let mut buckets: Vec<Vec<usize>> = vec![vec![]; state.partition_count];

        for i in 0..n {
            let id = &cols.ids[i];
            if let Some(&(old_slot, old_part)) = state.id_to_slot.get(id) {
                deleted_slots.push(old_slot);
                next_parts[old_part].tombstones_in_partition += 1;
            }
            let p = hash_session_partition(&cols.session_ids[i], state.partition_count);
            buckets[p].push(i);
            state.id_to_slot.insert(id.clone(), (start_slot as usize + i, p));
        }

        for (p, bucket) in buckets.into_iter().enumerate() {
            if bucket.is_empty() {
                continue;
            }
            let added_rows = bucket.len();
            let delta_batches = build_sorted_batches(
                &state.schema,
                &cols,
                bucket,
                state.dims,
                state.mrl_prefix_dim,
                DEFAULT_BATCH_SIZE,
            )
            .map_err(|e| Error::from_reason(e.to_string()))?;
            let merged = if next_parts[p].batches.is_empty() {
                delta_batches
            } else {
                merge_sorted_batches(&state.schema, &next_parts[p].batches, &delta_batches)
                    .map_err(|e| Error::from_reason(e.to_string()))?
            };
            next_parts[p].batches = Arc::new(merged);
            next_parts[p].growing_rows += added_rows;
        }

        let new_total = state.current.total_rows + n;
        let mut feedback_norms = state.current.feedback_norms.clone();
        feedback_norms.append(&cols.vectors, state.dims, state.mrl_prefix_dim);
        let mut bitset = state.current.delete_bitset.grow_to(new_total);
        if !deleted_slots.is_empty() {
            bitset = bitset.with_deleted(&deleted_slots);
        }

        let fence = if state.current.forget_fence.is_empty() {
            state.current.forget_fence.clone()
        } else {
            let mut f = (*state.current.forget_fence).clone();
            for id in &cols.ids {
                f.remove(id);
            }
            Arc::new(f)
        };
        {
            let mut live = state.live_forget_fence.write().unwrap();
            if !live.is_empty() {
                for id in &cols.ids {
                    live.remove(id);
                }
            }
        }

        let rev = revision
            .map(|r| r as u64)
            .unwrap_or(state.latest_revision + 1);
        let mut snap = SegmentSnapshot {
            feedback_locations: Default::default(),
            revision: rev,
            schema: state.schema.clone(),
            dims: state.dims,
            mrl_prefix_dim: state.mrl_prefix_dim,
            partitions: Arc::new(next_parts),
            delete_bitset: bitset,
            forget_fence: fence,
            total_rows: new_total,
            live_forget_fence: state.live_forget_fence.clone(),
            feedback_norms,
            whitening: None,
        };
        let added_mutations = n + deleted_slots.len();
        snap.whitening = match &state.current.whitening {
            Some(prev)
                if prev.dims == state.dims
                    && !should_refit(prev, prev.mutations_since_fit + added_mutations) =>
            {
                Some(Arc::new(update_inv_norms_for_delta(
                    prev,
                    new_total,
                    start_slot as usize,
                    &cols,
                    added_mutations,
                )))
            }
            _ => fit_whitening_state(&snap).map(Arc::new),
        };
        state.next_slot += n as i32;
        state.latest_revision = rev;
        state.current = snap.clone();
        state.revisions.insert(rev, snap);
        prune_old_revisions(&mut state);
        Ok(rev as f64)
    }

    /// Tombstone IDs via COW DeleteBitset and optionally install them in the real-time forgetFence.
    #[napi]
    pub fn delete_ids(
        &self,
        ids: Vec<String>,
        add_to_forget_fence: bool,
        revision: Option<f64>,
    ) -> Result<f64> {
        let mut state = self.state.write().unwrap();
        let mut next_parts = (*state.current.partitions).clone();
        let mut slots = Vec::new();
        for id in &ids {
            if let Some(&(slot, part)) = state.id_to_slot.get(id) {
                if !state.current.delete_bitset.is_deleted(slot) {
                    slots.push(slot);
                    next_parts[part].tombstones_in_partition += 1;
                }
            }
        }
        let bitset = if slots.is_empty() {
            state.current.delete_bitset.clone()
        } else {
            state.current.delete_bitset.with_deleted(&slots)
        };
        let fence = if add_to_forget_fence && !ids.is_empty() {
            let mut f = (*state.current.forget_fence).clone();
            let mut live = state.live_forget_fence.write().unwrap();
            for id in ids {
                f.insert(id.clone());
                live.insert(id);
            }
            Arc::new(f)
        } else {
            state.current.forget_fence.clone()
        };

        let rev = revision
            .map(|r| r as u64)
            .unwrap_or(state.latest_revision + 1);
        let mut snap = SegmentSnapshot {
            feedback_locations: Default::default(),
            revision: rev,
            schema: state.schema.clone(),
            dims: state.dims,
            mrl_prefix_dim: state.mrl_prefix_dim,
            partitions: Arc::new(next_parts),
            delete_bitset: bitset,
            forget_fence: fence,
            total_rows: state.current.total_rows,
            live_forget_fence: state.live_forget_fence.clone(),
            feedback_norms: state.current.feedback_norms.clone(),
            whitening: None,
        };
        snap.whitening = if slots.is_empty() {
            state.current.whitening.clone()
        } else {
            match &state.current.whitening {
                Some(prev)
                    if !should_refit(prev, prev.mutations_since_fit + slots.len()) =>
                {
                    Some(Arc::new(WhiteningState {
                        mutations_since_fit: prev.mutations_since_fit + slots.len(),
                        ..(**prev).clone()
                    }))
                }
                _ => fit_whitening_state(&snap).map(Arc::new),
            }
        };
        state.latest_revision = rev;
        state.current = snap.clone();
        state.revisions.insert(rev, snap);
        prune_old_revisions(&mut state);
        Ok(rev as f64)
    }

    /// Sequential per-segment compaction: compacts at most `max_partitions` (default 4 when
    /// `force=false`) and drops superseded snapshots so peak RSS stays bounded well under 1.5 GB.
    #[napi]
    pub fn compact(
        &self,
        force: Option<bool>,
        revision: Option<f64>,
        max_partitions: Option<u32>,
    ) -> Result<CompactResult> {
        let force_all = force.unwrap_or(false);
        let max_parts = max_partitions
            .map(|m| m as usize)
            .unwrap_or(if force_all { usize::MAX } else { 4 });
        let mut state = self.state.write().unwrap();
        // Drop old snapshots immediately so untouched Arcs can be freed as each partition compacts.
        let latest_key = state.latest_revision;
        state.revisions.retain(|&k, _| k == latest_key);

        let bitset = state.current.delete_bitset.clone();
        let fence = state.current.forget_fence.clone();
        let live_fence_arc = state.live_forget_fence.clone();
        let live_guard = live_fence_arc.read().unwrap();
        let mut compacted_partitions = Vec::new();
        let mut reclaimed = 0_u32;

        // Mutate a unique Vec<PartitionSegment> after dropping old revisions!
        let mut parts_vec = (*state.current.partitions).clone();
        // Release old snapshot's Arc reference so unique partition Arcs can drop immediately.
        let dummy_parts = Arc::new(vec![]);
        state.current.partitions = dummy_parts;
        state.revisions.clear();

        for (p, seg) in parts_vec.iter_mut().enumerate() {
            if compacted_partitions.len() >= max_parts {
                break;
            }
            let should_compact = seg.tombstone_ratio() > COMPACT_TOMBSTONE_THRESHOLD
                || (force_all && (seg.growing_rows > 0 || seg.tombstones_in_partition > 0));
            if !should_compact {
                continue;
            }
            let old_batches = std::mem::replace(&mut seg.batches, Arc::new(vec![]));
            let mut kept_batches = Vec::with_capacity(old_batches.len());
            let mut kept_rows = 0_usize;
            for b in old_batches.iter() {
                let (maybe_kept, rows, rec) =
                    filter_batch_for_compaction(b.clone(), &bitset, &fence, &live_guard)?;
                reclaimed += rec;
                if let Some(kb) = maybe_kept {
                    kept_rows += rows;
                    kept_batches.push(kb);
                }
            }
            drop(old_batches);
            seg.batches = Arc::new(kept_batches);
            seg.sealed_rows = kept_rows;
            seg.growing_rows = 0;
            seg.tombstones_in_partition = 0;
            compacted_partitions.push(p as u32);
        }
        drop(live_guard);

        let rev = revision
            .map(|r| r as u64)
            .unwrap_or(state.latest_revision + 1);
        let mut snap = SegmentSnapshot {
            feedback_locations: Default::default(),
            revision: rev,
            schema: state.schema.clone(),
            dims: state.dims,
            mrl_prefix_dim: state.mrl_prefix_dim,
            partitions: Arc::new(parts_vec),
            delete_bitset: bitset,
            forget_fence: fence,
            total_rows: state.current.total_rows,
            live_forget_fence: state.live_forget_fence.clone(),
            feedback_norms: state.current.feedback_norms.clone(),
            whitening: None,
        };
        snap.whitening = fit_whitening_state(&snap).map(Arc::new);
        state.latest_revision = rev;
        state.current = snap.clone();
        state.revisions.insert(rev, snap);
        Ok(CompactResult {
            compacted_partitions,
            new_revision: rev as f64,
            reclaimed_tombstones: reclaimed,
        })
    }

    /// Single-pass parallel GEMM-style batched vector search with Rust-side per-query Top-K heaps.
    /// Crosses N-API with ONLY `query_count * top_k` rows instead of `N * query_count` floats + `N` strings!
    #[napi]
    pub async fn batch_vector_top_k(
        &self,
        query_matrix: Float32Array,
        query_count: u32,
        top_k: u32,
        options: Option<SnapshotOptions>,
        cancel_handle: Option<&DfCancelHandle>,
    ) -> Result<Vec<BatchQueryTopK>> {
        let qc = query_count as usize;
        let k = (top_k as usize).max(1);
        let snap = {
            let state = self.state.read().unwrap();
            self.resolve_snapshot_locked(&state, options)?
        };
        if query_matrix.len() != qc * snap.dims {
            return Err(Error::from_reason("query_matrix length mismatch"));
        }
        let qm = Arc::new(query_matrix.to_vec());
        let cancel = cancel_handle.map(|h| h.token.clone()).unwrap_or_default();

        let results = tokio::task::spawn_blocking(move || -> std::result::Result<Vec<BatchQueryTopK>, String> {
            let live_guard = snap.live_forget_fence.read().unwrap();
            let parts = snap.partitions.as_ref();
            let part_accs: std::result::Result<Vec<PerQueryTopKAccumulator>, String> =
                std::thread::scope(|s| {
                    let handles: Vec<_> = parts
                        .iter()
                        .map(|part| {
                            let qm_ref = qm.as_slice();
                            let bitset_ref = &snap.delete_bitset;
                            let fence_ref = snap.forget_fence.as_ref();
                            let live_ref = &*live_guard;
                            let cancel_ref = &cancel;
                            s.spawn(move || {
                                score_partition_batch_top_k(
                                    part,
                                    snap.dims,
                                    snap.mrl_prefix_dim,
                                    qm_ref,
                                    qc,
                                    k,
                                    bitset_ref,
                                    fence_ref,
                                    live_ref,
                                    cancel_ref,
                                )
                            })
                        })
                        .collect();
                    let mut out = Vec::with_capacity(handles.len());
                    for h in handles {
                        out.push(h.join().map_err(|_| "worker panicked".to_string())??);
                    }
                    Ok(out)
                });
            let mut merged = PerQueryTopKAccumulator::new(qc, k);
            for acc in part_accs? {
                merged.merge_from(acc);
            }
            let finished = merged.finish();
            Ok(finished
                .into_iter()
                .map(|cands| {
                    let mut ids = Vec::with_capacity(cands.len());
                    let mut slots = Vec::with_capacity(cands.len());
                    let mut scores = Vec::with_capacity(cands.len());
                    for c in cands {
                        ids.push(c.id);
                        slots.push(c.slot);
                        scores.push(c.score);
                    }
                    BatchQueryTopK {
                        ids,
                        slots: Int32Array::new(slots),
                        scores: Float64Array::new(scores),
                    }
                })
                .collect())
        })
        .await
        .map_err(|e| Error::from_reason(e.to_string()))?
        .map_err(Error::from_reason)?;

        Ok(results)
    }

    fn resolve_snapshot_locked(
        &self,
        state: &EngineState,
        options: Option<SnapshotOptions>,
    ) -> Result<SegmentSnapshot> {
        match options {
            Some(SnapshotOptions {
                exact_revision: Some(r),
                ..
            }) => {
                let target = r as u64;
                state.revisions.get(&target).cloned().ok_or_else(|| {
                    Error::from_reason(format!("snapshot revision {target} not retained"))
                })
            }
            Some(SnapshotOptions {
                min_revision: Some(r),
                ..
            }) => {
                let target = r as u64;
                if state.latest_revision < target {
                    return Err(Error::from_reason(format!(
                        "latest revision {} < min_revision {}",
                        state.latest_revision, target
                    )));
                }
                Ok(state.current.clone())
            }
            _ => Ok(state.current.clone()),
        }
    }

    /// Acquire an immutable DfPlan rooted at an exact or minimum revision snapshot.
    #[napi]
    pub fn snapshot(
        &self,
        options: Option<SnapshotOptions>,
        cancel_handle: Option<&DfCancelHandle>,
    ) -> Result<DfPlan> {
        let state = self.state.read().unwrap();
        let snap = self.resolve_snapshot_locked(&state, options)?;
        let cancel = cancel_handle.map(|h| h.token.clone()).unwrap_or_default();
        Ok(DfPlan::from_snapshot(
            snap,
            state.memory_limit_bytes,
            state.runtime_env.clone(),
            cancel,
        ))
    }

    /// Project a unit-normalized query vector through the snapshot's cached PCA whitening basis.
    #[napi]
    pub fn whiten_query(
        &self,
        query: Float32Array,
        options: Option<SnapshotOptions>,
    ) -> Result<Option<WhiteningQueryResult>> {
        let snap = {
            let state = self.state.read().unwrap();
            self.resolve_snapshot_locked(&state, options)?
        };
        let Some(w) = &snap.whitening else {
            return Ok(None);
        };
        let Some((q_white, q_white_dot_mu)) = whiten_query(query.as_ref(), w) else {
            return Ok(None);
        };
        Ok(Some(WhiteningQueryResult {
            q_white: Float32Array::new(q_white),
            q_white_dot_mu,
        }))
    }

    /// Point-lookup alive vectors for only the requested IDs (e.g. top-5 Rocchio anchors).
    #[napi]
    pub fn get_vectors_by_ids(
        &self,
        ids: Vec<String>,
        options: Option<SnapshotOptions>,
    ) -> Result<Vec<Option<Float32Array>>> {
        let (snap, part_hints) = {
            let state = self.state.read().unwrap();
            let snap = self.resolve_snapshot_locked(&state, options)?;
            let hints = if snap.revision == state.latest_revision {
                let mut map: HashMap<usize, Vec<(usize, String)>> = HashMap::new();
                for (idx, id) in ids.iter().enumerate() {
                    if let Some(&(_slot, part)) = state.id_to_slot.get(id) {
                        map.entry(part).or_default().push((idx, id.clone()));
                    }
                }
                Some(map)
            } else {
                None
            };
            (snap, hints)
        };
        let mut out: Vec<Option<Float32Array>> = (0..ids.len()).map(|_| None).collect();
        if ids.is_empty() {
            return Ok(out);
        }
        let dims = snap.dims;
        let split = match snap.mrl_prefix_dim {
            Some(p) if p > 0 && p < dims => Some((p, dims - p)),
            _ => None,
        };
        let has_deletes = snap.delete_bitset.deleted_count() > 0;
        let live_guard = snap.live_forget_fence.read().unwrap();
        let has_fence = !snap.forget_fence.is_empty() || !live_guard.is_empty();

        let visit_part = |part: &PartitionSegment,
                          wanted: &HashMap<&str, Vec<usize>>,
                          dst: &mut [Option<Float32Array>]| {
            for batch in part.batches.iter() {
                let n = batch.num_rows();
                if n == 0 {
                    continue;
                }
                let slots = batch.column(0).as_any().downcast_ref::<ArrowI32>().unwrap();
                let id_col = batch.column(1).as_any().downcast_ref::<StringArray>().unwrap();
                match split {
                    Some((p, tail)) => {
                        let pl = batch.column(7).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                        let tl = batch.column(8).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                        let pv = pl.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                        let tv = tl.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                        let p_off = pl.offset() * p;
                        let t_off = tl.offset() * tail;
                        for r in 0..n {
                            let id = id_col.value(r);
                            let Some(positions) = wanted.get(id) else {
                                continue;
                            };
                            let slot = slots.value(r);
                            if slot < 0 || (has_deletes && snap.delete_bitset.is_deleted(slot as usize)) {
                                continue;
                            }
                            if has_fence && (snap.forget_fence.contains(id) || live_guard.contains(id)) {
                                continue;
                            }
                            let mut full = Vec::with_capacity(dims);
                            full.extend_from_slice(&pv[p_off + r * p..p_off + (r + 1) * p]);
                            full.extend_from_slice(&tv[t_off + r * tail..t_off + (r + 1) * tail]);
                            for &pos in positions {
                                dst[pos] = Some(Float32Array::new(full.clone()));
                            }
                        }
                    }
                    None => {
                        let vl = batch.column(7).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                        let vv = vl.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                        let v_off = vl.offset() * dims;
                        for r in 0..n {
                            let id = id_col.value(r);
                            let Some(positions) = wanted.get(id) else {
                                continue;
                            };
                            let slot = slots.value(r);
                            if slot < 0 || (has_deletes && snap.delete_bitset.is_deleted(slot as usize)) {
                                continue;
                            }
                            if has_fence && (snap.forget_fence.contains(id) || live_guard.contains(id)) {
                                continue;
                            }
                            let vec = vv[v_off + r * dims..v_off + (r + 1) * dims].to_vec();
                            for &pos in positions {
                                dst[pos] = Some(Float32Array::new(vec.clone()));
                            }
                        }
                    }
                }
            }
        };

        if let Some(hints) = part_hints {
            for (part_idx, entries) in hints {
                let mut wanted: HashMap<&str, Vec<usize>> = HashMap::with_capacity(entries.len());
                for (pos, id) in &entries {
                    wanted.entry(id.as_str()).or_default().push(*pos);
                }
                if let Some(part) = snap.partitions.get(part_idx) {
                    visit_part(part, &wanted, &mut out);
                }
            }
        } else {
            let mut wanted: HashMap<&str, Vec<usize>> = HashMap::with_capacity(ids.len());
            for (pos, id) in ids.iter().enumerate() {
                wanted.entry(id.as_str()).or_default().push(pos);
            }
            for part in snap.partitions.iter() {
                visit_part(part, &wanted, &mut out);
            }
        }
        Ok(out)
    }

    /// Synchronous AVX2+FMA dot product for only the requested alive IDs (`NaN` for missing/deleted).
    #[napi]
    pub fn score_query_for_ids(
        &self,
        query: Float32Array,
        ids: Vec<String>,
        options: Option<SnapshotOptions>,
        normalize_rows: Option<bool>,
    ) -> Result<Float64Array> {
        let snap = {
            let state = self.state.read().unwrap();
            self.resolve_snapshot_locked(&state, options)?
        };
        let dims = snap.dims;
        if query.len() != dims {
            return Err(Error::from_reason("query vector length mismatch"));
        }
        let mut out = vec![f64::NAN; ids.len()];
        if ids.is_empty() {
            return Ok(Float64Array::new(out));
        }
        let mut wanted: HashMap<&str, Vec<usize>> = HashMap::with_capacity(ids.len());
        for (pos, id) in ids.iter().enumerate() {
            wanted.entry(id.as_str()).or_default().push(pos);
        }
        let q = query.as_ref();
        // Match normalizeVec followed by the Float64 reduction in the v3
        // Rocchio readout. The public raw dot-product path stays unchanged.
        if normalize_rows == Some(true) {
            whitening::score_normalized(&snap, &wanted, q, &mut out);
            return Ok(Float64Array::new(out));
        }
        let split = match snap.mrl_prefix_dim {
            Some(p) if p > 0 && p < dims => Some((p, dims - p)),
            _ => None,
        };
        let has_deletes = snap.delete_bitset.deleted_count() > 0;
        let live_guard = snap.live_forget_fence.read().unwrap();
        let has_fence = !snap.forget_fence.is_empty() || !live_guard.is_empty();

        for part in snap.partitions.iter() {
            for batch in part.batches.iter() {
                let n = batch.num_rows();
                if n == 0 {
                    continue;
                }
                let slots = batch.column(0).as_any().downcast_ref::<ArrowI32>().unwrap();
                let id_col = batch.column(1).as_any().downcast_ref::<StringArray>().unwrap();
                match split {
                    Some((p, tail)) => {
                        let pl = batch.column(7).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                        let tl = batch.column(8).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                        let pv = pl.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                        let tv = tl.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                        let p_off = pl.offset() * p;
                        let t_off = tl.offset() * tail;
                        for r in 0..n {
                            let id = id_col.value(r);
                            let Some(positions) = wanted.get(id) else {
                                continue;
                            };
                            let slot = slots.value(r);
                            if slot < 0 || (has_deletes && snap.delete_bitset.is_deleted(slot as usize)) {
                                continue;
                            }
                            if has_fence && (snap.forget_fence.contains(id) || live_guard.contains(id)) {
                                continue;
                            }
                            let score = dot_f32(&pv[p_off + r * p..p_off + (r + 1) * p], &q[..p])
                                + dot_f32(&tv[t_off + r * tail..t_off + (r + 1) * tail], &q[p..]);
                            for &pos in positions {
                                out[pos] = score;
                            }
                        }
                    }
                    None => {
                        let vl = batch.column(7).as_any().downcast_ref::<FixedSizeListArray>().unwrap();
                        let vv = vl.values().as_any().downcast_ref::<ArrowF32>().unwrap().values();
                        let v_off = vl.offset() * dims;
                        for r in 0..n {
                            let id = id_col.value(r);
                            let Some(positions) = wanted.get(id) else {
                                continue;
                            };
                            let slot = slots.value(r);
                            if slot < 0 || (has_deletes && snap.delete_bitset.is_deleted(slot as usize)) {
                                continue;
                            }
                            if has_fence && (snap.forget_fence.contains(id) || live_guard.contains(id)) {
                                continue;
                            }
                            let score = dot_f32(&vv[v_off + r * dims..v_off + (r + 1) * dims], q);
                            for &pos in positions {
                                out[pos] = score;
                            }
                        }
                    }
                }
            }
        }
        Ok(Float64Array::new(out))
    }

    fn feedback_snapshot(&self, revision: f64) -> Result<SegmentSnapshot> {
        self.resolve_snapshot_locked(
            &self.state.read().unwrap(),
            Some(SnapshotOptions {
                exact_revision: Some(revision),
                min_revision: None,
            }),
        )
    }

    #[napi]
    pub fn score_query_for_slots(
        &self,
        query: Float32Array,
        slots: Int32Array,
        revision: f64,
    ) -> Result<Float64Array> {
        let snap = self.feedback_snapshot(revision)?;
        if query.len() != snap.dims {
            return Err(Error::from_reason("query vector length mismatch"));
        }
        Ok(Float64Array::new(whitening::score_slots(
            &snap, &slots, &query,
        )))
    }

    #[napi]
    pub fn feedback_mean(
        &self,
        slots: Int32Array,
        next: Int32Array,
        threshold: f64,
        mut bits: Uint8Array,
        revision: f64,
    ) -> Result<Option<Float64Array>> {
        let snap = self.feedback_snapshot(revision)?;
        if slots.is_empty()
            || next.len() != slots.len()
            || bits.len() != slots.len().div_ceil(8)
            || next.iter().any(|&j| j < -1 || j >= slots.len() as i32)
        {
            return Err(Error::from_reason("invalid feedback adjacency"));
        }
        Ok(
            whitening::feedback_mean(&snap, &slots, &next, threshold, &mut bits)
                .map(Float64Array::new),
        )
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn feedback_max(
        &self,
        slots: Int32Array,
        queries: Float32Array,
        offsets: Float64Array,
        sessions: Uint32Array,
        mut out: Float64Array,
        revision: f64,
        rocchio: Option<Float32Array>,
    ) -> Result<bool> {
        let snap = self.feedback_snapshot(revision)?;
        if out.len() != slots.len() * (1 + usize::from(rocchio.is_some()))
            || rocchio.as_ref().is_some_and(|q| q.len() != snap.dims)
            || queries.len() != offsets.len() * snap.dims
            || (!sessions.is_empty() && sessions.len() != slots.len() + offsets.len())
        {
            return Err(Error::from_reason("invalid feedback reduction"));
        }
        Ok(whitening::feedback_max(
            &snap, &slots, &queries, &offsets, &sessions, &mut out, rocchio.as_deref(),
        ))
    }

    /// Resolve once per candidate projection. Only the current revision owns
    /// the mutable ID index. Visibility is checked again by the scan itself.
    #[napi]
    pub fn resolve_slots(&self, ids: Vec<String>, revision: f64) -> Result<Int32Array> {
        let state = self.state.read().unwrap();
        if state.latest_revision as f64 != revision {
            return Err(Error::from_reason("slot index revision changed"));
        }
        Ok(Int32Array::new(
            ids.iter()
                .map(|id| {
                    state
                        .id_to_slot
                        .get(id)
                        .map_or(-1, |&(slot, _)| slot as i32)
                })
                .collect(),
        ))
    }

    /// Estimated cache payload across retained revisions. Shared partitions and
    /// whitening arrays count once. Excludes allocator and runtime overhead.
    #[napi]
    pub fn resident_vector_bytes(&self) -> f64 {
        let state = self.state.read().unwrap();
        let mut partitions = HashSet::new();
        let mut whitening = HashSet::new();
        let mut scales = HashSet::new();
        let mut bytes = 0usize;
        for snap in state.revisions.values() {
            for part in snap.partitions.iter() {
                if partitions.insert(Arc::as_ptr(&part.batches)) {
                    bytes += part.total_rows() * snap.dims * size_of::<f32>();
                }
            }
            if let Some(w) = &snap.whitening {
                if whitening.insert(Arc::as_ptr(w)) {
                    let basis = w.mu.len() + w.pcs.iter().map(Vec::len).sum::<usize>();
                    bytes += (basis + w.inv_norms.len()) * size_of::<f32>();
                }
            }
            if let Some(index) = snap.feedback_locations.get() {
                bytes += index.capacity() * size_of::<[u32; 2]>();
            }
            bytes += snap.feedback_norms.resident_bytes(&mut scales);
        }
        bytes as f64
    }

    /// Called after the final reader releases its lease. Existing plans own
    /// their snapshots independently. Do not wait for V8 to finalize the addon.
    #[napi]
    pub fn release_resident(&self) {
        let mut state = self.state.write().unwrap();
        state.staging = None;
        state.revisions = HashMap::new();
        state.id_to_slot = HashMap::new();
        state.next_slot = 0;
        let snapshot = &mut state.current;
        snapshot.partitions = Arc::new(vec![PartitionSegment {
            batches: Arc::new(Vec::new()),
            sealed_rows: 0,
            growing_rows: 0,
            tombstones_in_partition: 0,
        }; snapshot.partitions.len()]);
        snapshot.delete_bitset = DeleteBitset::empty(0);
        snapshot.feedback_norms = Default::default();
        snapshot.feedback_locations = Default::default();
        snapshot.whitening = None;
        snapshot.total_rows = 0;
    }

    #[napi]
    pub fn stats(&self) -> EngineStats {
        let state = self.state.read().unwrap();
        let growing_rows: usize = state
            .current
            .partitions
            .iter()
            .map(|p| p.growing_rows)
            .sum();
        EngineStats {
            latest_revision: state.latest_revision as f64,
            total_rows: state.current.total_rows as u32,
            deleted_rows: state.current.delete_bitset.deleted_count() as u32,
            partition_count: state.partition_count as u32,
            growing_rows: growing_rows as u32,
            is_split_mrl: state.mrl_prefix_dim.is_some(),
            dims: state.dims as u32,
            mrl_prefix_dim: state.mrl_prefix_dim.map(|p| p as u32),
            retained_revisions: state.revisions.len() as u32,
        }
    }
}

#[napi]
pub fn compute_topology_columns(
    mut columns: Vec<Float64Array>,
    prefix_len: u32,
) -> Result<topology::TopologyColumnsResult> {
    topology::compute_topology(&mut columns, prefix_len as usize)
}
