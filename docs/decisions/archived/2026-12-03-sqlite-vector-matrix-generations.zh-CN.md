# SQLite 按向量矩阵的输入范围维护失效

[English](2026-12-03-sqlite-vector-matrix-generations.md) · [术语](2026-12-03-sqlite-vector-matrix-generations.terms.yaml)

**Status:** archived
**Archived:** 2026-12-04
**Superseded by:** [在写事务内维护 SQLite vec0](../implemented/2026-12-04-transactional-sqlite-vec.zh-CN.md)
**Approved:** explicit

## Problem

批量打分要在读取快照的第二次访问才构建矩阵，数据库级数据版本变化也会让缓存
失效。即使缓存命中，挑选候选仍要把矩阵中的全部 ID 交给 SQL 连接过滤。

## Decision

使用 SQLite 触发器更新代数，读取与记忆和向量属于同一快照的代数。记忆主键、
可索引状态和会话可见性影响命名空间代数。主向量和 chunk 向量影响该命名空间
内对应模型的代数，覆盖该模型的各个维度。两者匹配的读取可以复用矩阵。请求级写入连接在一个
短读取事务内选择并加载候选。

矩阵以单位向量保存合格行，预算为单矩阵 128 MiB、全局缓存 256 MiB。预算计入
连续数组、可选的打包缓冲区及元数据估算。只有会话条件时，直接在矩阵内排名；
额外条件由 SQL 提供 ID。排名保留主向量和 chunk 的最大值与平均值加权，同分按
SQLite 的二进制 ID 排序。排名缓冲区以请求的 top-k 为上限。

## Alternatives considered

- 进程内代数配合数据库级 `PRAGMA data_version` 能探测外部写入，但无法在
  独立保留的 SQLite 快照中辨认变动的命名空间或模型。
- 单独提高上限能减少回退，但默认查询仍有 SQL 筛选与 JavaScript 打分开销。

## Consequences

合格冷查需要同步加载、单位化和打包。影响当前代数的写入会让下一次查询重建
矩阵，其他命名空间和模型仍可复用。矩阵过小、旧载荷和损坏向量使用 SQL 余弦路径。
Float32 单位化会使分数与 SQL 标量计算产生舍入差异。
[对比实验](../../experiments/store/sqlite-vector-matrix-2026-12-03.zh-CN.md)
记录了热查、冷查、过滤和写后耗时。
