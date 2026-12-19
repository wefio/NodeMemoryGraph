# 单一规范源码树中的 onlion AML 云端服务

[English](2026-10-22-onlion-aml-cloud-service.md) · [Terms](2026-10-22-onlion-aml-cloud-service.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Relates to:** [协议边界上的共享时间证据](2026-10-22-shared-temporal-evidence.zh-CN.md)

## 问题

现成的 AML 云端应用带着第二份 vendored NMG 源码树（`vendor/nmg`），且位于未跟踪的临时目录，产品修复与已部署应用彼此漂移。AML 的有序图文契约没有可用实现，而初版方案把图片描述模型接进了写入路径——尽管协议本身随每张图片附带了描述文字。

## 决策

`onlion/` 是云端记忆应用的唯一 Git 管理源码。它导入规范根目录 `src/`（`CORE_SOURCE = "workspace:src"`）；不复制第二份 NMG 源码树、时间策略或 prompt 集。vendored 核心中唯一有效的改动（查询分词一次准备）已集中到根目录，并配有分数等价测试。

有序 `text`/`image_url` 内容按有界预算校验（仅接受 Base64 的 JPEG/PNG/WebP/GIF data URL；`type=text` 须非空；共享协议单图解码至多 10 MiB、单次 Add 解码图片合计至多 30 MiB，云端 Worker 同时受 6 MiB 单请求体上限约束）。检索视图由随附描述文字加不透明的单图 SHA-256 引用构成；不要求、也不会调用任何图片描述模型。Search 按原顺序返回 parts；`raw_content` 是原始证据 JSON，`content` 只附加共享的条件式时间前缀。记录按消息角色归因（`user`/`assistant`，`asserted`）；内容哈希移入标记属性，不进入检索正文。

本地 HTTP 服务使用 SQLite 作为唯一记忆数据库。新图片先写入按用户隔离的文件或 S3 对象，再在一次 SQLite 提交中记录引用。检索在页面选定后恢复图片，避免整库扫描携带 Base64。LanceDB 直接数据库访问已移除，旧库不会被转换或删除。此方案保留轻量本地部署和云端图片存储，但放弃远端数据库事务。备份、切换和失败边界见[图片对象存储](../../../onlion/README.zh-CN.md#图片对象存储)。

检索索引摘要走既有 provider 机制，使用确定性抽取写入器（无模型）：叶子摘要进入叶子 FTS 路由面；节点层只在多块门限满足时刷新；节点实体词落在非身份的 `nodeSummary` 面上。节点身份名保持稳定的会话键——`canonical_name` 就是身份键，按实体派生的名字会随词频漂移把同一会话分裂成退化的单块节点。共享时间词表扩展为词边界受限的核心单位、派生词、日历名、频率与顺序词（中英文），作为既有策略下的展示数据。

仓库文本文件在仓库与工作副本中统一为 LF；Windows 脚本保持 CRLF，`.wasm` 保持二进制。`onlion/.runtime/` 存放数据集、checkpoint 与历史，保持不跟踪。构建支持 `NMG_WORKER_NAME` 与 `NMG_R2_BUCKET` 覆盖，不再继承单一托管配置。

382 个 SQLite 回调签名以可读覆盖集清单（`sqlite-wasm/callbacks.manifest.json`）的形式保留，它是生成器的唯一输入：每次构建产出合并桥接模块（不跟踪）并重新生成加载器的签名键导出名映射，使已提交的加载器不可能偏离清单。该清单是 v19 的兼容覆盖集，不是实测的 SQLite 使用量；由于 Workers 禁止运行时 Wasm 代码生成，这份预编译集合是强制路径。历史桩树仅作为一次性验证出处保留在 Git 历史中：其运行时查找键与独立签名解析均与清单派生的模块 382/382 相符。

本地记忆 API 和守护进程的 JSON-RPC 服务端使用 Hono 5 路由，由 Node 适配器转换请求和响应。这样可以移除手写的上传流转换代码，路由测试也无需监听端口。Node 继续管理监听器和请求超时。独立 CLI 服务进程启用适配器的轻量 Request 和 Response，减少 JSON 响应转成流时的临时分配。嵌入式入口默认保留宿主的全局 Fetch 类型。鉴权、请求体限制和错误码仍由记忆 API 管理，便于更换传输实现时保持协议稳定。守护进程独立管理 JSON-RPC 生命周期。

HTTP 服务使用同源静态页面，调用者通过根路径使用现有 API。只读诊断独立配置密钥并限于本机，避免普通调用者看到跨命名空间的进程统计。仅在启用诊断时记录固定窗口的请求耗时。详见[服务说明](../../../onlion/README.zh-CN.md)。

## 考虑过的替代方案

- 保留 vendored 树：延续部署漂移和第二份策略、prompt 来源。
- 每张图片 Add 都要求视觉模型：阻塞随附描述契约，并为输入已覆盖的信息花费 token。
- 按实体派生节点身份名：随词频漂移，把一个会话分裂成退化的单块节点。
- Durable Objects SQLite 存储：不支持 `BEGIN`/`SAVEPOINT` 语句且有 2 MB 行上限；核心需要文件式 SQLite 事务与 FTS5。
- 请求时编译回调桩：Workers 禁止运行时 Wasm 代码生成（`Wasm code generation disallowed by embedder`），预编译静态模块是强制路径，生成器保留为工具链的一部分。配对实验同时证实仅 SQLite 初始化就会触发 24 次回调适配，普通 SQL 套件已部分覆盖该机制。
- 把结构化内容归因为 `assistant`/`inferred`：把从未经过模型的用户随附描述错误归因。

## 后果

一份 NMG 实现同时服务 CLI/daemon 与云端应用；`onlion/` 无法脱离工作区检出构建，`dist/` 产物才是可部署工件。vendor 变换可端到端审计：合并前的桩树、字节清单与加载器保留在 Git 历史中，独立解析的 382 桩签名清单与合并模块的类型条目逐一相符；原始生成脚本已失传，生成脚本与该历史即为出处。契约测试在 Miniflare 与模拟 R2 中运行，不调用外部模型。真实图片描述路径被有意移除；真实 provider、生产部署、官方评测与完整 benchmark 分数均未执行。服务响应包含超出 AML 必填范围的字段（`task_id`、`status`、`added`、`stored_at`、`event_time`、`raw_content`），多模态 `content` 携带时间前缀——这是此处记录的、由撤回安全投影约束的有意展示偏差。

本地 Worker 和已部署的 HTTP 端点共用一套黑盒验证。故障由回环代理注入，部署测试可以走真实的 Add 和 Search，而服务端无需开启故障注入。[服务 README](../../../onlion/README.zh-CN.md#命令)维护运行命令。

待合并日志检索最多对 16 条符合条件的日志条目打分，再用请求的 `top_k` 截取排序结果。只请求一条结果时，已接收的证据仍可参与候选打分。

HTTP 请求校验、证据归因、结果投影和候选融合由共享集成层维护。云端 Worker 负责鉴权策略、平台绑定、对象存储事务和待合并日志的生命周期。本地监听器按用户打开配置指定的 SQLite 命名空间，复用同一引擎和搜索渲染器，可独立于 daemon 运行。`/health` 仅提供未鉴权的最小契约（`status`、`storage`、`retrieval`），不做存储探针或单请求诊断日志；限额、版本修订、存储探针和运行时诊断统一放在所有者鉴权的 `/admin/status` 下。`/search` 接受可选的参考时钟 `now`（兼容 `current_time`、`timestamp` 别名；支持 Unix 毫秒或带 `Z`/时区偏移的 ISO 8601；属于超出 AML 最小契约的可选扩展，缺省保持原行为），用于启用基于当前时刻的“今天/最近”时间窗优先召回以及页尾最多两条的当天到期提醒（`due_today`）。
