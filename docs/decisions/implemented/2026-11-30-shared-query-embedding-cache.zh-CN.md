# 共享查询向量缓存

[English](2026-11-30-shared-query-embedding-cache.md) · [术语](2026-11-30-shared-query-embedding-cache.terms.yaml)

**Status:** implemented
**Approved:** auto

## 问题

LoCoMo 的 @20 和 @100 重复发送相同问句。产品 HTTP 路径和 daemon 已共用 provider 工厂，但同一个客户端每次都会重新编码查询。

## 决策

由共享工厂为每个已配置的客户端装配进程内近期查询缓存。默认命中由该客户端和传给它的精确查询文本决定。请求级客户端可显式按数据隔离范围和提供方配置复用向量。只保留成功返回的有效向量，保留请求取消和向量副本隔离。相关契约见[在线 embedding](../../design/online-embeddings.zh-CN.md)。

## 考虑过的替代方案

HTTP 专属缓存会让 daemon 再次实现相同的编码复用。跨进程持久缓存则需要定义查询留存和提供方身份的长期契约。

## 后果

原有服务实例可以复用查询向量，检索和结果裁剪仍由每次请求执行。Onlion 在同一个隔离实例内重建客户端时可按用户复用已完成的向量。独立并发请求各自保留取消语义。
