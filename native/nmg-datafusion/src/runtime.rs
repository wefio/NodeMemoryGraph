use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use datafusion::execution::disk_manager::DiskManagerBuilder;
use datafusion::execution::memory_pool::FairSpillPool;
use datafusion::execution::runtime_env::{RuntimeEnv, RuntimeEnvBuilder};

/// Cooperative cancellation token shared across a single query's operators.
/// Each custom scan and vector UDF checks `is_cancelled()` every RecordBatch.
#[derive(Clone, Debug, Default)]
pub struct CancelToken {
    cancelled: Arc<AtomicBool>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    #[inline]
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    #[inline]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// Build a DataFusion RuntimeEnv configured with FairSpillPool and a local disk spill directory.
pub fn build_runtime_env(
    memory_limit_bytes: usize,
    spill_dir: Option<PathBuf>,
) -> datafusion::common::Result<Arc<RuntimeEnv>> {
    let mut disk_builder = DiskManagerBuilder::default();
    if let Some(dir) = spill_dir {
        disk_builder = disk_builder.with_mode(
            datafusion::execution::disk_manager::DiskManagerMode::Directories(vec![dir]),
        );
    }
    let pool = Arc::new(FairSpillPool::new(memory_limit_bytes));
    RuntimeEnvBuilder::new()
        .with_memory_pool(pool)
        .with_disk_manager_builder(disk_builder)
        .build_arc()
}
