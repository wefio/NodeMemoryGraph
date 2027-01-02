# NMG HTTP service (`onlion`)

[简体中文](README.zh-CN.md)

The NMG memory HTTP API exposes `/health`, `/add`, and `/search`. Run it locally
with `npm run http` via [`src/host/http/local-memory-http.ts`](../src/host/http/local-memory-http.ts),
which builds on the shared protocol and service in
[`src/host/http/memory-http-protocol.ts`](../src/host/http/memory-http-protocol.ts)
and [`src/host/http/memory-http-service.ts`](../src/host/http/memory-http-service.ts).

## Local memory HTTP

Use Node.js 24+ and run `npm ci` once at the repository root. The HTTP service runs from source without a global CLI, agent plugin or separate NMG daemon.

In PowerShell 7, start from the repository root or the `onlion` directory and enter two distinct, nonempty keys. If both variables are set in this terminal, run only the last line.

```powershell
$env:NMG_API_KEY = Read-Host "API key" -MaskInput
$env:NMG_ADMIN_KEY = Read-Host "Admin key" -MaskInput
npm run http
```

For Bun 1.5, replace the last line with `npm run http:bun`. Both commands use the same configuration. Installation and prompt generation still use Node.js and npm.

For local development use `npm run http:watch`. Bun restarts the process when imported source changes. This reopens the same configured database and interrupts active connections. Restart the command manually after editing the JSON configuration or prompt YAML.

JSON requests default to UTF-8. Legacy clients can declare a supported encoding such as GBK in the `Content-Type` charset parameter. Unsupported encodings return 415 and invalid byte sequences return 400. Size limits count the original bytes. JSON responses declare `application/json; charset=utf-8`.

The [default configuration](nmg-http.json) writes to `memory.sqlite` at the repository root. Check [health](http://127.0.0.1:8787/health), then use the API key in the [API console](http://127.0.0.1:8787/) or the admin key in [read-only diagnostics](http://127.0.0.1:8787/admin). Press Ctrl+C in the launching terminal to stop the service.

### API console and local diagnostics

Open `/` on the HTTP listener to use the [API console](admin-panel-template.html).
The page sends real requests to the same origin. A write persists immediately.
The console keeps keys in memory only and substitutes `NMG_API_KEY` in copied
shell commands. Use HTTPS when connecting remotely.

The supplied configuration enables diagnostics. Add `"adminKeyEnv": "NMG_ADMIN_KEY"` to a custom
HTTP configuration and set that environment variable to a separate secret
before starting the service. Use a loopback listener and keep `/admin` and its
subpaths out of public reverse proxies. Open `/admin` and enter the admin key
to read `GET /admin/status`. Without this setting the routes return 404.

The report covers this HTTP process, scheduler, resident cache and SQLite pool.
Pool hits count backend reuse. Server processing times include errors and use
the last 128 completed requests per operation. No request bodies or identifiers
are retained by the counters. Refresh manually to take a new sample.

### Select a configuration file

From the repository root, run `npm run cli "--" http --config ./onlion/nmg-http.json` and substitute your configuration path. Keep the quotes around `"--"` in PowerShell so npm forwards the remaining arguments.

With a [global CLI installation](../skills/nmg-memory/SKILL.md#setup-and-connections), check the revision and path with `nmg --version --json`. Use `nmg http --config ./onlion/nmg-http.json` from the root or `nmg http --config ./nmg-http.json` inside `onlion`. The global command picks up checkout changes on the next deployment.

For an unauthenticated local API without diagnostics, save the following settings to a separate file and pass its path to `--config`.

```json
{
  "databasePath": "./http-test.sqlite",
  "host": "127.0.0.1",
  "port": 8787,
  "defaultTopK": 20,
  "maxRequestBytes": 50331648
}
```

`databasePath` is required. Resolve relative paths from the config file's directory.
The other values are defaults. To protect Add and Search, set `apiKeyEnv` to the name
of an environment variable containing the key; clients send `Authorization: Bearer <key>`.
A non-loopback bind requires a key.

```sh
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/add -H 'Content-Type: application/json' \
  -d '{"user_id":"demo","session_id":"s1","request_id":"r1","messages":[{"role":"user","content":"I prefer morning meetings."}]}'
curl http://127.0.0.1:8787/search -H 'Content-Type: application/json' \
  -d '{"user_id":"demo","query":"When should meetings be scheduled?","top_k":5}'
```

The local listener isolates SQLite namespaces by `user_id`. Each Add atomically
writes up to 128 messages. Repeating the same request ID and payload replays the
receipt. Changing the payload with the same ID yields `409`. Search accepts
single `query` (optionally with `options`) or `queries`, plus an optional `now`
(`current_time`/`timestamp`) reference clock for relative date windows and
due-today reminders. Single-clause queries return the same admitted memories in
`data` and `rendered`, up to `top_k`. A tight character budget can reduce that
count. In `data`, use `preview` for `search_candidate` rows and `cue` for
`associative_cue` rows. The HTTP listener and daemon sessions use separate
memory namespaces.

### Configuration Reference

Optional fields in `nmg-http.json`:

| Field                     | Type & Default           | Purpose                                                                                 |
| ------------------------- | ------------------------ | --------------------------------------------------------------------------------------- |
| `databasePath`            | `string` (required)      | SQLite database path (relative to the config file).                                     |
| `host`                    | `string` (`"127.0.0.1"`) | Listener bind address; non-loopback requires `apiKeyEnv`.                               |
| `port`                    | `integer` (`8787`)       | TCP port (`0..65535`; `0` lets the OS pick an ephemeral port).                          |
| `apiKeyEnv`               | `string` (unset)         | Env var holding the Bearer token required by `/add` and `/search`.                      |
| `adminKeyEnv` | `string` (unset) | Environment variable for the separate loopback diagnostics key. |
| `defaultTopK`             | `integer` (`20`)         | Default `top_k` when omitted on `/search` (`1..100`).                                   |
| `maxRequestBytes`         | `integer` (`50331648`)   | Maximum HTTP JSON body size in bytes (`48 MiB`).                                        |
| `searchPreviewCodePoints` | `integer` (`240`)        | Per-record focused preview cap (`0..100000`; `0` disables clipping).                    |
| `searchMaxCharacters`     | `integer` (`5500`)       | Explicit search page body character budget (`256..1000000`).                            |
| `focusSearchPreview`      | `boolean` (`true`)       | Center previews on matched query terms and emit the `query=...` header line.            |
| `searchBudgetAdmission`   | `string` (body-only)     | Budget mode: `"body"`, `"statement"`, or `"rendered"` (hard total-text ceiling).        |
| `preprocessMessages`      | `boolean` (`false`)      | Enable deterministic `forget_directive`, preference extraction, and user profile view.  |
| `sortResultsByTime`       | `boolean` (`false`)      | Display admitted single-clause search results chronologically in `data` and `rendered`. |
| `runtime`                 | `object` (inherited)     | Override scheduler settings for the HTTP service. See the example below.                |

#### HTTP overload protection

Both limits are off by default. Set the following top-level JSON fields or their environment variables and restart the listener. JSON takes precedence per field. Use safe integers in JSON and decimal digits in the environment.

| JSON field | Environment variable | Unit and default |
| --- | --- | --- |
| `maxInFlightRequests` | `NMG_HTTP_MAX_IN_FLIGHT_REQUESTS` | Requests across `/add`, `/delete` and `/search`. Zero disables the cap. |
| `egressBytesPerSecond` | `NMG_HTTP_EGRESS_BYTES_PER_SECOND` | Successful `/search` body bytes per second. Zero disables the budget. |
| `egressBurstBytes` | `NMG_HTTP_EGRESS_BURST_BYTES` | Positive bucket capacity in bytes. Requires a positive rate and defaults to one second of that rate. |

For example, to try a 5 Mbps link with pages around 126 KB, merge these fields into the listener configuration.

```json
{ "maxInFlightRequests": 2, "egressBytesPerSecond": 600000, "egressBurstBytes": 190000 }
```

Size the burst above a typical encoded page. Leave room for headers, other routes and traffic sharing the link. Each listener has its own bucket. It starts full, reserves the previous page size for each encoding (a full bucket on first use), then charges the actual body. A page larger than the burst can run from a full bucket and leaves debt. The listener admits or rejects whole requests. Large or changing pages can temporarily exceed the rate.

With a byte budget the listener negotiates gzip for search JSON of at least 1,024 bytes, using level 1 like the deployment proxy. It charges the body sent to the proxy, before any further transformations. With the budget off the proxy handles compression.

Shared overload returns `503` with `error.code=service_overloaded` and `error.reason=inflight` or `egress`. Wait at least the integer seconds in `Retry-After`. A refused request spends no tenant credits. Tenant limits and the existing add backfill watermark return `429`. Health and local diagnostics stay available. When enabled, `/admin/status` and the copied snapshot show cumulative `shed` counts by reason since startup. Measure successful response latency at the client because the panel includes refusals and excludes network transfer.

#### Trial configuration for sustained concurrent search

Keep the default latency objective for interactive use. For sustained concurrency with memory to spare, merge the top-level `runtime` object below into `nmg-http.json`. Keep your database path, listener and authentication settings. Restart the HTTP service to apply the changes.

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

`maxWorkers` caps worker dispatch. `maxConcurrentReads` independently caps concurrent root snapshot reads per scheduler. If HTTP and the daemon are the only two scheduler processes on one host, set `hostPartitions: 2` in both to divide each governor's estimated host allowance statically. The HTTP file only affects HTTP. Set `runtime` in the daemon's `nmg.config.json` for plugins using that daemon.

In the [concurrent ranking experiment](../docs/experiments/runtime/unified-runtime-convergence-2026-11-25.md#shared-admission-and-subgraph-placement), four workers shortened warm batches but increased cold start time and memory use. Compare throughput, P95 latency and peak memory on your workload. To roll back, restore the previous `runtime` settings or remove the field if previously absent, then restart.

#### Focused explicit search

Single-clause `/search` defaults to `focusSearchPreview: true`. Previews focus on the densest multi-term match cluster among the first 32 query terms by length, align ASCII word boundaries, and mark clipped edges with `…`; rendered text also includes a single-line `query=...` chrome header (up to 120 code points). Without a literal match, the sentence-aligned prefix remains. Set `focusSearchPreview: false` to restore prefix previews and omit the `query=...` header. JSON and text share one selection.

Layout admission defaults to **body-only** character budgeting (counting displayed candidate bodies in UTF-16 units; IDs, labels, `query=...`, chrome lines, separators, and `omitted=N` are excluded, so **the complete response can exceed `searchMaxCharacters`**).

```json
{
  "focusSearchPreview": true,
  "searchBudgetAdmission": "body",
  "searchPreviewCodePoints": 240,
  "searchMaxCharacters": 4096
}
```

A long record contributes a focused preview, with a compact fallback of up to 96 code points when tight on budget. With `searchBudgetAdmission`:

- `"body"` (or omitted when `searchLengthExponent` is zero): preserves ranked admission, ignores `searchLengthExponent`, and counts displayed candidate bodies only.
- `"statement"`: keeps body-only layout budgeting while weighting candidates by original statement length before hydration when `searchLengthExponent` (up to `2`) is positive.
- `"rendered"`: enforces a hard total rendered-text ceiling (`searchMaxCharacters`) including IDs, labels, headers, and notices, and weights by formatted length during layout when `searchLengthExponent` is positive.

Restart the service after configuration changes.

#### Recommended search budgets by scenario

Single-clause `/search` shares `searchPreviewCodePoints` and `searchMaxCharacters` across both `data` and `rendered`:

| Scenario                                        | `searchPreviewCodePoints` | `searchMaxCharacters` | Notes                                                                                      |
| ----------------------------------------------- | ------------------------: | --------------------: | ------------------------------------------------------------------------------------------ |
| Default / interactive agent (`search + get`)    |         `240` _(default)_ |    `5500` _(default)_ | Fits ~20 records with minimal token cost for clients that follow up with `get`             |
| Single-shot · normal chat / notes (compact)     |                     `480` |               `11000` | Recovers full-text recall on normal multi-turn chats (e.g. LoCoMo) at ~5k chars, zero drop |
| Single-shot · medium context / tight window cap |                       `0` |               `16000` | Keeps short/medium hits unclipped and only compresses ultra-long tails via page budget     |
| Single-shot HTTP `/search` · long-message QA    |                       `0` |               `32000` | Saturates long conversational turns while keeping ultra-long corpora bounded               |
| Offline unclipped benchmark baseline            |                       `0` |   `64000` / `1000000` | `64000` sits within ~0.05 pp of unclipped recall; `1000000` effectively disables clipping  |

Rule of thumb: keep the `240 / 5500` default when a `get` step is available; for single-shot HTTP callers without `get`, prefer `searchPreviewCodePoints: 0` with `searchMaxCharacters` (`16000` or `32000`) rather than mid-range per-record caps like `1280` or `1600`.

Embedding & sub-chunk environment variables (`NMG_EMBED_*`):

| Variable                      | Default                             | Purpose                                                                                                                                                                 |
| ----------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NMG_EMBED_PROVIDER`          | inferred (`openai` if base URL set) | Provider family: `openai`, `gemini`, `jina`, or `cloudflare`.                                                                                                           |
| `NMG_EMBED_BASE_URL`          | provider default                    | OpenAI-compatible embeddings base URL.                                                                                                                                  |
| `NMG_EMBED_API_KEY`           | unset                               | Provider API key.                                                                                                                                                       |
| `NMG_EMBED_MODEL`             | provider default                    | Embedding model ID (also selects vector table index ID).                                                                                                                |
| `NMG_EMBED_PROFILE`           | auto (`bge-en` / `qwen3`)           | Query/document prompt profile (`bge-en`, `qwen3`, `plain`).                                                                                                             |
| `NMG_EMBED_CHUNK_CHARS`       | `2000`                              | Geometric blind-spot window size in chars (`128..16384`; `0` disables). Drops window 0 (covered by the primary vector) and blends sub-chunks via `0.8·MaxP + 0.2·AvgP`. |
| `NMG_EMBED_BATCH_SIZE`        | `32`                                | Inputs per embedding HTTP request.                                                                                                                                      |
| `NMG_EMBED_CHUNK_CONCURRENCY` | `4`                                 | Concurrent embedding requests (use `1` for single-threaded local servers).                                                                                              |
| `NMG_EMBED_BACKFILL_LIMIT`    | `32`                                | Max pending memories backfilled per `/add` or `/search` call (`1..1024`).                                                                                               |
| `NMG_EMBED_TIMEOUT_MS`        | provider default                    | Per-request embedding HTTP timeout in milliseconds.                                                                                                                     |

## Multimodal behavior

- Add and Search accept ordered `text`/`image_url` parts (`type=text` must be
  nonempty; `image_url.url` accepts Base64 PNG/JPEG/WebP/GIF data URLs, up to
  10 MiB decoded per image and 30 MiB combined decoded images per Add on the
  shared protocol).
- Retrieval uses the supplied caption text plus opaque per-image SHA-256
  references. No image-description model is required or invoked, and there is
  no multimodal embedding.
- Search returns the original ordered parts in `content`; `raw_content` is the
  original evidence JSON. `content` may carry the shared conditional temporal
  prefix ([the presentation policy](../src/surface/temporal-evidence-policy.json)).
- Attribution follows the message role; the structured-content marker carries
  format, source role and content hash.

### Image object storage

Keep sending data URLs in `image_url.url` to `/add`. By default the service decodes images into `<databasePath>.images/` beside the database, for example `memory.sqlite.images/`. SQLite stores text, ordering, media types, hashes and references. Identical images share an object within one user. Query images are never stored. Single-clause search adds `content` and `raw_content` only to admitted structured evidence. The `rendered` field keeps text previews.

For S3, create a private bucket and merge these fields into the HTTP configuration. Use a path-style endpoint with HTTPS except on loopback. Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` before launch, plus `AWS_SESSION_TOKEN` for temporary credentials. Grant object reads and writes under `nmg/images/` in that bucket.

```json
{
  "imageS3": {
    "endpoint": "https://s3.us-east-1.amazonaws.com",
    "bucket": "my-private-images",
    "region": "us-east-1"
  }
}
```

Back up and restore the database and images together. Copy objects with their user directories and filenames before changing stores. Existing data stays in place. Replaying an old inline image request after upgrading can return 409. An upload failure prevents the memory commit. A failed database commit can leave unreferenced images. Removing a memory does not automatically delete shared objects. Missing or corrupt images fail the search.

## Multi-clause search

Search accepts either the legacy single `query` (optionally with `options`, which
become `query + ' ' + option` clauses) or a `queries` list of one to eight
independent clauses, each a string or `{text, name}`. The server never invents a
retrieval dimension: the caller supplies them. All clauses are fused the same
way — highest score per memory id, sorted, capped at `top_k` — and the response
adds one row per clause with `contributed` and `exclusive` counts over the
returned page. `queries[0]` is the presentation clause. Sending `queries`
together with `query` or `options` is rejected. A clause may carry
`appendOnly: true`: its results skip the page and come back in a separate
`appended` field, deduplicated against the page and capped at `top_k`. See
[the multi-clause decision](../docs/decisions/implemented/2026-10-23-onlion-multi-clause-search.md)
and [the append-only decision](../docs/decisions/implemented/2026-10-23-onlion-append-only-clauses.md).

## Non-goals

Remote deletion, async Add, HaluMem materialized-operation scoring, and
streaming lifecycles are out of scope; see
[the integration boundary](../evals/omnimemeval/README.md#integration-boundary)
for the evaluation adapter that targets this HTTP contract.

## Cloud references

- [Cloud & EdgeOne notes](cloud-edgeone-notes.md) — distilled constraints and
  pitfalls for EdgeOne Cloud Functions, Tencent COS conditional-write emulation,
  and stateless WASM packaging.
- [Service design decision](../docs/decisions/implemented/2026-10-22-onlion-aml-cloud-service.md)
  — historical context on the HTTP evidence contract.
