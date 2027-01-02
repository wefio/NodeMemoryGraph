# NMG HTTP 服务（onlion）

[English](README.md)

NMG 记忆 HTTP 接口暴露 `/health`、`/add` 和 `/search`。本地通过 [`src/host/http/local-memory-http.ts`](../src/host/http/local-memory-http.ts)（`npm run http`）运行，底层复用 [`src/host/http/memory-http-protocol.ts`](../src/host/http/memory-http-protocol.ts) 与 [`src/host/http/memory-http-service.ts`](../src/host/http/memory-http-service.ts) 中的共享协议与服务实现。

## 本地记忆 HTTP

使用 Node.js 24+，首次在仓库根目录运行 `npm ci`。HTTP 服务直接运行仓库源码，无需全局 CLI、Agent 插件或独立的 NMG daemon。

在仓库根目录或 `onlion` 目录打开 PowerShell 7，输入两个不同的非空密钥。当前终端已设置这两个变量时，只运行最后一行。

```powershell
$env:NMG_API_KEY = Read-Host "API key" -MaskInput
$env:NMG_ADMIN_KEY = Read-Host "Admin key" -MaskInput
npm run http
```

使用 Bun 1.5 时，把最后一行换成 `npm run http:bun`。两个入口读取同一份配置，安装依赖和生成提示词仍使用 Node.js 与 npm。

开发时可用 `npm run http:watch`。Bun 监听已导入的源码，修改后重启进程并重新打开数据库。它使用同一份配置和数据，重启会中断连接。更改 JSON 配置或提示词 YAML 后请手动重启命令。

JSON 请求默认使用 UTF-8。旧客户端可通过 `Content-Type` 的 `charset` 声明运行时支持的编码（如 GBK），服务按声明解码。未知编码返回 415，非法字节返回 400。大小限制按原始字节计算。JSON 响应统一声明 `application/json; charset=utf-8`。

[默认配置](nmg-http.json)写入仓库根目录的 `memory.sqlite`。先打开[健康检查](http://127.0.0.1:8787/health)，再用 API 密钥访问 [API 调试台](http://127.0.0.1:8787/)，或用管理密钥查看[只读诊断](http://127.0.0.1:8787/admin)。在启动终端按 Ctrl+C 停止服务。

### API 调试台与本机诊断

访问 HTTP 服务的 `/` 打开 [API 调试台](admin-panel-template.html)。页面向同源服务发送真实请求，写入成功后数据立即持久化。密钥仅保留在当前页面，复制的 cURL 命令用环境变量 `NMG_API_KEY` 代替密钥。远程访问时请使用 HTTPS。

仓库配置已开启只读诊断。自定义配置时，加入 `"adminKeyEnv": "NMG_ADMIN_KEY"`，启动前把该环境变量设为独立的管理密钥。仅支持回环监听，请勿通过反向代理向外转发 `/admin` 及其子路径。打开 `/admin`，输入管理密钥后即可读取 `GET /admin/status`。未配置时这些路由返回 404。

手动刷新可查看当前 HTTP 进程的内存、调度器、常驻缓存和 SQLite 后端池。命中率指后端复用率。各接口的服务端耗时取最近 128 次已完成请求，包含错误响应。统计不保留请求正文和用户标识。

### 选择配置文件

从仓库根目录运行 `npm run cli "--" http --config ./onlion/nmg-http.json`，将路径替换为自己的配置文件。PowerShell 中保留 `"--"` 的引号，以便 npm 转发后面的参数。

已[安装全局 CLI](../skills/nmg-memory/SKILL.zh-CN.md#安装与连接) 时，先用 `nmg --version --json` 核对版本和路径。在仓库根目录运行 `nmg http --config ./onlion/nmg-http.json`，在 `onlion` 内运行 `nmg http --config ./nmg-http.json`。全局命令使用已安装的代码，仓库改动随下次部署生效。

如需在本机免密调用 API，可另存以下配置并通过 `--config` 指定该文件。此配置不启用后台。

```json
{
  "databasePath": "./http-test.sqlite",
  "host": "127.0.0.1",
  "port": 8787,
  "defaultTopK": 20,
  "maxRequestBytes": 50331648
}
```

`databasePath` 是必填项，相对路径以配置文件所在目录为准。其他字段可省略，默认如上。需要鉴权时，用可选的 `apiKeyEnv` 指定存有密钥的环境变量名，写入和查询请求使用 `Authorization: Bearer <key>`。绑定非回环地址必须配置密钥。

```sh
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/add -H 'Content-Type: application/json' \
  -d '{"user_id":"demo","session_id":"s1","request_id":"r1","messages":[{"role":"user","content":"I prefer morning meetings."}]}'
curl http://127.0.0.1:8787/search -H 'Content-Type: application/json' \
  -d '{"user_id":"demo","query":"When should meetings be scheduled?","top_k":5}'
```

本地监听器按 `user_id` 隔离 SQLite 命名空间。每次 Add 最多原子写入 128 条消息，同一用户重复使用相同的请求 ID 会复用写入回执，更改内容会收到 `409`。Search 支持单 `query`（可带 `options`）或 `queries`，以及可选参考时钟 `now`（别名 `current_time`/`timestamp`，用于启用相对时间窗与当天到期提醒）。单子句查询的 `data` 和 `rendered` 返回相同的已选记忆，最多 `top_k` 条，字符预算紧张时可能更少。`data` 中的 `search_candidate` 行提供 `preview`，`associative_cue` 行提供 `cue`。HTTP 数据与 daemon 会话使用独立的命名空间。

### 配置汇总

`nmg-http.json` 可选配置项：

| 字段                      | 类型与默认值              | 说明                                                                         |
| ------------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| `databasePath`            | `string`（必填）          | SQLite 数据库路径（相对配置文件目录解析）。                                  |
| `host`                    | `string`（`"127.0.0.1"`） | 监听地址；绑定非回环地址时必须配置 `apiKeyEnv`。                             |
| `port`                    | `integer`（`8787`）       | 监听端口（`0..65535`，`0` 由系统分配临时端口）。                             |
| `apiKeyEnv`               | `string`（未设置）        | 存放 Bearer 密钥的环境变量名，用于保护 `/add` 与 `/search`。                 |
| `adminKeyEnv` | `string`（未设置） | 存放独立诊断密钥的环境变量名，仅用于回环监听。 |
| `defaultTopK`             | `integer`（`20`）         | `/search` 省略 `top_k` 时的默认条数（`1..100`）。                            |
| `maxRequestBytes`         | `integer`（`50331648`）   | 单次 HTTP JSON 请求体字节上限（默认 `48 MiB`）。                             |
| `searchPreviewCodePoints` | `integer`（`240`）        | 单条聚焦预览字符上限（`0..100000`，`0` 表示不截断）。                        |
| `searchMaxCharacters`     | `integer`（`5500`）       | 显式检索页正文字符预算（`256..1000000`）。                                   |
| `focusSearchPreview`      | `boolean`（`true`）       | 围绕命中词裁剪预览，并在渲染文本顶部输出 `query=...` 行。                    |
| `searchBudgetAdmission`   | `string`（默认仅计正文）  | 预算口径：`"body"`、`"statement"` 或 `"rendered"`（硬性限制完整渲染文本）。  |
| `preprocessMessages`      | `boolean`（`false`）      | 开启零 LLM 确定性写入预处理（`forget_directive` / 偏好提取与用户画像视图）。 |
| `sortResultsByTime`       | `boolean`（`false`）      | 单子句搜索在 `data` 和 `rendered` 中按时间顺序展示已选结果。                 |
| `readSearchWorkers`       | `integer`（`0`）          | 共享向量只读检索 Worker 数（`0..8`，环境变量 `NMG_HTTP_READ_WORKERS`）；通过 `SharedArrayBuffer` 零拷贝共享热向量，多核动态均衡。 |
| `runtime`                 | `object`（继承上层配置）  | 覆盖 HTTP 服务的调度设置，示例见下文。                                       |

#### HTTP 过载保护

两项保护默认关闭。可在 JSON 顶层或环境变量中设置，重启监听器后生效。同一字段以 JSON 为准。JSON 只接受安全整数，环境变量只接受十进制数字。

| JSON 字段 | 环境变量 | 单位与默认值 |
| --- | --- | --- |
| `maxInFlightRequests` | `NMG_HTTP_MAX_IN_FLIGHT_REQUESTS` | `/add`、`/delete`、`/search` 共用的在途请求上限，设为 0 关闭。 |
| `egressBytesPerSecond` | `NMG_HTTP_EGRESS_BYTES_PER_SECOND` | 每秒允许的成功 `/search` 响应正文字节数，设为 0 关闭。 |
| `egressBurstBytes` | `NMG_HTTP_EGRESS_BURST_BYTES` | 令牌桶容量，单位为字节。仅在速率为正时可设，必须为正，默认等于一秒的预算。 |

例如，出口为 5 Mbps、每页约 126 KB 时，可将以下字段合并到监听器配置中试用。

```json
{ "maxInFlightRequests": 2, "egressBytesPerSecond": 600000, "egressBurstBytes": 190000 }
```

突发容量建议高于常见的编码后单页大小，速率需给响应头、其他接口及共享链路的流量留出余量。每个监听器独享一个初始满载的桶。按编码方式预留上一页的大小，首次预留整桶，响应生成后按实际正文结算。超过桶容量的单页可在满桶时放行，超出部分由后续补充的令牌偿还。保护按整条请求放行或拒绝，大页或大小突变时仍可能短时超出速率。

启用字节预算后，监听器对至少 1,024 字节的搜索 JSON 与客户端协商 gzip，压缩等级与部署代理相同，均为 1。按交给代理的正文计费，后续代理转换不计入。关闭字节预算时由代理负责压缩。

整体过载时返回 `503`，错误码为 `service_overloaded`，`error.reason` 为 `inflight` 或 `egress`。客户端应至少等待 `Retry-After` 指定的整秒数再试。被拒请求不消耗租户配额。租户超限和已有的写入回填硬水位仍返回 `429`。健康检查和本机诊断保持可用。开启保护后，`/admin/status` 和复制快照中的 `shed` 按原因统计本次启动以来的拒绝次数。面板耗时包含拒绝请求且不含网络传输，成功请求的端到端延迟请在客户端测量。

#### 持续并发检索的试用配置

交互式请求建议保留默认的延迟优先策略。持续并发且内存充足时，可将下面的顶层 `runtime` 合并到现有 `nmg-http.json`，保留原数据库路径、监听和鉴权设置，重启 HTTP 服务后生效。

```json
{
  "databasePath": "./http-test.sqlite",
  "runtime": {
    "objective": "throughput",
    "maxWorkers": 4,
    "maxConcurrentReads": 4,
    "hostPartitions": 1
  }
}
```

`maxWorkers` 限制可派发的工作线程数，`maxConcurrentReads` 限制同一调度器并发执行的根快照读取数。两者独立。若 HTTP 和 daemon 是同机仅有的两个调度进程，可在两边都设 `hostPartitions: 2`，按各自估算的主机线程额度静态分摊。HTTP 配置只作用于 HTTP 进程，插件连接的 daemon 需在其 `nmg.config.json` 中配置 `runtime`。

[并发重排实验](../docs/experiments/runtime/unified-runtime-convergence-2026-11-25.zh-CN.md#共享准入与子图放置)中，四个工作线程缩短了热批次耗时，但增加了冷启动时间和内存占用。请用实际负载对比吞吐量、P95 延迟和峰值内存。回滚时恢复原 `runtime` 设置并重启，原先没有该字段时删除它。

#### 围绕命中词预览与正文预算

单子句 `/search` 默认开启 `focusSearchPreview: true`。在按长度排序的前 32 个查询词中，优先定位命中最多不同查询词的密集区间，按 ASCII 词边界对齐并在截断处使用 `…` 标记；渲染文本同时会在顶部附带单行 `query=...`（最多 120 码点）。没有字面命中时保留按句界截取的开头。设为 `false` 可恢复开头预览并省略 `query=...` 行。JSON 和文本共用同一次选择。

排版默认采用**仅计正文**的字符预算（按实际展示候选正文的 UTF-16 长度计费；ID、标签、`query=...`、提示行、行间分隔和 `omitted=N` 不占正文额度，因此**整页渲染结果可能超过 `searchMaxCharacters`**）。

```json
{
  "focusSearchPreview": true,
  "searchBudgetAdmission": "body",
  "searchPreviewCodePoints": 240,
  "searchMaxCharacters": 4096
}
```

空间不足时，长记录会尝试退回最多 96 个码点的紧凑聚焦预览。`searchBudgetAdmission` 各取值含义如下：

- `"body"`（或未设置且 `searchLengthExponent` 为 `0` 时）：按原始相关性顺序准入，忽略 `searchLengthExponent`，仅计候选正文长度。
- `"statement"`：保持正文预算排版，当 `searchLengthExponent`（最高 `2`）为正时，在装配前按原文长度加权排序。
- `"rendered"`：恢复对完整渲染文本（含 ID、标签、提示与省略行）的硬性字符上限，并在长度指数为正时按格式化总长度加权。

修改配置后重启服务生效。

#### 按场景选择搜索预算

单子句 `/search` 的 `data` 与 `rendered` 共享同一个 `searchPreviewCodePoints` / `searchMaxCharacters` 预算：

| 使用场景                              | `searchPreviewCodePoints` | `searchMaxCharacters` | 说明                                                                        |
| ------------------------------------- | ------------------------: | --------------------: | --------------------------------------------------------------------------- |
| 默认 / 交互式 Agent（`search + get`） |             `240`（默认） |        `5500`（默认） | 20 条几乎全装下、最省 token，适合后续再调 `get` 读原文的客户端              |
| 单跳检索 · 普通对话 / 笔记（偏省）    |                     `480` |               `11000` | 短中消息与常规多轮对话（如 LoCoMo）可达全文召回上限，均长约 5k 字符且零降级 |
| 单跳检索 · 中长上下文 / 严控窗口      |                       `0` |               `16000` | 短/中消息全文直出，仅超长语料触发页面上限压缩；同字符预算下优于中档单条截断 |
| 单跳 HTTP `/search` · 长消息问答      |                       `0` |               `32000` | 覆盖绝大部分长对话消息，仅极端超长语料在尾部压缩，整体逼近无截断上限        |
| 离线全量基准对照                      |                       `0` |   `64000` / `1000000` | `64000` 基本贴近无截断上限；`1000000` 等价完全不截断                        |

经验法则：支持二次 `get` 时保持默认 `240 / 5500`；无 `get` 的单跳服务优先把 `searchPreviewCodePoints` 设为 `0`，只通过 `searchMaxCharacters` 控总成本，通常优于设置 `1280`/`1600` 这类中间单条上限。

向量化与子块切片环境变量（`NMG_EMBED_*`）：

| 变量                          | 默认值                                | 说明                                                                                                                                 |
| ----------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `NMG_EMBED_PROVIDER`          | 未设置（有 Base URL 时推断 `openai`） | 向量提供方：`openai`、`gemini`、`jina` 或 `cloudflare`。                                                                             |
| `NMG_EMBED_BASE_URL`          | 提供方默认                            | OpenAI 兼容 `/v1` 接口基地址。                                                                                                       |
| `NMG_EMBED_API_KEY`           | 未设置                                | 向量服务 API Key。                                                                                                                   |
| `NMG_EMBED_MODEL`             | 提供方默认                            | 向量模型名（同时决定向量索引模型 ID）。                                                                                              |
| `NMG_EMBED_PROFILE`           | 自动（`bge-en` / `qwen3`）            | Query/Document 提示词模板（`bge-en`、`qwen3`、`plain`）。                                                                            |
| `NMG_EMBED_CHUNK_CHARS`       | `2000`                                | 对齐句界的盲区补全窗口字符数（`128..16384`；`0` 关闭）。跳过主向量已覆盖的第 0 窗，仅对超长文本切分并按 `0.8·MaxP + 0.2·AvgP` 聚合。 |
| `NMG_EMBED_BATCH_SIZE`        | `32`                                  | 单次向量请求的最大输入条数。                                                                                                         |
| `NMG_EMBED_CHUNK_CONCURRENCY` | `4`                                   | 向量分批请求并发度（连接单线程本地模型服务时建议设为 `1`）。                                                                         |
| `NMG_EMBED_BACKFILL_LIMIT`    | `32`                                  | 每次 `/add` 或 `/search` 最多回填的待向量化记忆条数（`1..1024`）。                                                                   |
| `NMG_EMBED_TIMEOUT_MS`        | 提供方默认                            | 单次向量 HTTP 请求超时（毫秒）。                                                                                                     |

## 多模态行为

- Add 与 Search 接受有序 `text`/`image_url` parts（`type=text` 须非空；仅 Base64 data URL，支持 JPEG/PNG/WebP/GIF；共享协议单图解码至多 10 MiB、单次 Add 解码图片合计至多 30 MiB）。
- 检索使用随附描述文字加不透明的单图 SHA-256 引用。不要求、也不会调用任何图片描述模型；没有多模态向量。
- Search 在 `content` 返回原始有序 parts；`raw_content` 是原始证据 JSON。`content` 可能携带共享的条件式时间前缀（[展示策略](../src/surface/temporal-evidence-policy.json)）。
- 归因跟随消息角色；结构化内容标记携带格式、来源角色与内容哈希。

### 图片对象存储

`/add` 的格式保持不变。服务端解码 `image_url.url`，默认将原图放入数据库旁的 `<databasePath>.images/`，例如 `memory.sqlite.images/`。SQLite 保存文字、顺序、图片类型、摘要和引用。同一用户的相同图片共用对象。查询图片只用于检索，不会保存。单条检索仅为入选的结构化证据补充 `content` 和 `raw_content`，`rendered` 保留文字预览。

使用 S3 时先建好私有桶，向 HTTP 配置合并以下字段。端点须支持路径式访问，除本机回环外使用 HTTPS。启动前设置 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY`，临时凭据还需 `AWS_SESSION_TOKEN`。仅需在桶内 `nmg/images/` 下读写对象。

```json
{
  "imageS3": {
    "endpoint": "https://s3.us-east-1.amazonaws.com",
    "bucket": "my-private-images",
    "region": "us-east-1"
  }
}
```

备份和恢复时同时保留数据库与图片。更换存储位置前复制对象，保留用户目录和文件名。旧数据保持原状，升级后重放旧版内联图片请求可能返回 409。对象写入失败时不会提交对应记忆。数据库提交失败可能留下未引用的图片，删除记忆也不会自动清除共享对象。图片缺失或校验失败时查询返回错误。

## 多子句检索

Search 接受两种形状：旧形态的单 `query`（可带 `options`，每条变成 `query + ' ' + option` 子句），或 `queries` 列表（1–8 条独立子句，每条为字符串或 `{text, name}`）。**服务端不发明检索维度**，由调用方给出。所有子句按同一规则融合——同一 memory id 取最高分、排序、按 `top_k` 截断——响应为每条子句附一行，含在返回页上统计的 `contributed` 与 `exclusive`。`queries[0]` 是呈现子句。`queries` 与 `query` 或 `options` 同时出现会被拒绝。子句可带 `appendOnly: true`：其结果跳过页面、单独以 `appended` 字段返回，与页面去重并按 `top_k` 封顶。见[多子句检索决策](../docs/decisions/implemented/2026-10-23-onlion-multi-clause-search.zh-CN.md)与[只进追加段决策](../docs/decisions/implemented/2026-10-23-onlion-append-only-clauses.zh-CN.md)。

## 非目标

远端删除、异步 Add、HaluMem 操作级评分和流式运行暂未支持。面向本 HTTP 契约的评测适配器见[集成边界](../evals/omnimemeval/README.zh-CN.md#集成边界)。

## 云端参考资料

- [云端部署与 EdgeOne / COS 避坑参考](cloud-edgeone-notes.md) — 提炼自旧版迁移记录的 EdgeOne 函数限制、COS 条件写模拟与无状态 WASM 注意事项。
- [服务设计决策](../docs/decisions/implemented/2026-10-22-onlion-aml-cloud-service.zh-CN.md) — HTTP 证据契约的历史设计背景。
