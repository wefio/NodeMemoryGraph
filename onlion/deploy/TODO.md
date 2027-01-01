# NMG HTTP 云端演进 TODO

当前测试阶段只保留最小可用部署方案（见 [README.md](README.md)）。以下事项按真实需求触发后再做，避免过早背负后台维护成本。

## 1. 独立凭证库 `auth.sqlite`（控制面与数据面分离）

- 将租户与 API Key 从环境变量 `NMG_TENANT_KEYS` 迁移到独立的 `/var/lib/nmg/auth.sqlite`（与 `memory.sqlite` 物理分离，导出记忆库时不携带凭证）。
- API Key 仅存储哈希值（创建时明文展示一次），记录创建时间、`revoked_at`、状态等字段。
- 支持在回环 `/admin`（仅通过 SSH 隧道访问）动态签发/吊销 Key，无需重启 `nmg` 进程中断正在进行的评测任务。

## 2. 不可变 `tenant_id` 与可变展示名解耦

- 每个租户分配不可变短 ID（例如 `t_01`、`t_02`）作为 SQLite 命名空间和 COS 图片前缀（`nmg/images/<tenant_id>/`）。
- 展示名（`display_name`）只存放在 `auth.sqlite` 元数据中，支持零迁移成本改名。

## 3. 租户两阶段删除

- **阶段 1（立即生效、可撤回）**：吊销该租户全部 API Key，并将租户标记为 `pending_delete`（请求立即返回 `401`，记忆数据与 COS 图片暂时保留以防误操作）。
- **阶段 2（确认后物理清理）**：清理该租户的 SQLite 数据（如未来拆分为 `/var/lib/nmg/tenants/<tenant_id>.sqlite` 则直接删文件，无需 `VACUUM`）并按 COS 前缀 `nmg/images/<tenant_id>/` 批量删除，一并清除写入失败时残留的孤儿图片对象。

## 4. 脱离测试期后的生产加固

- 配置定时一致性备份：每天通过 Node.js 24 `node:sqlite` 的 `backup()` 备份到 `/var/backups/nmg/` 并保留最近 7 天；同时开启腾讯云轻量服务器每周自动快照。
- 准备域名与 ICP 备案（大陆节点）或切换免备案节点后，用 Caddy / Certbot 给对外入口补上 HTTPS。
- 按需评估是否需要给调试台 `/` 增加本地图片选择上传测试（当前已支持 `/search` 渲染文本预览与非 JSON 响应容错）。

## 5. 单租户入口限速与预算熔断（Per-Port Policer）

- 当多租户 API Key 对外开放给外部用户时，按 `tenant_id` 增设独立的 TPM 速率限制与每日 Token 预算熔断器，防止单个租户的异常死循环或噪声流量拖垮共享出口或刷爆 Embedding 账单。
- 超限时在 SQLite commit 之前返回 `429` + `Retry-After`，并在 `/admin/status` 按租户展示当日 Token 消耗水位。

## 6. 一户一库与多用户横向扩容（Per-Tenant SQLite）

- **触发时机**：单库 `memory.sqlite` 膨胀至数 GB 或同时活跃租户过百、写锁竞争/文件备份迁移动作变重时启动；当前单用户体量小、用户数少阶段保持单库运行即可。
- **三层隔离模型**：以 `Tenant`（账号/租户）作为物理分库边界（按哈希前两位分两级目录：`/var/lib/nmg/tenants/<hash[:2]>/<tenant_id>.sqlite`）：
  - 向上挂 `1..N` 个可独立轮换与吊销的 API Key（统一指向同一 `tenant_id`），多 Key 或轮换 Key 零数据迁移；
  - 向下沿用库内 `namespace` 逻辑隔离多个空间、项目或 `user_id`，避免多空间碎片化并保留同一租户内跨空间检索能力。
- **复用现有池化与全局巡检**：
  - 继续复用 `LocalBackendPool` 的有界 LRU 句柄上限（避免同时打开海量文件描述符），冷租户被换出关闭前执行轻量 checkpoint 清理 `-wal` / `-shm`；
  - 保留极轻的 `meta.sqlite` 脏表（`dirty_tenants`），`/add` 时标脏、回填归零时清除，供后台巡检与半价批处理毫秒级拉取待回填租户，避免遍历磁盘文件。
- **横向扩容路径**：在网关/Nginx 层按 `API Key → tenant_id` 做一致性哈希路由，将目标租户的 `.sqlite` 文件直接 `rsync` 迁至新节点，无需拆表或停全服；多节点共享上游 Embedding API Key 时按节点拆分限额或增加共享代理。
- **平滑过渡**：未来实现时提供可选布局 `storageLayout: "shared" | "per-tenant"`，并与第 3 节租户两阶段删除的物理删文件能力对齐。
