# 在写事务内维护 SQLite vec0

[English](2026-12-04-transactional-sqlite-vec.md) · [术语](2026-12-04-transactional-sqlite-vec.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Supersedes:** [按 SQLite 向量矩阵的输入限定失效范围](../archived/2026-12-03-sqlite-vector-matrix-generations.zh-CN.md)

## Problem

进程内矩阵在向量变更后需要重建，增加冷查和交替读写的耗时。多个读快照也可能持有同一批向量的独立副本。

## Decision

SQLite 连接在打开时加载固定版本 sqlite-vec 0.1.9。注册表将模型和维度绑定到单位向量的派生 L2 索引。命名空间分区、作用域和会话元数据约束 KNN。主向量和 chunk 使用稳定的逻辑键点删除后重插。写入方在同一事务内修改源向量和索引。SQLite 为读连接映射文件中的索引页。

KNN 行窗口为记录上限的 2.2 倍向上取整，下限 60，上限 512。单位向量的余弦为 `1 - distance² / 2`。记录的加权分数最高等于其最佳向量分数。查询根据原始数据重算候选分数。当向量排名截断边界加上 Float32 舍入余量仍无法确定记录级 top-k 时，用同一算子精确遍历合格记录。关系过滤和超过 vec0 上限的维度直接使用精确评分。

## Alternatives considered

- 保留进程内矩阵能维持热查吞吐，但写入后仍需重建，各进程仍持有向量副本。
- 固定大小的 KNN 窗口可能被同一条记忆的多个 chunk 挤满，也会让同分记录的取舍依赖虚拟表行顺序。
- 余弦扫描会重复计算单位向量的范数。int8 粗排会引入候选误差，Windows 探针中的无过滤热查也没有提速。

## Consequences

打开余弦格式注册表时，SQLite 从源向量重建派生索引，并在同一事务内提交 L2 格式标记。派生表名包含距离度量的校验信息，余弦格式的读者会拒绝已迁移的索引。SQLite 读写方需要一并升级。直接执行 SQL 修复权威表后，需要重建派生索引。后端打开数据库时需要加载支持当前平台的扩展。持久化索引增加数据库空间，用热查延迟换取更快的冷查与混合读写。[基准报告](../../experiments/store/sqlite-vec-2026-12-04.zh-CN.md)记录实测差异。
