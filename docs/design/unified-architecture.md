# Unified memory, storage, coordination, and Harness architecture

[中文](unified-architecture.zh-CN.md) · [Terms used](unified-architecture.terms.yaml)

**Status:** draft
**Related:** [accepted direction](../decisions/implemented/2026-11-05-unified-architecture-direction.md), [system model](design.md#responsibility-boundaries)

## Purpose and boundary

This design defines target boundaries for the memory engine, replaceable memory backends, local multi-Agent coordination, and Harness plugins. The [portable backend contract](unified-architecture/native-backends.md) owns the opt-in implementation slice and its limits.

SQLite owns memory, indexes, graph relations and write receipts. HTTP image objects are isolated by user and stored in files or S3. The database keeps only references and metadata for new images.

The engine retains graph organization and memory meaning. [Graph activation and consolidation rules](design/active-graph-activation-and-consolidation.md) still govern optional features; this refactor enables or promotes no Lab feature.

## Module boundaries

```mermaid
flowchart TB
  Host[Local Harness] --> Integration[NMG Harness plugins: shared integration]
  Durable[pi durable: cloud Harness] --> Integration
  Gateway[Magpie gateway: candidate] --> Integration
  Integration -->|local HTTP JSON-RPC| Daemon[Local Daemon]
  Integration -->|authenticated HTTP| Cloud[Cloud memory API]
  Cloud[Cloud memory API] --> Engine[Memory engine]
  Daemon --> Engine
  Engine --> Port[Memory backend contract]
  Port --> SQL[SQLite backend]
  HTTP[HTTP service] --> Engine
  SQL --> LocalDB[(Local SQLite)]
  HTTP --> Objects[(Local or S3 image objects)]
  Daemon --> Coordination[Local coordination service]
  Coordination --> LocalDB
```

Local memory and coordination share a SQLite file with separate tables. Transport and image storage stay outside the engine.

| Module | Owns | Delegates |
| --- | --- | --- |
| Memory engine | Admission, stable identity, provenance, scope and residence, version replacement, node membership, graph transformations, graph expansion, bounded disclosure | Persistence, physical indexes, candidate retrieval |
| Memory backend | Consistent reads, data and index persistence, atomic commits, conflict detection, physical recovery, retrieval execution | Memory meaning and permission decisions |
| Coordination service | Board/task lifecycle, claims, leases, run facts, events, subscriptions and delivery receipts | Local SQLite transactions; host delivery through an explicit capability |
| Harness plugins | Shared integration behavior plus host events, tools and presentation | Memory operations to the local/cloud service; coordination only to the local daemon |

The backend may provide text, vector, hybrid, or graph access. NMG controls relations and their effect on disclosed context. Similarity does not authorize graph changes. Explicit nodes, memberships and edges with suitable lookup and commits suffice; a graph database is not required.

## Storage contract

The boundary covers reads, queries, graph access and commits through domain identities and changes. It excludes SQL, database connections, file pages and provider-specific filters. This TypeScript sketch is not an exported API; its domain types need definitions during implementation.

```ts
interface MemoryBackend {
  openRead(namespace: Namespace): Promise<ReadView>;
  get(view: ReadView, ids: readonly MemoryId[]): Promise<MemoryWithEvidence[]>;
  candidates(view: ReadView, query: CandidateQuery): Promise<CandidatePage>;
  neighbors(view: ReadView, query: GraphQuery): Promise<GraphPage>;
  closeRead(view: ReadView): Promise<void>;
  commit(request: {
    namespace: Namespace;
    operationId: string;
    payloadHash: string;
    expectedRevision: Revision;
    changes: MemoryChangeSet;
  }): Promise<CommitOutcome>;
}
```

`Namespace` is a trusted storage/security boundary selected after authentication. It is distinct from a record's semantic scope, a graph node, or a host-supplied project path. A read view pins one committed revision and has an explicit lifetime; it is not a copy of all records. Its handles remain internal. A separate public `get` request follows the existing evidence/disclosure contract and does not inherit an expired internal snapshot.

`MemoryChangeSet` describes a bounded domain mutation: records, evidence references, versions, node membership and edges that must change together. It excludes host I/O and model calls. The first atomic boundary is one namespace. No transaction spans memory backends, namespaces, or memory and local coordination stores. Physical layout may group isolated namespaces; it need not allocate an engine process or open database per user.

### Commit invariants

1. The same operation ID and canonical payload hash return the recorded receipt without applying the write again, including after a lost reply. Reusing an ID with different content fails. Check the receipt before rejecting a retry for a stale revision.
2. A successful commit makes the memory, required evidence links, version changes, graph changes, required query indexes and receipt visible together. A failed attempt publishes none of that change set. Unreachable staged objects are not visible domain records.
3. A conflict returns a typed refusal. The engine reads a fresh view and replans; it does not blindly replay decisions made from stale duplicate or version state. Stable operation identity and explicit timestamps survive retries.
4. Reads and graph expansion through one view use the same revision. An unsupported mutation fails before publication; a backend must not silently drop edges or provenance.
5. Optional vector preparation may lag. A receipt distinguishes committed data from vector readiness; lexical/filter access to a committed record is available. An ingestion API's queued/accepted acknowledgement is separate from a committed backend receipt.
6. Each backend documents its durability mode and failure boundary. A reply reports durable commit under that mode, not merely an in-process buffer update. External embedding, summarization and object I/O never hold a local SQLite transaction open.

Logical deletion and withdrawal take effect in every public read/search/graph path before physical cleanup. Retained versions do not authorize disclosure of withdrawn content. Recovery and retention policies must keep snapshots readable for their promised lifetime and bound the retention of operation receipts; an expired idempotency window must not silently imply permanent replay protection.

### Retrieval contract

The engine passes a typed query, mandatory namespace/scope/time/withdrawal constraints, a result limit, and a deadline. Filter pushdown may narrow candidates, but every disclosed record is also checked against those constraints. A backend that cannot filter safely fails or uses a bounded safe fallback; it does not return unrestricted data.

Backends may use different analyzers, indexes, ranking and approximate vector search. Scores are backend-local and are not compared across providers. Candidate results identify their records and revision; pagination preserves the read view. A lexical path remains available without an embedding service. NMG can use a backend's hybrid ranking directly, then perform bounded graph expansion and evidence projection. Exact ranking equality with SQLite is not a compatibility requirement; identity, visibility, limits and graph semantics are.

## Backend implementations

### SQLite backend

Use native transactions, indexes and queries. Extract the memory-facing boundary from the store assembly, base transaction ownership, and memory writes. Preserve the single owner of each transaction and the synchronous callback rule. Schema migration remains backend-owned. Shared domain invariants move behind the engine boundary rather than being copied into an object adapter.

### Image object storage

Store images before committing SQLite references. Search reads images only for selected memories. [Configuration and recovery](../../onlion/README.md#image-object-storage) cover both the database and the objects.

## Local coordination

Extract coordination ownership into a local SQLite service/store boundary. Keep board mutations, task/run facts and required receipts in one local transaction when a transition requires them together. Preserve the [event contract](board-event-records.md), [state-space contract](state-spaces.md), and [task-unit storage ownership](task-unit-semantics-obligations/lifecycle-and-integration-prerequisites/host-lifecycle-run-records-and-daemon-clients.md).

Separate interfaces and table ownership while sharing one SQLite file in the default pure local deployment. Sharing a file does not merge operation or transaction ownership. No generic remote memory API exposes a coordination database. A task result becomes durable memory only through an explicit governed memory write. When coordination refers to a memory operation, use a stable operation/reference and retry/reconciliation; do not imply cross-store atomic completion. Session Active Graph state and disclosure belong to the session's memory service, local or cloud, distinct from the shared Task Board.

## Shared Harness integration

The [Harness integration design](unified-architecture/harness-integration.md) owns shared session behavior, host capabilities, the pi durable binding, the Magpie gateway candidate, API requirements and recovery. It composes existing session flows and tool surfaces; the Harness owns Agent execution and durable scheduling. pi durable is the selected cloud host, with compatibility subject to the design's validation gates.

Local plugins use the daemon; the pi durable plugin uses the authenticated cloud memory API. This is an endpoint choice within the shared integration contract, not a separate Agent loop. NMG coordination remains local even when the cloud host supports its own durable tasks.

## Validation and migration gates

| Gate | Required evidence | Failure response |
| --- | --- | --- |
| Domain contract | Run identical write/replay/conflict, evidence, versions, node/edge mutation, withdrawal, scope and snapshot cases against each backend | Fix the adapter or reject the backend; do not weaken memory invariants |
| Image storage | Verify file and S3 round trips, isolation and failure handling | Reject writes or fail reads |
| Deployment | Build and boot the intended Node/cloud target; exercise real object-store access without a live model | Choose an explicit supported runtime or keep the candidate unselected |
| Cost and retrieval | Compare many small namespaces and fewer large ones, cold/warm reads, frequent updates and concurrent writers; measure quality, P95 latency, requests, transferred bytes, memory and compaction | Adjust partition/batch/cache policy or retain SQLite for that workload |
| Harness | Exercise a local host and pi durable through shared integration, including cancellation, session changes, unsupported capabilities, durable replay and rejected delivery | Keep host-specific contracts explicit and repair the shared seam |
| Data migration | Check identity/counts, evidence, versions, graph integrity and representative query coverage; preserve the source and a tested rollback path | Stop cutover and continue on the source |

Migration takes a consistent source snapshot or establishes a catch-up boundary, imports stable IDs and relations, catches up writes and cuts over one namespace with its writer fenced. Carry forward the supported idempotency window or explicitly drain outstanding operations before switching. Keep the source for rollback; once new writes reach the target, rollback needs a tested reverse catch-up or a writer pause, not a blind pointer switch. No format conversion deletes the only retained evidence.

The [completion audit](completion-audit.md#portable-memory-backend-slice) records implementation evidence. Production library adoption, partition policy, file separation and performance targets remain gated.
