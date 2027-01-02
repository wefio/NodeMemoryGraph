# 让渐进式 FTS5 检索与 HTTP 查询嵌入并行

[English](2027-01-02-progressive-lexical-overlap.md) · [术语](2027-01-02-progressive-lexical-overlap.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Relates to:** [HTTP 冷启动检索](2027-01-01-http-cold-backfill.zh-CN.md)

## 问题

等待查询向量会推迟 FTS5 主扫描。如果提前只保留词法前 K 条，靠向量入选、排在词法截断位置之后的记录就会丢失 BM25 分数。立即执行同步 SQL 还可能推迟网络请求的实际发送。

## 决策

[HTTP 检索](../../design/online-embeddings.zh-CN.md#本地-http-回填与冷启动检索)在查询缓存未命中时使用可取消的计时器。原有游标按相同顺序维护堆和正分统计量。无过滤条件时，还按 rowid 暂存加权后的主表分数。向量初筛选出 ID 后，SQLite 查出对应的 rowid，在独立的分数副本上叠加表层匹配和邻近加分。带过滤条件的路径已经保留全部命中的分数。

使用中日韩文字投影的重复读取也必须完全一致。重排器检测文字时保留共享正则表达式的起始位置，并按全扫描使用的候选顺序累加命中项。

## 考虑过的替代方案

为向量入选记录重新扫描会重复执行主表 MATCH。跨网络等待持有读事务会占用快照，还可能看不到新记忆。

## 后果

每个请求临时保存与命中数成正比的分数。各命名空间的修订号单调递增，比较总和能跨连接池中的不同连接识别影响共享 FTS5 统计量的写入，代价是扫描命名空间修订号表。[检索测试](../../../tests/core/retrieval/progressive-retrieval-path.test.ts)对照两条路径，[HTTP 测试](../../../tests/integration/memory-http-service.test.ts)检查发送顺序、写入失效和缓存命中。
