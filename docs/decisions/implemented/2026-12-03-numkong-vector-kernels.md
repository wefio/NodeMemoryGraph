# Load NumKong platform packages directly for vector retrieval

[中文](2026-12-03-numkong-vector-kernels.zh-CN.md) · [Terms used](2026-12-03-numkong-vector-kernels.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

A SQLite cache hit still scores every vector in JavaScript. Calling a native dot
kernel per row pays the JavaScript-to-native transition for each candidate. The
NumKong npm wrapper also invokes a build lifecycle on Windows even when npm
has already downloaded the platform addon.

## Decision

Pin the optional NumKong 7.8.7 binaries for Windows x64, Linux x64 and macOS
x64 and arm64. The shared vector module loads the host addon on demand and
binds the pinned ABI for Float32 inputs and Float64 packed-dot outputs. A
packed matrix moves a dense query across that boundary once. It retains the
contiguous rows for sparse subsets and runtimes without a working addon.

Shared scans can reverse the operands. Pack the queries or anchors once and feed normalized memory rows directly to `dotsPacked`. Gather the row-major scores in each query’s candidate order and reuse one segment of scratch. This path requires at least 512 resolved rows and dense segments with 32–512 rows, 512–4096 dimensions and 4–20 directions. Smaller scans, sparse buckets and unsupported native calls keep the existing kernels. Changing the reduction order can affect low score bits and near ties. No new packed memory rows persist.

## Alternatives considered

- One native invocation per row spends more time on the measured dense shapes.
- The top-level npm wrapper brings a failing Windows build step to a runtime
  that can load the published binary directly.

## Consequences

Native packing adds a buffer and a one-time cost. The caller can cap the bytes
available for that buffer. Scalar cosine keeps Number inputs on the scalar
path, including legacy JSON vectors. Autodiff has a separate accumulation
contract and uses its existing kernel. Measurements and the installation
diagnosis are in the [vector matrix experiment](../../experiments/store/sqlite-vector-matrix-2026-12-03.md).
