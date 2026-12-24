use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;
use futures::TryStreamExt;

use datafusion::arrow::array::{
    Array, FixedSizeListArray, Float64Array as ArrowF64, Int32Array as ArrowI32,
    Int64Array as ArrowI64, StringArray,
};
use datafusion::arrow::datatypes::DataType;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::logical_expr::{expr::ScalarFunction, expr::Sort, Expr, JoinType, LogicalPlan, LogicalPlanBuilder};
use datafusion::physical_plan::displayable;
use datafusion::prelude::{SessionConfig, SessionContext};
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::expr_api::{BoundUdf, DfExpr};
use crate::runtime::CancelToken;
use crate::segment::{ClusteredSegmentTable, SegmentSnapshot};
use datafusion::execution::runtime_env::RuntimeEnv;
use crate::vec_ops::{
    make_fts_scatter_udf, make_vec_dot_batch_split_udf, make_vec_dot_batch_udf,
    make_vec_dot_split_udf, make_vec_dot_udf, make_white_inv_norm_udf,
};

#[napi(object)]
#[derive(Clone, Debug)]
pub struct QueryTimingBreakdown {
    pub ts_build_ms: f64,
    pub plan_build_ms: f64,
    pub optimize_ms: f64,
    pub physical_plan_ms: f64,
    pub execute_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ExplainOutput {
    pub operators: Vec<String>,
    pub has_sort_exec: bool,
    pub has_repartition_exec: bool,
    pub formatted: String,
}

#[napi(object)]
pub struct ExtraF64Column {
    pub name: String,
    pub values: Float64Array,
}

#[napi(object)]
pub struct BatchScoresColumn {
    pub name: String,
    pub query_count: u32,
    /// Flat row-major matrix: rows * query_count
    pub values: Float64Array,
}

#[napi(object)]
pub struct CollectResult {
    pub row_count: u32,
    pub slot: Option<Int32Array>,
    pub id: Option<Vec<String>>,
    pub session_id: Option<Vec<String>>,
    pub turn_ord: Option<Int32Array>,
    pub ts_ms: Option<Vec<f64>>,
    pub extra_f64: Vec<ExtraF64Column>,
    pub batch_scores: Vec<BatchScoresColumn>,
    pub timing: QueryTimingBreakdown,
}

fn extract_windows(
    expr: Expr,
    counter: &mut usize,
    windows: &mut Vec<Expr>,
) -> datafusion::common::Result<Expr> {
    expr.transform_down(|e| match e {
        Expr::WindowFunction(wf) => {
            let alias_name = format!("__nmg_win_{}", *counter);
            *counter += 1;
            windows.push(Expr::WindowFunction(wf).alias(alias_name.clone()));
            Ok(Transformed::yes(datafusion::logical_expr::col(alias_name)))
        }
        other => Ok(Transformed::no(other)),
    })
    .map(|t| t.data)
}

fn apply_project_with_windows(
    mut builder: LogicalPlanBuilder,
    proj_exprs: Vec<Expr>,
    win_counter: &mut usize,
) -> Result<LogicalPlanBuilder> {
    let mut windows = Vec::new();
    let mut rewritten = Vec::with_capacity(proj_exprs.len());
    for e in proj_exprs {
        rewritten.push(
            extract_windows(e, win_counter, &mut windows)
                .map_err(|err| Error::from_reason(err.to_string()))?,
        );
    }
    if !windows.is_empty() {
        builder = builder
            .window(windows)
            .map_err(|err| Error::from_reason(err.to_string()))?;
    }
    builder
        .project(rewritten)
        .map_err(|err| Error::from_reason(err.to_string()))
}

/// Replace placeholder UDF definitions inside a single Expr with concrete snapshot-bound UDFs.
fn bind_udfs_in_expr(
    expr: Expr,
    udf_map: &HashMap<String, Arc<datafusion::logical_expr::ScalarUDF>>,
) -> datafusion::common::Result<Expr> {
    expr.transform_down(|e| match e {
        Expr::ScalarFunction(sf) => {
            if let Some(real_udf) = udf_map.get(sf.name()) {
                Ok(Transformed::yes(Expr::ScalarFunction(
                    ScalarFunction::new_udf(real_udf.clone(), sf.args),
                )))
            } else {
                Ok(Transformed::no(Expr::ScalarFunction(sf)))
            }
        }
        other => Ok(Transformed::no(other)),
    })
    .map(|t| t.data)
}

fn build_concrete_udfs(
    specs: &[BoundUdf],
    dims: usize,
    mrl_prefix_dim: Option<usize>,
    cancel: &CancelToken,
) -> HashMap<String, Arc<datafusion::logical_expr::ScalarUDF>> {
    let split = match mrl_prefix_dim {
        Some(p) if p > 0 && p < dims => Some((p, dims - p)),
        _ => None,
    };
    let mut map = HashMap::new();
    for spec in specs {
        match spec {
            BoundUdf::VecDot { name, query } => {
                if map.contains_key(name) {
                    continue;
                }
                let udf = match split {
                    Some((p, t)) => make_vec_dot_split_udf(name, p, t, query.clone(), cancel.clone()),
                    None => make_vec_dot_udf(name, dims, query.clone(), cancel.clone()),
                };
                map.insert(name.clone(), Arc::new(udf));
            }
            BoundUdf::VecDotBatch {
                name,
                query_matrix,
                query_count,
            } => {
                if map.contains_key(name) {
                    continue;
                }
                let udf = match split {
                    Some((p, t)) => make_vec_dot_batch_split_udf(
                        name,
                        p,
                        t,
                        query_matrix.clone(),
                        *query_count,
                        cancel.clone(),
                    ),
                    None => make_vec_dot_batch_udf(
                        name,
                        dims,
                        query_matrix.clone(),
                        *query_count,
                        cancel.clone(),
                    ),
                };
                map.insert(name.clone(), Arc::new(udf));
            }
            BoundUdf::FtsScatter {
                name,
                slots,
                scores,
            } => {
                if map.contains_key(name) {
                    continue;
                }
                let udf = make_fts_scatter_udf(name, slots.clone(), scores.clone(), cancel.clone());
                map.insert(name.clone(), Arc::new(udf));
            }
        }
    }
    map
}

#[derive(Clone)]
enum PlanStep {
    Filter(DfExpr),
    WithColumn { name: String, expr: DfExpr },
    WithWhiteInvNorm { name: String },
    Select(Vec<DfExpr>),
    Join {
        right: Box<DfPlan>,
        left_keys: Vec<String>,
        right_keys: Vec<String>,
        join_type: String,
    },
    GroupBy {
        keys: Vec<DfExpr>,
        aggs: Vec<DfExpr>,
    },
    Sort {
        exprs: Vec<(DfExpr, bool)>,
    },
    Limit(usize),
}

#[napi(object)]
pub struct SlotScores {
    pub raw: Float64Array,
    pub white: Option<Float64Array>,
}

/// Direct N-API wrapper around DataFusion `LogicalPlanBuilder`.
#[napi]
#[derive(Clone)]
pub struct DfPlan {
    // All builder steps share one lease, including temporary JS wrappers.
    snapshot: Arc<std::sync::Mutex<Option<SegmentSnapshot>>>,
    steps: Vec<PlanStep>,
    created_at: Instant,
    memory_limit_bytes: usize,
    runtime_env: Arc<RuntimeEnv>,
    cancel: CancelToken,
}

impl DfPlan {
    pub fn from_snapshot(
        snapshot: SegmentSnapshot,
        memory_limit_bytes: usize,
        runtime_env: Arc<RuntimeEnv>,
        cancel: CancelToken,
    ) -> Self {
        Self {
            snapshot: Arc::new(std::sync::Mutex::new(Some(snapshot))),
            steps: vec![],
            created_at: Instant::now(),
            memory_limit_bytes,
            runtime_env,
            cancel,
        }
    }

    fn pinned_snapshot(&self) -> Result<SegmentSnapshot> {
        self.snapshot.lock().unwrap_or_else(|e| e.into_inner())
            .clone().ok_or_else(|| Error::from_reason("query snapshot released"))
    }

    fn push_step(&self, step: PlanStep) -> DfPlan {
        let mut next = self.clone();
        next.steps.push(step);
        next
    }

    fn collect_udfs(&self, out: &mut Vec<BoundUdf>) {
        for step in &self.steps {
            match step {
                PlanStep::Filter(e) => out.extend_from_slice(&e.udfs),
                PlanStep::WithColumn { expr, .. } => out.extend_from_slice(&expr.udfs),
                PlanStep::WithWhiteInvNorm { .. } => {}
                PlanStep::Select(es) => {
                    for e in es {
                        out.extend_from_slice(&e.udfs);
                    }
                }
                PlanStep::Join { right, .. } => right.collect_udfs(out),
                PlanStep::GroupBy { keys, aggs } => {
                    for e in keys.iter().chain(aggs.iter()) {
                        out.extend_from_slice(&e.udfs);
                    }
                }
                PlanStep::Sort { exprs } => {
                    for (e, _) in exprs {
                        out.extend_from_slice(&e.udfs);
                    }
                }
                PlanStep::Limit(_) => {}
            }
        }
    }

    async fn build_logical_plan(
        &self,
        ctx: &SessionContext,
        table_counter: &mut usize,
        udf_map: &HashMap<String, Arc<datafusion::logical_expr::ScalarUDF>>,
    ) -> Result<LogicalPlan> {
        let bind = |e: &DfExpr| -> Result<Expr> {
            bind_udfs_in_expr(e.inner.clone(), udf_map)
                .map_err(|err| Error::from_reason(err.to_string()))
        };
        let table_name = format!("__nmg_seg_{}", *table_counter);
        *table_counter += 1;
        let snapshot = self.pinned_snapshot()?;
        let provider = Arc::new(ClusteredSegmentTable::new(
            snapshot.clone(),
            self.cancel.clone(),
        ));
        ctx.register_table(&table_name, provider)
            .map_err(|e| Error::from_reason(e.to_string()))?;

        let source = ctx
            .table_provider(&table_name)
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let mut builder = LogicalPlanBuilder::scan(
            table_name,
            datafusion::datasource::provider_as_source(source),
            None,
        )
        .map_err(|e| Error::from_reason(e.to_string()))?;

        let mut win_counter = 0_usize;
        for step in &self.steps {
            builder = match step {
                PlanStep::Filter(e) => builder
                    .filter(bind(e)?)
                    .map_err(|err| Error::from_reason(err.to_string()))?,
                PlanStep::WithColumn { name, expr } => {
                    let bound = bind(expr)?;
                    let mut proj: Vec<Expr> = builder
                        .schema()
                        .columns()
                        .into_iter()
                        .map(Expr::Column)
                        .collect();
                    proj.push(bound.alias(name.clone()));
                    apply_project_with_windows(builder, proj, &mut win_counter)?
                }
                PlanStep::WithWhiteInvNorm { name } => {
                    let mut proj: Vec<Expr> = builder
                        .schema()
                        .columns()
                        .into_iter()
                        .map(Expr::Column)
                        .collect();
                    let val_expr = match &snapshot.whitening {
                        Some(w) => {
                            let udf = Arc::new(make_white_inv_norm_udf(
                                &format!("__nmg_winv_{name}"),
                                w.inv_norms.clone(),
                            ));
                            Expr::ScalarFunction(ScalarFunction::new_udf(
                                udf,
                                vec![datafusion::logical_expr::col("slot")],
                            ))
                        }
                        None => datafusion::logical_expr::lit(0.0_f64),
                    };
                    proj.push(val_expr.alias(name.clone()));
                    builder
                        .project(proj)
                        .map_err(|err| Error::from_reason(err.to_string()))?
                }
                PlanStep::Select(exprs) => {
                    let mut proj = Vec::with_capacity(exprs.len());
                    for e in exprs {
                        proj.push(bind(e)?);
                    }
                    apply_project_with_windows(builder, proj, &mut win_counter)?
                }
                PlanStep::Join {
                    right,
                    left_keys,
                    right_keys,
                    join_type,
                } => {
                    let right_plan = Box::pin(right.build_logical_plan(ctx, table_counter, udf_map)).await?;
                    let jt = match join_type.as_str() {
                        "inner" => JoinType::Inner,
                        "left" => JoinType::Left,
                        "right" => JoinType::Right,
                        "semi" => JoinType::LeftSemi,
                        "anti" => JoinType::LeftAnti,
                        other => {
                            return Err(Error::from_reason(format!("unsupported join type: {other}")))
                        }
                    };
                    builder
                        .join(
                            right_plan,
                            jt,
                            (left_keys.clone(), right_keys.clone()),
                            None,
                        )
                        .map_err(|err| Error::from_reason(err.to_string()))?
                }
                PlanStep::GroupBy { keys, aggs } => {
                    let mut k_exprs = Vec::with_capacity(keys.len());
                    for e in keys {
                        k_exprs.push(bind(e)?);
                    }
                    let mut a_exprs = Vec::with_capacity(aggs.len());
                    for e in aggs {
                        a_exprs.push(bind(e)?);
                    }
                    builder
                        .aggregate(k_exprs, a_exprs)
                        .map_err(|err| Error::from_reason(err.to_string()))?
                }
                PlanStep::Sort { exprs } => {
                    let mut sort_exprs = Vec::with_capacity(exprs.len());
                    for (e, desc) in exprs {
                        sort_exprs.push(Sort::new(bind(e)?, !*desc, false));
                    }
                    builder
                        .sort(sort_exprs)
                        .map_err(|err| Error::from_reason(err.to_string()))?
                }
                PlanStep::Limit(n) => builder
                    .limit(0, Some(*n))
                    .map_err(|err| Error::from_reason(err.to_string()))?,
            };
        }

        builder
            .build()
            .map_err(|err| Error::from_reason(err.to_string()))
    }

    fn make_session_context(&self, snapshot: &SegmentSnapshot) -> Result<SessionContext> {
        let part_count = snapshot.partitions.len().max(1);
        let default_res = 10 * 1024 * 1024;
        let scaled_res = (self.memory_limit_bytes / (part_count * 4)).max(256 * 1024);
        let config = SessionConfig::new()
            .with_target_partitions(part_count)
            .with_sort_spill_reservation_bytes(default_res.min(scaled_res));
        // Reuse the engine-wide shared RuntimeEnv + FairSpillPool across all queries.
        Ok(SessionContext::new_with_config_rt(config, self.runtime_env.clone()))
    }

    async fn compile(&self) -> Result<(SessionContext, Arc<dyn datafusion::physical_plan::ExecutionPlan>, QueryTimingBreakdown)> {
        let ts_build_ms = self.created_at.elapsed().as_secs_f64() * 1000.0;
        let t_plan = Instant::now();
        let snapshot = self.pinned_snapshot()?;
        let ctx = self.make_session_context(&snapshot)?;
        let mut udf_specs = Vec::new();
        self.collect_udfs(&mut udf_specs);
        let udf_map = build_concrete_udfs(
            &udf_specs,
            snapshot.dims,
            snapshot.mrl_prefix_dim,
            &self.cancel,
        );
        let mut counter = 0_usize;
        let logical = self.build_logical_plan(&ctx, &mut counter, &udf_map).await?;
        let plan_build_ms = t_plan.elapsed().as_secs_f64() * 1000.0;

        let state = ctx.state();
        let t_opt = Instant::now();
        let optimized = state
            .optimize(&logical)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let optimize_ms = t_opt.elapsed().as_secs_f64() * 1000.0;

        let t_phys = Instant::now();
        let physical = state
            .create_physical_plan(&optimized)
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let physical_plan_ms = t_phys.elapsed().as_secs_f64() * 1000.0;

        Ok((
            ctx,
            physical,
            QueryTimingBreakdown {
                ts_build_ms,
                plan_build_ms,
                optimize_ms,
                physical_plan_ms,
                execute_ms: 0.0,
            },
        ))
    }
}

#[napi]
impl DfPlan {
    #[napi]
    pub fn release_snapshot(&self) {
        self.snapshot.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    #[napi]
    pub fn filter(&self, predicate: &DfExpr) -> DfPlan {
        self.push_step(PlanStep::Filter(predicate.clone()))
    }

    #[napi]
    pub fn with_column(&self, name: String, expr: &DfExpr) -> DfPlan {
        self.push_step(PlanStep::WithColumn {
            name,
            expr: expr.clone(),
        })
    }

    #[napi]
    pub fn with_white_inv_norm(&self, name: String) -> DfPlan {
        self.push_step(PlanStep::WithWhiteInvNorm { name })
    }

    #[napi]
    pub fn select(&self, exprs: Vec<&DfExpr>) -> DfPlan {
        self.push_step(PlanStep::Select(exprs.into_iter().cloned().collect()))
    }

    #[napi]
    pub fn join(
        &self,
        right: &DfPlan,
        left_keys: Vec<String>,
        right_keys: Vec<String>,
        join_type: String,
    ) -> DfPlan {
        self.push_step(PlanStep::Join {
            right: Box::new(right.clone()),
            left_keys,
            right_keys,
            join_type,
        })
    }

    #[napi]
    pub fn group_by(&self, keys: Vec<&DfExpr>, aggs: Vec<&DfExpr>) -> DfPlan {
        self.push_step(PlanStep::GroupBy {
            keys: keys.into_iter().cloned().collect(),
            aggs: aggs.into_iter().cloned().collect(),
        })
    }

    #[napi]
    pub fn sort(&self, exprs: Vec<&DfExpr>, desc: Vec<bool>) -> DfPlan {
        let pairs = exprs
            .into_iter()
            .enumerate()
            .map(|(i, e)| (e.clone(), desc.get(i).copied().unwrap_or(false)))
            .collect();
        self.push_step(PlanStep::Sort { exprs: pairs })
    }

    #[napi]
    pub fn limit(&self, n: u32) -> DfPlan {
        self.push_step(PlanStep::Limit(n as usize))
    }

    #[napi]
    pub async fn explain(&self) -> Result<ExplainOutput> {
        let (_ctx, physical, _timing) = self.compile().await?;
        let formatted = displayable(physical.as_ref()).indent(true).to_string();
        let mut operators = Vec::new();
        let mut has_sort_exec = false;
        let mut has_repartition_exec = false;
        for line in formatted.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let op_name = trimmed.split(':').next().unwrap_or(trimmed).trim();
            if op_name.contains("SortExec")
                && !op_name.contains("SortPreservingMergeExec")
                && !trimmed.contains("TopK(")
            {
                has_sort_exec = true;
            }
            if op_name.contains("RepartitionExec") {
                has_repartition_exec = true;
            }
            operators.push(op_name.to_string());
        }
        Ok(ExplainOutput {
            operators,
            has_sort_exec,
            has_repartition_exec,
            formatted,
        })
    }

    /// Consume the vector projection in Arrow batches. Slots survive filtering,
    /// partition reordering and tombstones. No batch or ID column escapes.
    #[napi]
    pub async fn collect_slot_scores(&self, white_bias: Option<f64>) -> Result<SlotScores> {
        let rows = self.pinned_snapshot()?.total_rows;
        let (ctx, physical, _) = self.compile().await?;
        let mut stream = datafusion::physical_plan::execute_stream(physical, ctx.task_ctx())
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let mut raw = vec![f64::NAN; rows];
        let mut white = white_bias.map(|_| vec![f64::NAN; rows]);
        while let Some(batch) = stream
            .try_next()
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?
        {
            let invalid = || Error::from_reason("invalid vector score projection");
            let col = |name: &str| batch.column_by_name(name).map(|a| a.as_any());
            let slots = col("slot")
                .and_then(|a| a.downcast_ref::<ArrowI32>())
                .ok_or_else(invalid)?;
            if slots.null_count() != 0 || slots.values().iter().any(|&s| s as usize >= rows) {
                return Err(invalid());
            }
            if let (Some(bias), Some(out)) = (white_bias, white.as_mut()) {
                let pair = col("pair")
                    .and_then(|a| a.downcast_ref::<FixedSizeListArray>())
                    .ok_or_else(invalid)?;
                let inv = col("white_inv_norm")
                    .and_then(|a| a.downcast_ref::<ArrowF64>())
                    .ok_or_else(invalid)?;
                if pair.value_length() != 2 {
                    return Err(invalid());
                }
                let vals = pair
                    .values()
                    .as_any()
                    .downcast_ref::<ArrowF64>()
                    .ok_or_else(invalid)?;
                for (i, &slot) in slots.values().iter().enumerate() {
                    if pair.is_null(i) {
                        continue;
                    }
                    let j = pair.value_offset_at(i);
                    if vals.is_valid(j) {
                        raw[slot as usize] = vals.value(j);
                    }
                    if inv.is_valid(i) && vals.is_valid(j + 1) {
                        out[slot as usize] = (vals.value(j + 1) - bias) * inv.value(i);
                    }
                }
            } else {
                let sim = col("sim")
                    .and_then(|a| a.downcast_ref::<ArrowF64>())
                    .ok_or_else(invalid)?;
                for (i, &slot) in slots.values().iter().enumerate() {
                    if sim.is_valid(i) {
                        raw[slot as usize] = sim.value(i);
                    }
                }
            }
        }
        Ok(SlotScores {
            raw: Float64Array::new(raw),
            white: white.map(Float64Array::new),
        })
    }

    #[napi]
    pub async fn collect(&self) -> Result<CollectResult> {
        let (ctx, physical, mut timing) = self.compile().await?;
        let t_exec = Instant::now();
        let batches = datafusion::physical_plan::collect(physical, ctx.task_ctx())
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?;
        timing.execute_ms = t_exec.elapsed().as_secs_f64() * 1000.0;

        let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        if total_rows == 0 || batches.is_empty() {
            return Ok(CollectResult {
                row_count: 0,
                slot: None,
                id: None,
                session_id: None,
                turn_ord: None,
                ts_ms: None,
                extra_f64: vec![],
                batch_scores: vec![],
                timing,
            });
        }

        let schema = batches[0].schema();
        let mut slot_out = None;
        let mut id_out = None;
        let mut sid_out = None;
        let mut turn_out = None;
        let mut ts_out = None;
        let mut extra_f64 = Vec::new();
        let mut batch_scores = Vec::new();

        for (ci, field) in schema.fields().iter().enumerate() {
            let name = field.name().as_str();
            match (name, field.data_type()) {
                ("slot", DataType::Int32) => {
                    let mut v = Vec::with_capacity(total_rows);
                    for b in &batches {
                        let a = b.column(ci).as_any().downcast_ref::<ArrowI32>().unwrap();
                        v.extend_from_slice(a.values());
                    }
                    slot_out = Some(Int32Array::new(v));
                }
                ("id", DataType::Utf8) => {
                    let mut v = Vec::with_capacity(total_rows);
                    for b in &batches {
                        let a = b.column(ci).as_any().downcast_ref::<StringArray>().unwrap();
                        for r in 0..a.len() {
                            v.push(a.value(r).to_string());
                        }
                    }
                    id_out = Some(v);
                }
                ("session_id", DataType::Utf8) => {
                    let mut v = Vec::with_capacity(total_rows);
                    for b in &batches {
                        let a = b.column(ci).as_any().downcast_ref::<StringArray>().unwrap();
                        for r in 0..a.len() {
                            v.push(a.value(r).to_string());
                        }
                    }
                    sid_out = Some(v);
                }
                ("turn_ord", DataType::Int32) => {
                    let mut v = Vec::with_capacity(total_rows);
                    for b in &batches {
                        let a = b.column(ci).as_any().downcast_ref::<ArrowI32>().unwrap();
                        v.extend_from_slice(a.values());
                    }
                    turn_out = Some(Int32Array::new(v));
                }
                ("ts_ms", DataType::Int64) => {
                    let mut v = Vec::with_capacity(total_rows);
                    for b in &batches {
                        let a = b.column(ci).as_any().downcast_ref::<ArrowI64>().unwrap();
                        for r in 0..a.len() {
                            v.push(a.value(r) as f64);
                        }
                    }
                    ts_out = Some(v);
                }
                (_, DataType::Float64) => {
                    let mut v = Vec::with_capacity(total_rows);
                    for b in &batches {
                        let a = b.column(ci).as_any().downcast_ref::<ArrowF64>().unwrap();
                        for r in 0..a.len() {
                            v.push(if a.is_null(r) { f64::NAN } else { a.value(r) });
                        }
                    }
                    extra_f64.push(ExtraF64Column {
                        name: name.to_string(),
                        values: Float64Array::new(v),
                    });
                }
                (_, DataType::FixedSizeList(inner, q_len))
                    if matches!(inner.data_type(), DataType::Float64) =>
                {
                    let q_count = *q_len as usize;
                    let mut flat = Vec::with_capacity(total_rows * q_count);
                    for b in &batches {
                        let list = b
                            .column(ci)
                            .as_any()
                            .downcast_ref::<FixedSizeListArray>()
                            .unwrap();
                        let vals = list
                            .values()
                            .as_any()
                            .downcast_ref::<ArrowF64>()
                            .unwrap();
                        let start = list.offset() * q_count;
                        let end = start + list.len() * q_count;
                        flat.extend_from_slice(&vals.values()[start..end]);
                    }
                    batch_scores.push(BatchScoresColumn {
                        name: name.to_string(),
                        query_count: *q_len as u32,
                        values: Float64Array::new(flat),
                    });
                }
                _ => {}
            }
        }

        Ok(CollectResult {
            row_count: total_rows as u32,
            slot: slot_out,
            id: id_out,
            session_id: sid_out,
            turn_ord: turn_out,
            ts_ms: ts_out,
            extra_f64,
            batch_scores,
            timing,
        })
    }
}
