# 在线 Embedding Provider

[English](online-embeddings.md) | [简体中文](online-embeddings.zh-CN.md) · [术语](online-embeddings.terms.yaml)

NMG 可将记忆数据库与 ANN 索引保留在本地，只把需要生成向量的文本发送给托管服务。Pi 扩展、索引命令与基准适配器共用[服务商注册表](../../src/providers/embedding-provider.ts)。

设置 `NMG_EMBED_PROVIDER` 以启用 provider。更改 provider、model、dimensions 或 preprocessing 后，运行 `npm run index:embeddings`；生成的 index identity 会阻止混用不兼容配置的向量。所选 record index 尚未就绪时，Pi 继续使用 FTS5；在线请求失败时也回退到 FTS5。

免费额度与速率限制由 provider 决定，不是 NMG 保证；政策可能变化，免费层输入也可能被用于改进 provider 产品。除非 provider 的数据政策可接受，否则不要发送敏感记忆。

共享 embedding 工厂为每个已配置的客户端保留进程内查询向量缓存。键为传给客户端的精确查询文本。容量上限为 2,048 项及约 24 MiB 的文本和向量有效载荷，超限逐出最近最少使用的项。查询结果独立复制。文档编码仍走原入口。
显式提供数据隔离范围的客户端可跨实例复用已完成的向量。共享缓存独立限容，条目十分钟后过期。Onlion 按用户和 provider 配置隔离，保存哈希键，编码调用和取消信号留在各自请求内。客户端包装保留传输层配置的超时，供调用方计算单次编码预算。

## Cloudflare Workers AI

默认使用 Cloudflare OpenAI-compatible endpoint 上的多语言模型 `@cf/baai/bge-m3`。

```powershell
$env:NMG_EMBED_PROVIDER = "cloudflare"
$env:CLOUDFLARE_ACCOUNT_ID = "..."
$env:CLOUDFLARE_API_TOKEN = "..."
npm run index:embeddings
```

`NMG_CLOUDFLARE_ACCOUNT_ID` 与 `NMG_EMBED_API_KEY` 是 NMG 专用的等价 credential 名称。可用 `NMG_EMBED_MODEL` 覆盖 Workers AI embedding model。

## Google Gemini

默认使用 `gemini-embedding-001`。NMG 调用 `batchEmbedContents`，为 recall query 发送 `RETRIEVAL_QUERY`，为存储的 memory 发送 `RETRIEVAL_DOCUMENT`。

```powershell
$env:NMG_EMBED_PROVIDER = "gemini"
$env:GEMINI_API_KEY = "..."
npm run index:embeddings
```

支持时，可通过 `NMG_EMBED_DIMENSIONS` 请求较小的输出向量。

## Jina AI

默认通过 OpenAI-compatible endpoint 使用 `jina-embeddings-v3`。

```powershell
$env:NMG_EMBED_PROVIDER = "jina"
$env:JINA_API_KEY = "..."
npm run index:embeddings
```

## 通用 OpenAI-compatible endpoint

也可使用任意 OpenAI-compatible embedding service：

```powershell
$env:NMG_EMBED_PROVIDER = "openai"
$env:NMG_EMBED_BASE_URL = "http://127.0.0.1:8000/v1"
$env:NMG_EMBED_MODEL = "Qwen/Qwen3-Embedding-0.6B"
$env:NMG_EMBED_PROFILE = "qwen3"
npm run index:embeddings
```

为兼容旧配置，若设置 `NMG_EMBED_BASE_URL` 而未设置 `NMG_EMBED_PROVIDER`，会选择 `openai`。

## 共享选项

| 变量 | 含义 |
|---|---|
| `NMG_EMBED_API_KEY` | provider-neutral credential override |
| `NMG_EMBED_MODEL` | provider model override |
| `NMG_EMBED_DIMENSIONS` | provider 支持时请求的输出维度 |
| `NMG_EMBED_BATCH_SIZE` | OpenAI 兼容接口每个 HTTP 请求最多接收的文本数 |
| `NMG_EMBED_CHUNK_CONCURRENCY` | 单个进程对同一服务商连接配置的请求并发上限，默认 4 |
| `NMG_EMBED_TIMEOUT_MS` | 单次 HTTP 请求从发出到响应解码完成的超时时间 |
| `NMG_EMBED_PROFILE` | OpenAI-compatible provider 的 `plain`、`bge-en` 或 `qwen3` preprocessing |
| `NMG_EMBED_TARGETS` | 默认 `records`；可选 `nodes,leaves,records` |

API key 只从环境变量读取，不写入 benchmark 参数快照、index ID 或 memory database。

本地检索对查询文本去重，按服务商允许的大小合批。查询和文档共用并发上限，上限大于 1 时给查询预留一个名额。收到 HTTP 429 后，同一进程的两类请求都遵守服务商的 `Retry-After`。调用方的取消信号覆盖排队、HTTP 读取和重试。[传输层](../../src/providers/embedding-providers/http.ts)取得并发和限流许可后，才为每次尝试启动独立计时器。

文档补齐按长记忆切分后的文本窗口计数。OpenAI 兼容客户端按配置限制每个请求的文本数。BGE 响应如果声明更低的上限，客户端会更新上限并按较小的批次重试一次。该页全部批次成功后，向量索引才写入整页结果。

## 本地 HTTP 回填与冷启动检索

每个命名空间的[回填服务](../../src/host/http/http-vector-backfill.ts)同时只运行一个异步排空任务。索引为空时，首批最多取一个服务商批次，并限制预估文档 token 数。超限的单条记录可由后台独立处理，保留全部窗口。索引已有向量后，后台恢复使用完整回填上限。

查询、后台回填和[跨命名空间合批](../../src/host/http/embedding-piggyback-batcher.ts)按命名空间和记录 ID 共享认领状态。每条记录写入后释放一份额度，与窗口数无关。查询可以越过已认领的前缀，按剩余槽位和 600 token 的文档预算选取尚未认领的记录。查询缓存命中时只能为已选记录补算向量。若其他批次已认领全部合格记录，冷查询等到本命名空间下一次释放认领后重新检查索引。即使可选的积压等待时间设为零，这条规则仍适用。混合检索要求索引与查询向量的维度匹配。

遇到超时、网络故障、HTTP 429 或服务端错误时，后台释放认领，指数退避后重新读取待处理记录。关闭服务会取消等待。遇到 HTTP 400、413 或 422 时，后台按记录逐条隔离。确认被拒的记录仍计入待处理数，当前服务实例会跳过它们。其他错误会停止本轮回填。可在 stderr 查看错误名称和消息。为了避免复制诊断时带出提供方的原始消息，`/admin/status` 的 `pool.lastBackfillError` 只显示 HTTP 错误状态码或通用失败提示。

查询缓存未命中时，[HTTP 检索](../../src/host/http/http-vector-backfill.ts)先给嵌入请求留出发送时间，再用短暂的读取快照预计算渐进式混合检索的 FTS5 初筛。缓存命中时不调度额外读取。[SQLite 后端](../../src/backends/sqlite/sqlite-backend.ts)只在后端实例、查询文本、解析后的过滤条件和修订号都一致时复用结果。任一命名空间写入记忆都可能改变全库 BM25 统计量，因此会使预计算失效。仅写入向量不影响复用。预计算失败或失效时，正式读取在自己的快照上执行常规词法初筛。

## 本地响应格式协商

对已验证紧凑 Float32 文档向量的 OpenAI 兼容端点，可设 `NMG_EMBED_DOCUMENT_ENCODING=base64`。
共享客户端直接请求紧凑文档向量，接受数字数组响应，并拒绝无效的紧凑批次。该设置保留查询编码和索引标识。
端点的紧凑表示未知时，使用 daemon 的协商路径。

本地 daemon 按端点、API 模型和用途分别记录查询与文档的格式。记录键也区分 embedding 配置和凭据身份。记录位于 `<data-dir>/embedding-formats/`，每份 JSON 包含端点的 origin、模型、用途、格式、原因和检查时间。文件中没有密钥、输入文本或向量。

对于 OpenAI 兼容端点，首次符合条件的请求可以尝试 `encoding_format: "base64"`。daemon 检查响应顺序、维度和 Float32 值是否有限，再用同一个请求取得 JSON 数字数组做对照。文档向量须与 JSON 写入 SQLite 时的 Float32 值一致，查询向量须与评分用的数字值一致。自动召回使用已有记录，跳过新的探测。

端点明确拒绝格式选项时，回退请求一次数字数组。回退成功、端点直接返回数字数组、或两种格式的向量值不一致时，记录使用 JSON。限速、超时、取消和其他传输故障保留原判定。记录七天后过期，后续使用时可以重新协商。

Gemini 原生适配器继续用 `batchEmbedContents` 分别请求查询和文档，成功后记录原生 JSON。格式判定独立于现有向量索引的标识和数据。确认兼容的 Base64 文档响应可以解码成 Float32 字节，直接交给 SQLite 写入。

## Core 嵌入接口

Core 的 [`VectorEmbedder`](../../src/engine/types.ts) 是同步文本到向量接口，包含 `dimensions`、`model` 和 `embed(text): readonly number[]`。该接口本身不选择托管 provider，也不证明不同 embedding 空间兼容。
