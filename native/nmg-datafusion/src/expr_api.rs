use std::sync::Arc;

use datafusion::arrow::datatypes::DataType;
use datafusion::common::ScalarValue;
use datafusion::logical_expr::expr::{Alias, Case, Cast, ScalarFunction, Sort, WindowFunction};
use datafusion::logical_expr::{
    col as rs_col, expr::WindowFunctionParams, lit as df_lit, BinaryExpr, Expr, Operator,
    WindowFrame, WindowFrameBound, WindowFrameUnits, WindowFunctionDefinition,
};
use datafusion::functions_aggregate::expr_fn::{avg, count, max, min, sum};
use datafusion::functions_window::expr_fn::{lag, lead};
use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Specification for a lazily-bound custom vector/lexical UDF attached to a DfExpr tree.
#[derive(Clone, Debug)]
pub enum BoundUdf {
    VecDot {
        name: String,
        query: Arc<Vec<f32>>,
    },
    VecDotBatch {
        name: String,
        query_matrix: Arc<Vec<f32>>,
        query_count: usize,
    },
    FtsScatter {
        name: String,
        slots: Arc<Vec<i32>>,
        scores: Arc<Vec<f32>>,
    },
}

/// Direct N-API wrapper around a DataFusion logical `Expr`.
/// Zero JSON IR and zero SQL strings: TS composes real DataFusion expressions directly.
#[napi]
#[derive(Clone)]
pub struct DfExpr {
    pub(crate) inner: Expr,
    pub(crate) udfs: Vec<BoundUdf>,
}

fn merge_udfs(a: &[BoundUdf], b: &[BoundUdf]) -> Vec<BoundUdf> {
    let mut out = Vec::with_capacity(a.len() + b.len());
    out.extend_from_slice(a);
    out.extend_from_slice(b);
    out
}

fn binary(lhs: &DfExpr, op: Operator, rhs: &DfExpr) -> DfExpr {
    DfExpr {
        inner: Expr::BinaryExpr(BinaryExpr::new(
            Box::new(lhs.inner.clone()),
            op,
            Box::new(rhs.inner.clone()),
        )),
        udfs: merge_udfs(&lhs.udfs, &rhs.udfs),
    }
}

fn parse_data_type(name: &str) -> Result<DataType> {
    match name {
        "f64" | "float64" => Ok(DataType::Float64),
        "f32" | "float32" => Ok(DataType::Float32),
        "i64" | "int64" => Ok(DataType::Int64),
        "i32" | "int32" => Ok(DataType::Int32),
        "bool" | "boolean" => Ok(DataType::Boolean),
        "utf8" | "string" => Ok(DataType::Utf8),
        other => Err(Error::from_reason(format!("unsupported cast target type: {other}"))),
    }
}

fn math_fn(name: &str, args: Vec<Expr>, udfs: Vec<BoundUdf>) -> Result<DfExpr> {
    let udf = match name {
        "exp" => datafusion::functions::math::exp(),
        "ln" | "log" => datafusion::functions::math::ln(),
        "sqrt" => datafusion::functions::math::sqrt(),
        "abs" => datafusion::functions::math::abs(),
        "pow" => datafusion::functions::math::power(),
        "coalesce" => datafusion::functions::core::coalesce(),
        other => return Err(Error::from_reason(format!("unknown math/core function: {other}"))),
    };
    Ok(DfExpr {
        inner: Expr::ScalarFunction(ScalarFunction::new_udf(udf, args)),
        udfs,
    })
}

#[napi]
impl DfExpr {
    #[napi]
    pub fn add(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Plus, other)
    }

    #[napi]
    pub fn sub(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Minus, other)
    }

    #[napi]
    pub fn mul(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Multiply, other)
    }

    #[napi]
    pub fn div(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Divide, other)
    }

    #[napi]
    pub fn neg(&self) -> DfExpr {
        DfExpr {
            inner: Expr::Negative(Box::new(self.inner.clone())),
            udfs: self.udfs.clone(),
        }
    }

    #[napi]
    pub fn pow(&self, exponent: &DfExpr) -> Result<DfExpr> {
        math_fn(
            "pow",
            vec![self.inner.clone(), exponent.inner.clone()],
            merge_udfs(&self.udfs, &exponent.udfs),
        )
    }

    #[napi]
    pub fn eq(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Eq, other)
    }

    #[napi]
    pub fn ne(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::NotEq, other)
    }

    #[napi]
    pub fn gt(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Gt, other)
    }

    #[napi]
    pub fn ge(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::GtEq, other)
    }

    #[napi]
    pub fn lt(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Lt, other)
    }

    #[napi]
    pub fn le(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::LtEq, other)
    }

    #[napi]
    pub fn and(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::And, other)
    }

    #[napi]
    pub fn or(&self, other: &DfExpr) -> DfExpr {
        binary(self, Operator::Or, other)
    }

    #[napi]
    pub fn not(&self) -> DfExpr {
        DfExpr {
            inner: Expr::Not(Box::new(self.inner.clone())),
            udfs: self.udfs.clone(),
        }
    }

    #[napi]
    pub fn exp(&self) -> Result<DfExpr> {
        math_fn("exp", vec![self.inner.clone()], self.udfs.clone())
    }

    #[napi]
    pub fn log(&self) -> Result<DfExpr> {
        math_fn("log", vec![self.inner.clone()], self.udfs.clone())
    }

    #[napi]
    pub fn sqrt(&self) -> Result<DfExpr> {
        math_fn("sqrt", vec![self.inner.clone()], self.udfs.clone())
    }

    #[napi]
    pub fn abs(&self) -> Result<DfExpr> {
        math_fn("abs", vec![self.inner.clone()], self.udfs.clone())
    }

    #[napi]
    pub fn fill_null(&self, fallback: &DfExpr) -> Result<DfExpr> {
        math_fn(
            "coalesce",
            vec![self.inner.clone(), fallback.inner.clone()],
            merge_udfs(&self.udfs, &fallback.udfs),
        )
    }

    #[napi]
    pub fn cast(&self, target_type: String) -> Result<DfExpr> {
        let dt = parse_data_type(&target_type)?;
        Ok(DfExpr {
            inner: Expr::Cast(Cast::new(Box::new(self.inner.clone()), dt)),
            udfs: self.udfs.clone(),
        })
    }

    #[napi]
    pub fn clip(&self, lo: f64, hi: f64) -> DfExpr {
        let x = self.inner.clone();
        let low_expr = df_lit(lo);
        let hi_expr = df_lit(hi);
        let lt_low = Expr::BinaryExpr(BinaryExpr::new(
            Box::new(x.clone()),
            Operator::Lt,
            Box::new(low_expr.clone()),
        ));
        let gt_hi = Expr::BinaryExpr(BinaryExpr::new(
            Box::new(x.clone()),
            Operator::Gt,
            Box::new(hi_expr.clone()),
        ));
        DfExpr {
            inner: Expr::Case(Case::new(
                None,
                vec![
                    (Box::new(lt_low), Box::new(low_expr)),
                    (Box::new(gt_hi), Box::new(hi_expr)),
                ],
                Some(Box::new(x)),
            )),
            udfs: self.udfs.clone(),
        }
    }

    #[napi]
    pub fn alias(&self, name: String) -> DfExpr {
        DfExpr {
            inner: Expr::Alias(Alias::new(self.inner.clone(), None::<&str>, name)),
            udfs: self.udfs.clone(),
        }
    }
}

#[napi]
pub fn df_col(name: String) -> DfExpr {
    DfExpr {
        inner: rs_col(name),
        udfs: vec![],
    }
}

#[napi]
pub fn df_lit_f64(value: f64) -> DfExpr {
    DfExpr {
        inner: df_lit(value),
        udfs: vec![],
    }
}

#[napi]
pub fn df_lit_i64(value: i64) -> DfExpr {
    DfExpr {
        inner: df_lit(value),
        udfs: vec![],
    }
}

#[napi]
pub fn df_lit_i32(value: i32) -> DfExpr {
    DfExpr {
        inner: df_lit(value),
        udfs: vec![],
    }
}

#[napi]
pub fn df_lit_str(value: String) -> DfExpr {
    DfExpr {
        inner: df_lit(value),
        udfs: vec![],
    }
}

#[napi]
pub fn df_lit_bool(value: bool) -> DfExpr {
    DfExpr {
        inner: df_lit(value),
        udfs: vec![],
    }
}

#[napi]
pub fn df_when(cond: &DfExpr, then_expr: &DfExpr, else_expr: &DfExpr) -> DfExpr {
    let mut udfs = merge_udfs(&cond.udfs, &then_expr.udfs);
    udfs.extend_from_slice(&else_expr.udfs);
    DfExpr {
        inner: Expr::Case(Case::new(
            None,
            vec![(Box::new(cond.inner.clone()), Box::new(then_expr.inner.clone()))],
            Some(Box::new(else_expr.inner.clone())),
        )),
        udfs,
    }
}

#[napi]
pub fn df_coalesce(exprs: Vec<&DfExpr>) -> Result<DfExpr> {
    let mut args = Vec::with_capacity(exprs.len());
    let mut udfs = Vec::new();
    for e in exprs {
        args.push(e.inner.clone());
        udfs.extend_from_slice(&e.udfs);
    }
    math_fn("coalesce", args, udfs)
}

/// Aggregate expression helpers for `groupBy`.
#[napi]
pub fn df_agg(kind: String, expr: &DfExpr) -> Result<DfExpr> {
    let inner = match kind.as_str() {
        "max" => max(expr.inner.clone()),
        "min" => min(expr.inner.clone()),
        "sum" => sum(expr.inner.clone()),
        "avg" => avg(expr.inner.clone()),
        "count" => count(expr.inner.clone()),
        other => return Err(Error::from_reason(format!("unknown aggregate: {other}"))),
    };
    Ok(DfExpr {
        inner,
        udfs: expr.udfs.clone(),
    })
}

/// Parse window frame bound strings: "unbounded", "current", or signed integer offset (e.g. -1, 0, 1).
fn parse_frame_bound(is_start: bool, spec: Option<i64>, units: WindowFrameUnits) -> WindowFrameBound {
    match spec {
        None => {
            if is_start {
                WindowFrameBound::Preceding(match units {
                    WindowFrameUnits::Range => ScalarValue::Int64(None),
                    WindowFrameUnits::Rows | WindowFrameUnits::Groups => ScalarValue::UInt64(None),
                })
            } else {
                WindowFrameBound::Following(match units {
                    WindowFrameUnits::Range => ScalarValue::Int64(None),
                    WindowFrameUnits::Rows | WindowFrameUnits::Groups => ScalarValue::UInt64(None),
                })
            }
        }
        Some(0) => WindowFrameBound::CurrentRow,
        Some(v) if v < 0 => {
            let mag = (-v) as u64;
            WindowFrameBound::Preceding(match units {
                WindowFrameUnits::Range => ScalarValue::Int64(Some(mag as i64)),
                WindowFrameUnits::Rows | WindowFrameUnits::Groups => ScalarValue::UInt64(Some(mag)),
            })
        }
        Some(v) => {
            let mag = v as u64;
            WindowFrameBound::Following(match units {
                WindowFrameUnits::Range => ScalarValue::Int64(Some(mag as i64)),
                WindowFrameUnits::Rows | WindowFrameUnits::Groups => ScalarValue::UInt64(Some(mag)),
            })
        }
    }
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct WindowSpec {
    /// "lag" | "lead" | "max" | "min" | "sum" | "avg"
    pub func: String,
    pub offset: Option<i32>,
    pub partition_by: Vec<String>,
    /// Each entry is column name; descending flags in `order_desc`.
    pub order_by: Vec<String>,
    pub order_desc: Option<Vec<bool>>,
    /// Optional frame units: "rows" | "range"
    pub frame_units: Option<String>,
    /// Preceding/following integer offset; omit/null for unbounded.
    pub frame_start: Option<i64>,
    pub frame_end: Option<i64>,
}

#[napi]
pub fn df_window(expr: &DfExpr, spec: WindowSpec) -> Result<DfExpr> {
    let partition_by: Vec<Expr> = spec.partition_by.iter().map(|c| rs_col(c)).collect();
    let order_by: Vec<Sort> = spec
        .order_by
        .iter()
        .enumerate()
        .map(|(idx, c)| {
            let desc = spec
                .order_desc
                .as_ref()
                .and_then(|v| v.get(idx))
                .copied()
                .unwrap_or(false);
            Sort::new(rs_col(c), !desc, false)
        })
        .collect();

    let (fun, args) = match spec.func.as_str() {
        "lag" => {
            let off = spec.offset.unwrap_or(1) as i64;
            let raw = lag(expr.inner.clone(), Some(off), None);
            match raw {
                Expr::WindowFunction(wf) => (wf.fun, wf.params.args),
                _ => return Err(Error::from_reason("unexpected lag expr shape")),
            }
        }
        "lead" => {
            let off = spec.offset.unwrap_or(1) as i64;
            let raw = lead(expr.inner.clone(), Some(off), None);
            match raw {
                Expr::WindowFunction(wf) => (wf.fun, wf.params.args),
                _ => return Err(Error::from_reason("unexpected lead expr shape")),
            }
        }
        "max" => (
            WindowFunctionDefinition::AggregateUDF(datafusion::functions_aggregate::min_max::max_udaf()),
            vec![expr.inner.clone()],
        ),
        "min" => (
            WindowFunctionDefinition::AggregateUDF(datafusion::functions_aggregate::min_max::min_udaf()),
            vec![expr.inner.clone()],
        ),
        "sum" => (
            WindowFunctionDefinition::AggregateUDF(datafusion::functions_aggregate::sum::sum_udaf()),
            vec![expr.inner.clone()],
        ),
        "avg" => (
            WindowFunctionDefinition::AggregateUDF(datafusion::functions_aggregate::average::avg_udaf()),
            vec![expr.inner.clone()],
        ),
        other => return Err(Error::from_reason(format!("unknown window function: {other}"))),
    };

    let units = match spec.frame_units.as_deref() {
        Some("range") => WindowFrameUnits::Range,
        _ => WindowFrameUnits::Rows,
    };
    let window_frame = if spec.frame_units.is_some() {
        WindowFrame::new_bounds(
            units,
            parse_frame_bound(true, spec.frame_start, units),
            parse_frame_bound(false, spec.frame_end, units),
        )
    } else if matches!(spec.func.as_str(), "lag" | "lead") || order_by.is_empty() {
        WindowFrame::new(None)
    } else {
        WindowFrame::new(Some(false))
    };

    Ok(DfExpr {
        inner: Expr::WindowFunction(Box::new(WindowFunction {
            fun,
            params: WindowFunctionParams {
                args,
                partition_by,
                order_by,
                window_frame,
                filter: None,
                null_treatment: None,
                distinct: false,
            },
        })),
        udfs: expr.udfs.clone(),
    })
}

/// Bind a single-query dot product expression over `vec` (or split `[vec_p, vec_t]`).
/// When `is_split_mrl` is true, pass placeholder args referencing `vec_p` & `vec_t`.
#[napi]
pub fn df_vec_dot(query: Float32Array, is_split_mrl: bool) -> DfExpr {
    let q_arc = Arc::new(query.to_vec());
    let name = format!("__nmg_vec_dot_{}", q_arc.len());
    let args = if is_split_mrl {
        vec![rs_col("vec_p"), rs_col("vec_t")]
    } else {
        vec![rs_col("vec")]
    };
    // Placeholder UDF replaced/registered against the concrete snapshot dims at execution time.
    let placeholder_udf = datafusion::logical_expr::create_udf(
        &name,
        args.iter()
            .map(|_| DataType::Float32)
            .collect(),
        DataType::Float64,
        datafusion::logical_expr::Volatility::Volatile,
        Arc::new(|_| Err(datafusion::common::DataFusionError::Internal("unbound udf".into()))),
    );
    DfExpr {
        inner: Expr::ScalarFunction(ScalarFunction::new_udf(Arc::new(placeholder_udf), args)),
        udfs: vec![BoundUdf::VecDot {
            name,
            query: q_arc,
        }],
    }
}

/// Bind a batched GEMM-style dot product expression (single scan for Q queries).
#[napi]
pub fn df_vec_dot_batch(
    query_matrix: Float32Array,
    query_count: u32,
    is_split_mrl: bool,
) -> DfExpr {
    let qm_arc = Arc::new(query_matrix.to_vec());
    let q_count = query_count as usize;
    let name = format!("__nmg_vec_dot_batch_{q_count}");
    let args = if is_split_mrl {
        vec![rs_col("vec_p"), rs_col("vec_t")]
    } else {
        vec![rs_col("vec")]
    };
    let out_field = Arc::new(datafusion::arrow::datatypes::Field::new(
        "item",
        DataType::Float64,
        false,
    ));
    let placeholder_udf = datafusion::logical_expr::create_udf(
        &name,
        args.iter().map(|_| DataType::Float32).collect(),
        DataType::FixedSizeList(out_field, q_count as i32),
        datafusion::logical_expr::Volatility::Volatile,
        Arc::new(|_| Err(datafusion::common::DataFusionError::Internal("unbound udf".into()))),
    );
    DfExpr {
        inner: Expr::ScalarFunction(ScalarFunction::new_udf(Arc::new(placeholder_udf), args)),
        udfs: vec![BoundUdf::VecDotBatch {
            name,
            query_matrix: qm_arc,
            query_count: q_count,
        }],
    }
}

/// Bind a sparse BM25 scatter expression from parallel `(slots, scores)` hit arrays.
#[napi]
pub fn df_fts_scatter(slots: Int32Array, scores: Float32Array) -> DfExpr {
    let sl_arc = Arc::new(slots.to_vec());
    let sc_arc = Arc::new(scores.to_vec());
    let name = format!("__nmg_fts_scatter_{}", sl_arc.len());
    let placeholder_udf = datafusion::logical_expr::create_udf(
        &name,
        vec![DataType::Int32],
        DataType::Float64,
        datafusion::logical_expr::Volatility::Volatile,
        Arc::new(|_| Err(datafusion::common::DataFusionError::Internal("unbound udf".into()))),
    );
    DfExpr {
        inner: Expr::ScalarFunction(ScalarFunction::new_udf(
            Arc::new(placeholder_udf),
            vec![rs_col("slot")],
        )),
        udfs: vec![BoundUdf::FtsScatter {
            name,
            slots: sl_arc,
            scores: sc_arc,
        }],
    }
}
