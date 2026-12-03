# 可替换记忆后端

[English](native-backends.md) · [术语](native-backends.terms.yaml)

**Status:** current
**Authority:** [统一架构](../unified-architecture.zh-CN.md)

## 应用边界

`src/core/memory/engine.ts` 负责准入、证据、规范化精确去重、状态替换、会话可见性、图关系和有界检索，并将检索、图投影与变更规划委托给[计算引擎设计](compute-engine.zh-CN.md)中定义的可组合计算图，通过异步 `MemoryBackend` 领域接口读写。传输、凭据和本地协作由引擎之外的组件负责。原生后端动态加载 `@lancedb/lancedb` 0.41.0；SQLite 后端使用 `node:sqlite`。

```mermaid
flowchart TB
  Harness[Harness 绑定] --> Shared[共享会话与端点集成]
  Shared --> Service[记忆应用服务]
  Service --> Engine[记忆引擎]
  Engine --> Contract[领域读取与原子提交]
  Contract --> SQLite[SQLite 后端]
  Contract --> Lance[Lance 原生后端]
  SQLite --> DB[(SQLite: 记忆与协作)]
  Lance --> Objects[(S3 对象或原生本地文件)]
  Shared -->|仅本地端点| Coordination[本地协作]
  Coordination --> DB
```

显式库入口是 `NmgServiceOptions.memoryBackend`，新命名空间从空库开始。本地 CLI 迁移导入旧 SQLite 数据，重新打开时默认使用统一引擎。纯本地部署中，记忆与协作共用一个 SQLite 文件。

```typescript
import { NmgService } from "./src/cli/service.ts";

const service = new NmgService({
  databasePath: "./nmg.sqlite",
  memoryBackend: {
    kind: "sqlite",
    namespace: "trusted-tenant",
  },
});
try {
  await service.invoke("remember", {
    statement: "Atlas deploys in eu-west",
    nodeName: "Atlas",
    operationId: "trusted-stable-invocation-id",
  });
  console.log(await service.invoke("search", { query: "Atlas" }));
} finally {
  await service.close();
}
```

服务的 SQLite 后端默认使用 `databasePath`，后端的可选 `path` 是显式覆盖配置。同一文件内，记忆与协作仍分别拥有接口、表和事务。对象记忆选择 `{ kind: "lancedb", uri: "s3://my-bucket/nmg", namespace: "trusted-tenant" }`，协作仍使用本地 SQLite 文件。Lance URI 也可使用本地目录以便开发。通过 `storageOptions` 提供 S3 区域／端点选项，凭据由宿主提供方或环境提供。调用方负责命名空间认证和授权，命名空间或会话字段本身不是认证机制。凭据不得放入模型生成的工具参数。

## 发布与重试

提交包含实体更新、规范化请求哈希、期望版本、操作 ID 和凭据。领域实体包括记忆记录、不可变证据、节点和边。凭据与全部实体变更一起可见。读取固定一个已发布版本，使用后必须关闭读取视图。

SQLite 将领域实体存储在规范化的权威关系表中：`nmg_sources`、`nmg_nodes`、`nmg_memories`、`nmg_memory_evidence`、`nmg_memory_relations`、`nmg_memory_markers`、`nmg_tesserae`、`nmg_state_aliases`、`nmg_write_events`、`nmg_relation_proposals`、`nmg_claim_posteriors`、`nmg_claim_outcomes`、`nmg_resolution_events` 与 `nmg_receipts`，并在 `nmg_schema_migrations` 中记录模式版本。首次打开仍包含 `nmg_memory_entities` 的数据库时，会在单个事务中将所有记录导入权威关系表、以空内容 `missing_recovered` 保守补齐缺失主证据（不伪造原文）、校验各类行数后执行 `DROP TABLE nmg_memory_entities` 完成一次性退役（`openLocalMemory` 会在打开前生成经过校验的 `.before-unified-*.sqlite` 备份）。SQLite 使用原生写事务和独立 WAL 快照读取。批量规划在同一版本预取有界的查重和节点候选，在内存中索引本批改动，使后续条目按输入顺序看到前项改动。前序记忆查询按作用域、节点和会话复用快照候选。SQLite 在同一提交中合并关系表写入。记忆与文件引用使用无内容 FTS5（`nmg_memory_fts` 与 `nmg_memory_surface_fts`）保存词项、位置和 BM25 所需的文档长度，权威文本保存在 `nmg_memories` 与 `nmg_tesserae`。撤回、`forget` 标记及 `quarantine`／`dormant` 保留状态变更会立即清理该记忆的 FTS5 索引与向量行（`nmg_memory_vectors` 与 `nmg_memory_vector_chunks`），并降级关联边；`rebuildDerivedIndexes()` 可直接基于权威关系表重建 FTS5 并清理孤儿向量。命名空间与实体键通过 `nmg_memory_fts_rows` 对应到 FTS rowid，映射、关系表与索引在同一事务更新。旧库首次可写打开时，在一个事务内用原索引中的文本和 rowid 转换旧索引。SQLite 可以复用释放的页。

Lance 每个命名空间使用一张数据表保存所有领域实体和凭据。写入从固定版本建立浅分支，执行一次合并并准备原生全文索引；独立的 head 表通过带版本条件的更新发布分支和版本。只有竞争获胜者能发布，其他写者从最新 head 重新规划。读者不查询未发布分支。对象存储须满足 Lance 原生 S3 驱动要求的条件写入和一致性语义；其他 S3 兼容服务须单独验证。

相同操作 ID 和哈希重放已记录响应，不同内容报错。引擎在重放写入响应前检查记忆当前可用性，删除、替换、遗忘或过期都可能拒绝重放。取消或响应丢失不代表回滚；重试必须使用相同的可信操作 ID。此格式中的凭据不自动过期。

## 集成与限制

`HarnessConnection` 接收宿主拥有的端点及稳定会话／generation，绑定会话字段，从已持久化的 invocation／slot 标识派生写入 ID，检查端点公布的方法、传递取消信号，并拒绝云端协作。宿主提供认证、传输和持久化调用检查点。关闭绑定只约束该绑定。既有会话召回和任务流程继续共享；Pi durable、Magpie 绑定另行接入。

本地 run 协调器依赖 `CoordinationPort`，其中仅包含 board／run 操作和事务边界。既有 SQLite 实现和表仍是权威来源。可替换记忆操作不初始化协作表，显式的本地 board／run 操作才会初始化。使用 SQLite 记忆时，两组表共用一个文件；使用对象记忆时，仅协作使用该文件。

此 API 支持 remember／batch、search、精确 get 和删除。`MemoryEngine` 还支持显式节点连边和有界图扩展。能力握手公布支持的子集。检索支持显式历史、来源角色和节点过滤，并随可见记忆返回 SQLite 快照中的附属文件引用。启用后的本地 SQLite 还支持会话 AG、项目召回、带版本的答案归因和向量／hybrid 检索。SQLite 后端持有按模型区分的向量索引并筛选候选，统一引擎负责与全文候选融合、可见性和图规则。宿主负责提供向量。[本地兼容配置](legacy-graph-migration.zh-CN.md#启用后的本地默认入口)涵盖事件时间窗、生命周期写入、反馈、书签检索和既有链投影。链编辑和节点变换保留各自的迁移门槛。

SQLite 每条边存一行，起点和终点分别建索引。邻边查询按边 ID 合并两个端点的结果，再分页。

指定节点名时，检索先解析节点 ID，再按节点筛选词法和向量候选。SQLite 仅为记忆记录保存向量。引擎排序可见候选，然后从同一快照读取入选记录的证据。

SQLite 在首次符合条件的候选检索时构建有界的单位向量矩阵。读取快照的命名空间、嵌入索引、维度和代数匹配时可以复用矩阵。SQLite 事务触发器按命名空间记录记忆的可索引状态和会话变更，按模型记录向量变更。默认查询在矩阵内检查会话可见性。SQL 将额外过滤条件解析成 ID，并从同一快照加载排名入选的候选。
[共享向量内核](../../../src/compute/vector-kernels.ts)通过可选原生模块完成批量打分。稀疏子集或缺少原生模块的宿主使用 JavaScript。

本地 HTTP 服务在启动时解析能力配置，并按命名空间复用后端和记忆服务。连接池淘汰条目时，进行中的请求可以继续使用对应实例。配置变更在服务重启后生效。Add 触发写入策略时返回 HTTP 422，`error.code` 为 `memory_write_rejected`，`error.rejected_indices` 是被拒消息在原请求中的零基下标。该请求整批消息不入库。客户端可以用新的请求 ID 重发其余消息。

叶块上下文通过已迁入的叶成员关系和共同原始证据补充。补充记录与起点同作用域，仍遵守本次查询的可见性规则。图扩展可以用叶块上下文填补空余结果名额。兼容参数 `vectorGranularity` 的 `hierarchy` 和 `union` 值都请求有界叶块补充，最多填补四个空余名额，纯全文也支持。数据库升级保留成员关系，释放旧节点与叶向量的页供 SQLite 复用。

本地显式搜索使用默认模式时，若唯一查询是单独的标识符或带引号的短语，且可见陈述包含完整锚点，词法检索即可完成查找。作用域和可见性规则照常生效。锚点落空时沿用通常的检索流程。指定检索模式、附带其他查询或自动召回的请求沿用各自的检索流程。

SQLite 先按顺序选出一页待补向量的记忆，再按会话和消息序号定位前一轮。一次记忆写入或语义检索可以为每个本地索引和模型安排一轮补齐。daemon 按创建时间和 ID 推进，在每批之间让出执行权处理新请求。服务商并发由共享的 embedding HTTP 层限制。写入向量前仍需确认记录可索引，且语句与发给服务商的内容相符。服务商失败或显式停止服务后，尚无向量的记录仍可在重新打开时继续处理。

原生分支和凭据保留；自动压缩、不可达分支回收和保留期管理需要独立维护契约。每次记忆提交都会准备全文索引，小批高频写入与大量命名空间须先测量成本再用于生产。SQLite 与 Lance 可以有不同候选排序。检索限制候选和图扇出，不保证大型过滤语料上的完整召回。

## 验证边界

[旧记忆图数据迁移演练](legacy-graph-migration.zh-CN.md)对照两条路径，并验证两个后端的有界导入。

后端和引擎契约测试覆盖两套实现。原生 S3 测试通过真实 Lance HTTP 对象访问连接进程内协议夹具，覆盖条件发布、并发、重开和写入失败。该夹具不证明 AWS 认证、持久性或生产 S3 行为。当前证据及未验证部署门槛见[完成度审计](../completion-audit.zh-CN.md#可替换记忆后端切片)。
