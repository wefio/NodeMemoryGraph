# Online Embedding Providers

[English](online-embeddings.md) | [简体中文](online-embeddings.zh-CN.md) · [Terms](online-embeddings.terms.yaml)

NMG can keep its memory database and ANN index local while sending only the
text that needs embedding to a hosted provider. The Pi extension, index
commands, and benchmark bridge share the [provider registry](../../src/providers/embedding-provider.ts).

Set `NMG_EMBED_PROVIDER` to enable a provider. After changing provider, model,
dimensions, or preprocessing, run `npm run index:embeddings`; the resulting
index identity prevents vectors from incompatible configurations being mixed.
Pi continues to use FTS5 until the selected record index is ready and falls
back to FTS5 when an online request fails.

Free allocations and rate limits are provider policies, not NMG guarantees.
They can change, and free-tier inputs may be used to improve provider products.
Do not send sensitive memories unless the provider's data policy is acceptable.

The shared factory keeps a query embedding cache per configured client. Keys
are exact query inputs. Least-recently-used eviction bounds it to 2,048 entries
and approximately 24 MiB of text and vector payloads. Each caller receives its
own array. Document embedding uses its existing path. Clients that explicitly
provide a data isolation scope can reuse completed values across instances.
The shared cache is bounded independently and expires entries after ten minutes.
Onlion scopes reuse to the user and provider configuration. Its cache keys are
hashed and provider calls and cancellation remain request-local. The wrapper
also preserves the configured transport timeout for callers that budget each
attempt.

## Cloudflare Workers AI

The default is the multilingual `@cf/baai/bge-m3` model through Cloudflare's
OpenAI-compatible endpoint.

```powershell
$env:NMG_EMBED_PROVIDER = "cloudflare"
$env:CLOUDFLARE_ACCOUNT_ID = "..."
$env:CLOUDFLARE_API_TOKEN = "..."
npm run index:embeddings
```

`NMG_CLOUDFLARE_ACCOUNT_ID` and `NMG_EMBED_API_KEY` are equivalent NMG-specific
credential names. Override `NMG_EMBED_MODEL` to select another Workers AI
embedding model.

## Google Gemini

The default is `gemini-embedding-001`. NMG uses `batchEmbedContents` and sends
`RETRIEVAL_QUERY` for recall queries and `RETRIEVAL_DOCUMENT` for stored
memories.

```powershell
$env:NMG_EMBED_PROVIDER = "gemini"
$env:GEMINI_API_KEY = "..."
npm run index:embeddings
```

Set `NMG_EMBED_DIMENSIONS` when a smaller output vector is desired.

## Jina AI

The default is `jina-embeddings-v3` through its OpenAI-compatible endpoint.

```powershell
$env:NMG_EMBED_PROVIDER = "jina"
$env:JINA_API_KEY = "..."
npm run index:embeddings
```

## Generic OpenAI-compatible endpoint

Arbitrary OpenAI-compatible embedding services remain available:

```powershell
$env:NMG_EMBED_PROVIDER = "openai"
$env:NMG_EMBED_BASE_URL = "http://127.0.0.1:8000/v1"
$env:NMG_EMBED_MODEL = "Qwen/Qwen3-Embedding-0.6B"
$env:NMG_EMBED_PROFILE = "qwen3"
npm run index:embeddings
```

For backward compatibility, setting `NMG_EMBED_BASE_URL` without
`NMG_EMBED_PROVIDER` selects `openai`.

## Shared options

| Variable               | Meaning                                                                     |
| ---------------------- | --------------------------------------------------------------------------- |
| `NMG_EMBED_API_KEY`    | Provider-neutral credential override                                        |
| `NMG_EMBED_MODEL`      | Provider model override                                                     |
| `NMG_EMBED_DIMENSIONS` | Requested output dimensions when supported                                  |
| `NMG_EMBED_BATCH_SIZE` | Maximum inputs per OpenAI-compatible HTTP request                             |
| `NMG_EMBED_CHUNK_CONCURRENCY` | Concurrent requests per configured provider connection in one process (default 4) |
| `NMG_EMBED_TIMEOUT_MS` | HTTP attempt timeout from dispatch through response decoding               |
| `NMG_EMBED_PROFILE`    | `plain`, `bge-en`, or `qwen3` preprocessing for OpenAI-compatible providers |
| `NMG_EMBED_TARGETS`    | `records` by default; optional `nodes,leaves,records`                       |

API keys are read from the environment, never stored in benchmark parameter
snapshots, index IDs, or the memory database.

Local search embeds distinct query texts in provider-sized batches. Query and
document traffic share the concurrency limit. A provider that allows concurrent
requests has one slot reserved for queries. HTTP 429 applies the provider's
`Retry-After` to both kinds of work in the same process. A recall deadline or a
disconnected search cancels queued work, HTTP reads and retries. The caller's
signal covers the whole operation. The [transport](../../src/providers/embedding-providers/http.ts)
starts a fresh attempt timer after acquiring concurrency and rate permits.

Document backfill counts embedding windows after long memories are split. The
OpenAI-compatible client limits each request to its configured batch size. A
BGE response that declares a smaller maximum lowers the client limit and
triggers one retry with smaller batches. The vector index publishes the page
after all its embedding batches succeed.

## Local HTTP backfill and cold search

The [namespace worker](../../src/host/http/http-vector-backfill.ts) runs one
asynchronous drain per service. While the index is empty, it selects at most
one provider batch and limits the estimated document tokens. An oversized
record can run alone in the background so all its windows stay together.
Once vectors exist, the worker uses the full backfill limit.

Search, background work and [cross-namespace batches](../../src/host/http/embedding-piggyback-batcher.ts)
share claims by namespace and record ID. Each saved record releases one
credit regardless of window count. A query can take unclaimed records past
the occupied prefix, subject to its remaining slots and a 600-token document
budget. A query cache hit can seed only that selection. If another batch
owns all eligible records, cold search waits for the next release in that
namespace and checks the index again. This also applies when the optional
backlog wait is zero. Hybrid retrieval requires a matching vector dimension.

On a query cache miss, [HTTP search](../../src/host/http/http-vector-backfill.ts)
gives the embedding request time to dispatch, then prepares the progressive
hybrid FTS5 pass on a short-lived read snapshot. A cache hit schedules no
extra read. The [SQLite backend](../../src/backends/sqlite/sqlite-backend.ts)
reuses the pass only for the same backend, query text, resolved filters and
revision. A memory write in any namespace can change global BM25 statistics
and invalidates the pass. Publishing vectors alone keeps it valid. The final
snapshot runs the ordinary lexical pass if preparation failed or expired.

Timeouts, network failures, HTTP 429 and server errors release claims before
the worker backs off exponentially and rereads pending records. Closing the
service cancels the wait. HTTP 400, 413 and 422 trigger record-level isolation.
Rejected records remain pending and are skipped for the service lifetime.
Other failures stop the pass. Inspect stderr for the error name and message.
To keep provider text out of copied diagnostics, `pool.lastBackfillError` in
`/admin/status` reports only an HTTP error status or a generic failure.

## Local response format negotiation

Set `NMG_EMBED_DOCUMENT_ENCODING=base64` for an OpenAI-compatible provider
whose packed Float32 document vectors have been checked. The shared client
requests packed documents directly, accepts a numeric response, and rejects
malformed packed batches. This setting leaves query encoding and the index
identity unchanged. Use the daemon's negotiated path for providers whose
packed representation is unknown.

The local daemon keeps separate format records for each endpoint, API model,
and query or document purpose. The record key also covers the embedding
configuration and credential identity. Find the records in
`<data-dir>/embedding-formats/`. Each JSON record shows the endpoint origin,
model, purpose, format, reason and check time. Credentials, inputs and vectors
stay out of the records.

For an OpenAI-compatible endpoint, the first eligible request can ask for
`encoding_format: "base64"`. The daemon checks the response order, dimensions
and finite Float32 values before comparing it with a numeric response to the
same request. Document vectors must match the Float32 values SQLite would
store from JSON. Query vectors must match the numeric values used for scoring.
Automatic recall can use an existing record and skips new probes.

An explicit format rejection triggers one numeric fallback. The daemon records
JSON after a successful fallback, a numeric response, or a verified difference
in the vector values. Timeouts, HTTP 429, cancellations and other transport
failures leave the decision alone. Records expire after seven days so that an
endpoint can be checked again on later use.

The native Gemini adapter keeps using `batchEmbedContents` with separate query
and document tasks and records native JSON when a request succeeds. Format
decisions do not affect the index identity or require re-embedding. For a
confirmed Base64 document response the SQLite writer can store the decoded
Float32 bytes directly.

## Core embedding interface

Core's [`VectorEmbedder`](../../src/engine/types.ts) is a synchronous text-to-vector
interface with `dimensions`, `model` and `embed(text): readonly number[]`.
The interface alone does not select a hosted provider or establish compatibility
between embedding spaces.
