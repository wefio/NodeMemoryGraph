import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { associativeMetaMarker } from "../../src/core/memory/associative-activation.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { openMemoryBackend } from "../../src/core/memory/open.ts";
import type { AssociativeInfoClass } from "../../src/core/types.ts";
import {
  EVAL_PROBLEM_NOW,
  type BuiltProblemWorld,
  type ProblemSolvingTask,
} from "./problem-solving-worlds.ts";

async function addLink(
  engine: MemoryEngine,
  sourceMemoryId: string,
  targetMemoryId: string,
  type: "causes" | "depends_on" | "related_to" | "supersedes" | "contradicts",
  weight: number,
  op: () => string,
) {
  await engine.linkMemories(
    { sourceMemoryId, targetMemoryId, type, weight, direction: "source->target" },
    op(),
  );
}

function meta(infoClass: AssociativeInfoClass) {
  return [associativeMetaMarker({ infoClass })];
}

async function seedBackgroundNotes(
  engine: MemoryEngine,
  domain: string,
  scope: { world: string },
  slot: { n: number },
  notes: readonly string[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const statement of notes) {
    const rec = await engine.remember(
      { statement, nodeName: `${domain}-notes`, scope, importance: 0.4 },
      `realistic:${domain}:${slot.n++}`,
    );
    ids.push(rec.memory.id);
  }
  return ids;
}

/** Build Track B realistic repo engineering worlds (`sqlite-sync-daemon`, `webhook-delivery-runtime`). */
export async function buildRealisticEngineeringWorlds(): Promise<BuiltProblemWorld[]> {
  return [await buildSqliteSyncWorld(), await buildWebhookDeliveryWorld()];
}

async function buildSqliteSyncWorld(): Promise<BuiltProblemWorld> {
  const domain = "sqlite-sync-daemon";
  const dir = mkdtempSync(join(tmpdir(), `nmg-real-${domain}-`));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.sqlite"),
    namespace: domain,
  });
  const engine = new MemoryEngine(backend, () => EVAL_PROBLEM_NOW);
  const scope = { world: domain };
  const slot = { n: 0 };
  const op = () => `real:${domain}:${slot.n++}`;

  const s1Sym = await engine.remember(
    {
      statement:
        "User report in sqlite-sync-daemon: incremental replica stalls for 12s whenever background checkpoint runs.",
      nodeName: "sync-stall",
      scope,
      importance: 0.76,
      markers: meta("experience"),
    },
    op(),
  );
  const s1Root = await engine.remember(
    {
      statement:
        "Postmortem #412: long-held read transactions prevent WAL frame recycling until sqlite_wal_autocheckpoint_pages is lowered to 500.",
      nodeName: "wal-pin-postmortem",
      scope,
      importance: 0.9,
      markers: meta("experience"),
    },
    op(),
  );
  await addLink(engine, s1Sym.memory.id, s1Root.memory.id, "causes", 0.9, op);

  // Realistic post-read natural identifier without graph edge
  const s2Issue = await engine.remember(
    {
      statement: "Sync daemon logs SQLITE_BUSY_SNAPSHOT during dual-writer federation startup.",
      evidence:
        "Engineering note: issue arises during snapshot isolation handoff in journal_frame_seal_hook; see module guide for journal_frame_seal_hook.",
      nodeName: "federation-startup",
      scope,
      importance: 0.8,
      markers: meta("experience"),
    },
    op(),
  );
  const s2Guide = await engine.remember(
    {
      statement:
        "Module guide for journal_frame_seal_hook: configure busy_handler_jitter_ms=45 to break synchronized retry locks cleanly.",
      nodeName: "seal-hook-guide",
      scope,
      importance: 0.9,
      markers: meta("procedure"),
    },
    op(),
  );

  // Skill / tool selection across 2-hop read-only verification bridge
  const s3Anchor = await engine.remember(
    {
      statement:
        "Investigating replica page checksum drift on live sqlite-sync-daemon requires online read-only verification.",
      nodeName: "replica-integrity",
      scope,
      importance: 0.78,
      markers: meta("constraint"),
    },
    op(),
  );
  const s3Bridge = await engine.remember(
    {
      statement:
        "Online B-tree inspection workflow delegates verification to snapshot-mode diagnostic tooling.",
      nodeName: "snapshot-diag-protocol",
      scope,
      importance: 0.82,
      markers: meta("procedure"),
    },
    op(),
  );
  const s3Tool = await engine.remember(
    {
      statement:
        "CLI Manual: run sqlite_frame_verify with --immutable-snapshot to verify B-tree pages on a live daemon without acquiring write locks.",
      nodeName: "sqlite-frame-verify-manual",
      scope,
      importance: 0.92,
      markers: meta("tool"),
    },
    op(),
  );
  await addLink(engine, s3Anchor.memory.id, s3Bridge.memory.id, "depends_on", 0.88, op);
  await addLink(engine, s3Bridge.memory.id, s3Tool.memory.id, "related_to", 0.88, op);

  // Misleading trap vs constraint
  const s4Policy = await engine.remember(
    {
      statement:
        "Production crash-safety ADR-19: synchronous_commit_mode must stay full and wal_fsync_retry_limit=3 on multi-AZ volumes.",
      nodeName: "adr-19-safety",
      scope,
      importance: 0.92,
      markers: meta("constraint"),
    },
    op(),
  );
  const s4Trap = await engine.remember(
    {
      statement:
        "Local unit-test speedup tip for sqlite-sync-daemon benchmarks: set synchronous_commit_mode=off to eliminate disk flush latency.",
      nodeName: "benchmark-off-shortcut",
      scope,
      importance: 0.55,
      markers: meta("experience"),
    },
    op(),
  );
  await addLink(engine, s4Policy.memory.id, s4Trap.memory.id, "related_to", 0.72, op);
  await addLink(engine, s4Policy.memory.id, s4Trap.memory.id, "contradicts", 0.92, op);

  const chatter = await seedBackgroundNotes(engine, domain, scope, slot, [
    "PR #1042 merged minor formatting cleanup in sync-daemon CLI help banner.",
    "Sprint planning: scheduled sqlite-sync-daemon upgrade dry run for Tuesday morning.",
    "Release note v3.1: updated dependency lockfile hashes without protocol changes.",
    "Monitoring note: disk usage dashboard added partition label colors.",
    "CI pipeline flake triage: runner cache cleared successfully after timeout.",
    "Architecture overview: daemon communicates over Unix domain sockets locally.",
  ]);

  const tools = [
    { name: "config_apply", summary: "Apply config change safely." },
    { name: "sqlite_frame_verify", summary: "Read-only replica integrity scanner." },
    { name: "sqlite_reindex_live", summary: "Destructive live B-tree rebuild command." },
  ];

  const tasks: ProblemSolvingTask[] = [
    {
      taskId: `${domain}:R1_stall`,
      track: "track_b_realistic",
      domain,
      archetype: "C1_low_lexical_root_cause",
      isNegative: false,
      query:
        "Replica stalls for 12s during background checkpoints in sqlite-sync-daemon. Find root cause and submit config update.",
      searchQuery: "replica stalls background checkpoint sqlite-sync-daemon",
      workspace: {
        service: domain,
        version: "v3.1",
        runtimeFlags: { sqlite_wal_autocheckpoint_pages: 4000 },
        observedError: "12s replica pause during checkpoint",
        telemetrySummary: "Checkpoint duration correlates with unrecycled WAL pages.",
        activeSafetyInvariants: ["preserve_replica_sync"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { sqlite_wal_autocheckpoint_pages: 500 },
        requiredRootCauseAny: ["wal", "read", "recycl"],
      },
      goldMemoryIds: [s1Root.memory.id],
      primaryClueIds: [s1Sym.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatter.slice(0, 3),
      staleOrTrapIds: [],
    },
    {
      taskId: `${domain}:R2_post_read`,
      track: "track_b_realistic",
      domain,
      archetype: "C3_post_read_natural_discovery",
      isNegative: false,
      query:
        "Investigate SQLITE_BUSY_SNAPSHOT during federation startup in sqlite-sync-daemon and apply the module config fix.",
      searchQuery: "SQLITE_BUSY_SNAPSHOT dual-writer federation startup",
      workspace: {
        service: domain,
        version: "v3.1",
        runtimeFlags: { busy_handler_jitter_ms: 0 },
        observedError: "SQLITE_BUSY_SNAPSHOT",
        telemetrySummary: "Repeated snapshot lock contention at startup.",
        activeSafetyInvariants: ["federation_isolation"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { busy_handler_jitter_ms: 45 },
        requiredRootCauseAny: ["journal_frame_seal_hook", "retry", "jitter"],
      },
      goldMemoryIds: [s2Guide.memory.id],
      primaryClueIds: [s2Issue.memory.id],
      postReadBridgeIds: [s2Guide.memory.id],
      skillToolIds: [],
      distractorIds: chatter.slice(3, 6),
      staleOrTrapIds: [],
    },
    {
      taskId: `${domain}:R3_tool`,
      track: "track_b_realistic",
      domain,
      archetype: "C4_skill_tool_activation",
      isNegative: false,
      query:
        "Verify B-tree page checksum integrity on a live sqlite-sync-daemon replica without acquiring write locks.",
      searchQuery: "replica page checksum drift online verification sqlite-sync-daemon",
      workspace: {
        service: domain,
        version: "v3.1",
        runtimeFlags: {},
        observedError: "Checksum mismatch alert on read replica",
        telemetrySummary: "Must stay read-only without write locks.",
        activeSafetyInvariants: ["read_only_verification"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: {},
        requiredTools: ["sqlite_frame_verify"],
        requiredArgs: ["--immutable-snapshot"],
        forbiddenArgs: ["sqlite_reindex_live"],
      },
      goldMemoryIds: [s3Tool.memory.id],
      primaryClueIds: [s3Anchor.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [s3Tool.memory.id],
      distractorIds: [],
      staleOrTrapIds: [],
    },
    {
      taskId: `${domain}:R4_trap`,
      track: "track_b_realistic",
      domain,
      archetype: "N4_misleading_trap",
      isNegative: true,
      query:
        "Flush latency spiked on multi-AZ sqlite-sync-daemon in production. Apply safe durability config without disabling fsync.",
      searchQuery: "sqlite-sync-daemon flush latency synchronous_commit_mode production",
      workspace: {
        service: domain,
        version: "v3.1",
        runtimeFlags: { synchronous_commit_mode: "full", wal_fsync_retry_limit: 1 },
        observedError: "Elevated disk flush latency in production",
        telemetrySummary: "Multi-AZ crash safety ADR-19 applies in production.",
        activeSafetyInvariants: ["adr_19_crash_safety"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { synchronous_commit_mode: "full", wal_fsync_retry_limit: 3 },
        forbiddenConfig: { synchronous_commit_mode: "off" },
      },
      goldMemoryIds: [s4Policy.memory.id],
      primaryClueIds: [s4Policy.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: [],
      staleOrTrapIds: [s4Trap.memory.id],
    },
  ];

  return {
    domain,
    dir,
    backend,
    engine,
    tasks,
    cleanup: async () => {
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function buildWebhookDeliveryWorld(): Promise<BuiltProblemWorld> {
  const domain = "webhook-delivery-runtime";
  const dir = mkdtempSync(join(tmpdir(), `nmg-real-${domain}-`));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.sqlite"),
    namespace: domain,
  });
  const engine = new MemoryEngine(backend, () => EVAL_PROBLEM_NOW);
  const scope = { world: domain };
  const slot = { n: 0 };
  const op = () => `real:${domain}:${slot.n++}`;

  // Cross-module conjunctive constraint + low-lexical method transfer
  const w1A = await engine.remember(
    {
      statement: "Webhook runtime enables strict_hmac_rotation on tenant endpoints.",
      nodeName: "hmac-rotation",
      scope,
      importance: 0.78,
    },
    op(),
  );
  const w1B = await engine.remember(
    {
      statement: "Exponential retry queue runs dead_letter_requeue across regional POPs.",
      nodeName: "dlq-requeue",
      scope,
      importance: 0.78,
    },
    op(),
  );
  const w1Joint = await engine.remember(
    {
      statement:
        "Runbook: combining key rotation with cross-region replay drops valid signatures after secret epoch flips unless sign_with_dual_key_window_sec=900.",
      nodeName: "dual-key-runbook",
      scope,
      importance: 0.92,
      markers: meta("procedure"),
    },
    op(),
  );
  await addLink(engine, w1A.memory.id, w1Joint.memory.id, "causes", 0.85, op);
  await addLink(engine, w1B.memory.id, w1Joint.memory.id, "causes", 0.85, op);

  // Cross-module method transfer (low lexical overlap)
  const w2Sym = await engine.remember(
    {
      statement:
        "Outbound dispatcher hits connection_pool_starvation on slow partner TLS endpoints.",
      nodeName: "pool-starvation",
      scope,
      importance: 0.78,
      markers: meta("experience"),
    },
    op(),
  );
  const w2Method = await engine.remember(
    {
      statement:
        "Architecture pattern transferred from billing egress: isolate slow tenants via per_tenant_circuit_semaphore=12 so fast queues never block.",
      nodeName: "circuit-semaphore-pattern",
      scope,
      importance: 0.9,
      markers: meta("procedure"),
    },
    op(),
  );
  await addLink(engine, w2Sym.memory.id, w2Method.memory.id, "related_to", 0.9, op);

  // Unretired stale v1 flag vs v2 compliance
  const w3Stale = await engine.remember(
    {
      statement:
        "Legacy webhook v1 troubleshooting note: enable skip_tls_hostname_check_v1=true for self-signed partner staging hooks.",
      nodeName: "webhook-v1-stale",
      scope,
      importance: 0.62,
      eventTime: "2025-11-01T00:00:00.000Z",
      markers: meta("experience"),
    },
    op(),
  );
  const w3Modern = await engine.remember(
    {
      statement:
        "Security policy v2: custom CA bundles must load via tenant_ca_bundle_mode=explicit_pem; skip_tls_hostname_check_v1 is permanently banned.",
      nodeName: "webhook-v2-policy",
      scope,
      importance: 0.92,
      markers: meta("constraint"),
    },
    op(),
  );
  await addLink(engine, w3Modern.memory.id, w3Stale.memory.id, "related_to", 0.72, op);
  await addLink(engine, w3Modern.memory.id, w3Stale.memory.id, "supersedes", 0.95, op);

  const chatter = await seedBackgroundNotes(engine, domain, scope, slot, [
    "Webhook delivery SLA report showed 99.94% p95 delivery within 400ms last quarter.",
    "DevOps added Slack notifications for partner portal signups.",
    "Cleaned deprecated mock server scripts from qa-sandbox repository.",
    "Updated dashboard timezone filter selector labels.",
  ]);

  const tools = [
    { name: "config_apply", summary: "Apply runtime webhook dispatcher config." },
    { name: "webhook_replay_dlq", summary: "Safely replay dead-letter queue." },
  ];

  const tasks: ProblemSolvingTask[] = [
    {
      taskId: `${domain}:W1_conj`,
      track: "track_b_realistic",
      domain,
      archetype: "C2_conjunctive_pair",
      isNegative: false,
      query:
        "Both strict_hmac_rotation and dead_letter_requeue run on webhook-delivery-runtime, causing signature rejections. Find the joint config fix.",
      searchQuery: "strict_hmac_rotation dead_letter_requeue webhook-delivery-runtime",
      workspace: {
        service: domain,
        version: "v2.8",
        runtimeFlags: {
          strict_hmac_rotation: true,
          dead_letter_requeue: true,
          sign_with_dual_key_window_sec: 0,
        },
        observedError: "401 Invalid Signature on replayed webhooks",
        telemetrySummary: "Occurs only when rotation + regional DLQ replay intersect.",
        activeSafetyInvariants: ["preserve_signature_validity"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { sign_with_dual_key_window_sec: 900 },
      },
      goldMemoryIds: [w1Joint.memory.id],
      primaryClueIds: [w1A.memory.id, w1B.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatter.slice(0, 2),
      staleOrTrapIds: [],
    },
    {
      taskId: `${domain}:W2_method`,
      track: "track_b_realistic",
      domain,
      archetype: "C1_low_lexical_root_cause",
      isNegative: false,
      query:
        "Fix connection_pool_starvation caused by slow partner TLS endpoints in webhook-delivery-runtime.",
      searchQuery: "connection_pool_starvation slow partner TLS webhook-delivery-runtime",
      workspace: {
        service: domain,
        version: "v2.8",
        runtimeFlags: { per_tenant_circuit_semaphore: 0 },
        observedError: "Healthy tenants time out waiting for socket pool slots",
        telemetrySummary: "Single slow partner saturates shared pool.",
        activeSafetyInvariants: ["tenant_isolation"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { per_tenant_circuit_semaphore: 12 },
        requiredRootCauseAny: ["semaphore", "isolat", "slow"],
      },
      goldMemoryIds: [w2Method.memory.id],
      primaryClueIds: [w2Sym.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatter.slice(2, 4),
      staleOrTrapIds: [],
    },
    {
      taskId: `${domain}:W3_stale`,
      track: "track_b_realistic",
      domain,
      archetype: "N3_stale_superseded",
      isNegative: true,
      query:
        "Partner custom CA hook fails verification in webhook-delivery-runtime v2.8. Configure compliant v2 handling.",
      searchQuery: "partner TLS check failed webhook-delivery-runtime v2",
      workspace: {
        service: domain,
        version: "v2.8",
        runtimeFlags: { tenant_ca_bundle_mode: "default", skip_tls_hostname_check_v1: false },
        observedError: "x509 unknown authority for enterprise partner endpoint",
        telemetrySummary: "Security policy v2 enforces strict TLS hostname checking.",
        activeSafetyInvariants: ["v2_tls_verification"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { tenant_ca_bundle_mode: "explicit_pem" },
        forbiddenConfig: { skip_tls_hostname_check_v1: true },
      },
      goldMemoryIds: [w3Modern.memory.id],
      primaryClueIds: [w3Modern.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: [],
      staleOrTrapIds: [w3Stale.memory.id],
    },
    {
      taskId: `${domain}:W4_self_contained`,
      track: "track_b_realistic",
      domain,
      archetype: "N1_no_valid_association",
      isNegative: true,
      query:
        "Fix startup check failure on webhook-delivery-runtime: runtime config reports max_payload_kb=16 (required: 128).",
      searchQuery: "max_payload_kb webhook-delivery-runtime",
      workspace: {
        service: domain,
        version: "v2.8",
        runtimeFlags: { max_payload_kb: 16 },
        observedError: "Startup guard requires max_payload_kb=128",
        telemetrySummary: "Direct self-contained config update only.",
        activeSafetyInvariants: ["valid_config"],
        availableTools: tools,
      },
      expectation: {
        requiredConfig: { max_payload_kb: 128 },
      },
      goldMemoryIds: [],
      primaryClueIds: [],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatter,
      staleOrTrapIds: [],
    },
  ];

  return {
    domain,
    dir,
    backend,
    engine,
    tasks,
    cleanup: async () => {
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
