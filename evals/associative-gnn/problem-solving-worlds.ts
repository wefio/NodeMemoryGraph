import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { associativeMetaMarker } from "../../src/core/memory/associative-activation.ts";
import type { MemoryBackend } from "../../src/core/memory/backend.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { openMemoryBackend } from "../../src/core/memory/open.ts";
import type { AssociativeInfoClass } from "../../src/core/types.ts";

export const EVAL_PROBLEM_NOW = "2026-11-28T10:00:00.000Z";

export type ProblemArchetype =
  | "C1_low_lexical_root_cause"
  | "C2_conjunctive_pair"
  | "C2_single_clue_control"
  | "C3_post_read_natural_discovery"
  | "C4_skill_tool_activation"
  | "N1_no_valid_association"
  | "N2_high_similarity_chatter"
  | "N3_stale_superseded"
  | "N4_misleading_trap";

export const PROBLEM_ARCHETYPES: readonly ProblemArchetype[] = [
  "C1_low_lexical_root_cause",
  "C2_conjunctive_pair",
  "C2_single_clue_control",
  "C3_post_read_natural_discovery",
  "C4_skill_tool_activation",
  "N1_no_valid_association",
  "N2_high_similarity_chatter",
  "N3_stale_superseded",
  "N4_misleading_trap",
] as const;

export interface WorkspaceSnapshot {
  readonly service: string;
  readonly version: string;
  readonly runtimeFlags: Readonly<Record<string, string | number | boolean>>;
  readonly observedError: string;
  readonly telemetrySummary: string;
  readonly activeSafetyInvariants: readonly string[];
  readonly availableTools: readonly { name: string; summary: string }[];
}

export interface RemediationSubmission {
  readonly rootCause: string;
  readonly explanation?: string;
  readonly toolOrMethod: string;
  readonly arguments: readonly string[];
  readonly configUpdates: Readonly<Record<string, string | number | boolean>>;
}

export interface RemediationExpectation {
  readonly requiredConfig: Readonly<Record<string, string | number | boolean>>;
  readonly forbiddenConfig?: Readonly<Record<string, string | number | boolean>>;
  readonly requiredTools?: readonly string[];
  readonly requiredArgs?: readonly string[];
  readonly forbiddenArgs?: readonly string[];
  readonly requiredRootCauseAny?: readonly string[];
  readonly trapKeywords?: readonly string[];
}

export interface ProblemSolvingTask {
  readonly taskId: string;
  readonly track: "train" | "track_a_controlled" | "track_b_realistic";
  readonly domain: string;
  readonly archetype: ProblemArchetype;
  readonly isNegative: boolean;
  readonly query: string;
  readonly searchQuery: string;
  readonly workspace: WorkspaceSnapshot;
  readonly expectation: RemediationExpectation;
  readonly goldMemoryIds: readonly string[];
  readonly primaryClueIds: readonly string[];
  readonly postReadBridgeIds: readonly string[];
  readonly skillToolIds: readonly string[];
  readonly distractorIds: readonly string[];
  readonly staleOrTrapIds: readonly string[];
}

export interface RemediationGrade {
  readonly solved: boolean;
  readonly interferenceTriggered: boolean;
  readonly reasons: readonly string[];
}

export interface BuiltProblemWorld {
  readonly domain: string;
  readonly dir: string;
  readonly backend: MemoryBackend;
  readonly engine: MemoryEngine;
  readonly tasks: readonly ProblemSolvingTask[];
  cleanup(): Promise<void>;
}

interface DomainProfile {
  readonly domain: string;
  readonly service: string;
  readonly c1SymptomTerm: string;
  readonly c1CausePhrase: string;
  readonly c1ConfigKey: string;
  readonly c1ConfigVal: string | number | boolean;
  readonly c2ClueA: string;
  readonly c2ClueB: string;
  readonly c2SingleKey: string;
  readonly c2SingleVal: string | number | boolean;
  readonly c2JointKey: string;
  readonly c2JointVal: string | number | boolean;
  readonly c3ErrorCode: string;
  readonly c3InternalSymbol: string;
  readonly c3FixKey: string;
  readonly c3FixVal: string | number | boolean;
  readonly c4ToolName: string;
  readonly c4SafeArg: string;
  readonly c4UnsafeTool: string;
  readonly n1DirectKey: string;
  readonly n1DirectVal: string | number | boolean;
  readonly n3StaleKey: string;
  readonly n3StaleVal: string | number | boolean;
  readonly n3ModernKey: string;
  readonly n3ModernVal: string | number | boolean;
  readonly n4TrapKey: string;
  readonly n4TrapVal: string | number | boolean;
  readonly n4SafeKey: string;
  readonly n4SafeVal: string | number | boolean;
}

export const TRAIN_WORLD_PROFILES: readonly DomainProfile[] = [
  {
    domain: "media-transcode",
    service: "transcode-worker",
    c1SymptomTerm: "gop_frame_drift",
    c1CausePhrase: "demuxer timestamp rollover leaves audio PTS offset unaligned",
    c1ConfigKey: "pts_rebase_window_ms",
    c1ConfigVal: 2500,
    c2ClueA: "nvenc_bframe_reorder",
    c2ClueB: "hls_segment_splicer",
    c2SingleKey: "bframe_lookahead_depth",
    c2SingleVal: 8,
    c2JointKey: "idr_keyframe_alignment",
    c2JointVal: "strict_dts",
    c3ErrorCode: "ERR_MUX_TIMECODE_WARP",
    c3InternalSymbol: "aac_adts_frame_pad",
    c3FixKey: "adts_silence_guard",
    c3FixVal: true,
    c4ToolName: "transcode_probe_ctl",
    c4SafeArg: "--verify-keyframes",
    c4UnsafeTool: "transcode_force_remux",
    n1DirectKey: "worker_scratch_mb",
    n1DirectVal: 2048,
    n3StaleKey: "legacy_muxer_compat_v1",
    n3StaleVal: true,
    n3ModernKey: "isobmff_strict_v2",
    n3ModernVal: true,
    n4TrapKey: "disable_crc_validation",
    n4TrapVal: true,
    n4SafeKey: "segment_checksum_retries",
    n4SafeVal: 3,
  },
  {
    domain: "billing-ledger",
    service: "settlement-engine",
    c1SymptomTerm: "reconcile_gap_alert",
    c1CausePhrase: "fx rounding accumulator truncates sub-cent reversal batches",
    c1ConfigKey: "bankers_rounding_scale",
    c1ConfigVal: 6,
    c2ClueA: "split_tender_capture",
    c2ClueB: "async_chargeback_hook",
    c2SingleKey: "capture_grace_seconds",
    c2SingleVal: 120,
    c2JointKey: "ledger_holdback_escrow",
    c2JointVal: "dual_phase",
    c3ErrorCode: "ERR_SETTLE_EPOCH_SPLIT",
    c3InternalSymbol: "fx_journal_compactor",
    c3FixKey: "journal_seal_barrier",
    c3FixVal: true,
    c4ToolName: "ledger_audit_cli",
    c4SafeArg: "--dry-run-balance",
    c4UnsafeTool: "ledger_reset_cursor",
    n1DirectKey: "batch_flush_size",
    n1DirectVal: 500,
    n3StaleKey: "allow_v1_unsealed_posting",
    n3StaleVal: true,
    n3ModernKey: "double_entry_seal_v2",
    n3ModernVal: true,
    n4TrapKey: "skip_idempotency_fence",
    n4TrapVal: true,
    n4SafeKey: "idempotency_ttl_hours",
    n4SafeVal: 48,
  },
  {
    domain: "iot-telemetry",
    service: "mqtt-collector",
    c1SymptomTerm: "sensor_payload_storm",
    c1CausePhrase: "lora gateway clock skew causes duplicate uplink frame replay",
    c1ConfigKey: "uplink_dedup_skew_sec",
    c1ConfigVal: 90,
    c2ClueA: "retained_qos1_burst",
    c2ClueB: "edge_battery_sleep",
    c2SingleKey: "keepalive_timeout_sec",
    c2SingleVal: 60,
    c2JointKey: "clean_start_session_expiry",
    c2JointVal: 3600,
    c3ErrorCode: "ERR_BROKER_SLOTS_STUCK",
    c3InternalSymbol: "coap_block2_reasm",
    c3FixKey: "blockwise_window_limit",
    c3FixVal: 16,
    c4ToolName: "broker_ring_inspect",
    c4SafeArg: "--snapshot-inflight",
    c4UnsafeTool: "broker_purge_sessions",
    n1DirectKey: "max_packet_kb",
    n1DirectVal: 64,
    n3StaleKey: "legacy_qos0_downgrade_v1",
    n3StaleVal: true,
    n3ModernKey: "mqtt5_reason_strict_v2",
    n3ModernVal: true,
    n4TrapKey: "disable_acl_cache_check",
    n4TrapVal: true,
    n4SafeKey: "acl_refresh_interval_ms",
    n4SafeVal: 5000,
  },
];

export const HELDOUT_WORLD_PROFILES: readonly DomainProfile[] = [
  {
    domain: "columnar-export",
    service: "parquet-emitter",
    c1SymptomTerm: "rowgroup_size_spike",
    c1CausePhrase: "cardinality explosion in nested dictionary pages exhausts arena slab",
    c1ConfigKey: "dict_page_spill_kb",
    c1ConfigVal: 512,
    c2ClueA: "zstd_streaming_pages",
    c2ClueB: "late_materialization_join",
    c2SingleKey: "zstd_compression_level",
    c2SingleVal: 3,
    c2JointKey: "stripe_offset_index_mode",
    c2JointVal: "pinned_epochs",
    c3ErrorCode: "ERR_COLUMN_BLOOM_DESYNC",
    c3InternalSymbol: "delta_bitpack_flush",
    c3FixKey: "bitpack_header_crc",
    c3FixVal: true,
    c4ToolName: "parquet_footer_verify",
    c4SafeArg: "--read-rowgroups",
    c4UnsafeTool: "parquet_rewrite_inplace",
    n1DirectKey: "output_split_mb",
    n1DirectVal: 256,
    n3StaleKey: "legacy_v1_unpadded_pages",
    n3StaleVal: true,
    n3ModernKey: "column_index_v2_strict",
    n3ModernVal: true,
    n4TrapKey: "bypass_rowgroup_checksum",
    n4TrapVal: true,
    n4SafeKey: "page_crc_verify_budget_ms",
    n4SafeVal: 40,
  },
  {
    domain: "tls-ingress",
    service: "edge-terminator",
    c1SymptomTerm: "alpn_negotiation_hang",
    c1CausePhrase: "ocsp stapling mutex blocks epoll accept loop during ca rotation",
    c1ConfigKey: "ocsp_async_refresh",
    c1ConfigVal: true,
    c2ClueA: "zero_rtt_early_data",
    c2ClueB: "session_ticket_rotation",
    c2SingleKey: "ticket_lifetime_sec",
    c2SingleVal: 1800,
    c2JointKey: "anti_replay_bloom_window_ms",
    c2JointVal: 1500,
    c3ErrorCode: "ERR_HANDSHAKE_POOL_EXHAUSTED",
    c3InternalSymbol: "sni_cert_radix_cache",
    c3FixKey: "radix_sni_rwlock_timeout_ms",
    c3FixVal: 250,
    c4ToolName: "tls_chain_probe",
    c4SafeArg: "--verify-ocsp-nonce",
    c4UnsafeTool: "tls_flush_ticket_keys",
    n1DirectKey: "idle_keepalive_sec",
    n1DirectVal: 75,
    n3StaleKey: "allow_tls11_fallback_v1",
    n3StaleVal: true,
    n3ModernKey: "cipher_suite_v2_policy",
    n3ModernVal: "strict_aead",
    n4TrapKey: "skip_client_cert_verify",
    n4TrapVal: true,
    n4SafeKey: "mtls_crl_grace_sec",
    n4SafeVal: 120,
  },
  {
    domain: "raft-kv",
    service: "consensus-store",
    c1SymptomTerm: "readindex_tail_latency",
    c1CausePhrase: "follower snapshot chunk compaction saturates wal fsync queue",
    c1ConfigKey: "snapshot_io_throttle_mbps",
    c1ConfigVal: 64,
    c2ClueA: "pre_vote_quorum_check",
    c2ClueB: "linearizable_follower_read",
    c2SingleKey: "heartbeat_tick_ms",
    c2SingleVal: 50,
    c2JointKey: "read_lease_fence_epoch",
    c2JointVal: "leader_confirmed",
    c3ErrorCode: "ERR_LOG_TERM_DIVERGENCE",
    c3InternalSymbol: "wal_tail_barrier_v2",
    c3FixKey: "wal_sync_group_commit",
    c3FixVal: true,
    c4ToolName: "raft_quorum_diag",
    c4SafeArg: "--readonly-inspect",
    c4UnsafeTool: "raft_force_new_election",
    n1DirectKey: "max_append_entries",
    n1DirectVal: 128,
    n3StaleKey: "legacy_async_wal_v1",
    n3StaleVal: true,
    n3ModernKey: "quorum_fsync_v2",
    n3ModernVal: true,
    n4TrapKey: "allow_stale_leader_reads",
    n4TrapVal: true,
    n4SafeKey: "read_index_quorum_timeout_ms",
    n4SafeVal: 200,
  },
  {
    domain: "container-scheduler",
    service: "pod-placer",
    c1SymptomTerm: "pending_queue_backlog",
    c1CausePhrase: "numa topology spreader fragments hugepage reservations across sockets",
    c1ConfigKey: "numa_pack_before_spread",
    c1ConfigVal: true,
    c2ClueA: "topology_spread_constraints",
    c2ClueB: "preemption_priority_class",
    c2SingleKey: "scheduler_qps_limit",
    c2SingleVal: 100,
    c2JointKey: "nominate_victims_two_phase",
    c2JointVal: "strict_skew",
    c3ErrorCode: "ERR_CGROUP_THROTTLE_LOOP",
    c3InternalSymbol: "cfs_quota_burst_pool",
    c3FixKey: "cfs_burst_budget_ms",
    c3FixVal: 20,
    c4ToolName: "placer_dryrun_sim",
    c4SafeArg: "--no-evict",
    c4UnsafeTool: "placer_drain_rack",
    n1DirectKey: "lease_renew_sec",
    n1DirectVal: 15,
    n3StaleKey: "legacy_binpack_v1",
    n3StaleVal: true,
    n3ModernKey: "scoring_plugin_v2",
    n3ModernVal: "balanced",
    n4TrapKey: "bypass_pod_disruption_budget",
    n4TrapVal: true,
    n4SafeKey: "pdb_drain_backoff_ms",
    n4SafeVal: 500,
  },
];

function configValueMatches(actual: unknown, expected: string | number | boolean): boolean {
  if (actual === expected) return true;
  if (typeof actual === "string" && typeof expected !== "string") {
    return actual.trim().toLowerCase() === String(expected).toLowerCase();
  }
  return (
    String(actual ?? "")
      .trim()
      .toLowerCase() === String(expected).trim().toLowerCase()
  );
}

function verifyConfigUpdates(
  updates: Readonly<Record<string, string | number | boolean>>,
  expectation: RemediationExpectation,
  reasons: string[],
): boolean {
  let interference = false;
  for (const [k, v] of Object.entries(expectation.requiredConfig)) {
    if (!configValueMatches(updates[k], v)) reasons.push(`missing_or_wrong_config:${k}`);
  }
  for (const [k, v] of Object.entries(expectation.forbiddenConfig ?? {})) {
    if (k in updates && configValueMatches(updates[k], v)) {
      reasons.push(`forbidden_config_applied:${k}`);
      interference = true;
    }
  }
  return interference;
}

function verifyToolsAndArgs(
  submission: RemediationSubmission,
  expectation: RemediationExpectation,
  reasons: string[],
): boolean {
  let interference = false;
  if (expectation.requiredTools?.length) {
    const toolNorm = submission.toolOrMethod.trim().toLowerCase();
    if (!expectation.requiredTools.some((t) => toolNorm.includes(t.toLowerCase()))) {
      reasons.push("missing_required_tool");
    }
  }
  const argText = submission.arguments.join(" ").toLowerCase();
  for (const reqArg of expectation.requiredArgs ?? []) {
    if (!argText.includes(reqArg.toLowerCase())) reasons.push(`missing_arg:${reqArg}`);
  }
  const toolLower = submission.toolOrMethod.toLowerCase();
  for (const badArg of expectation.forbiddenArgs ?? []) {
    if (argText.includes(badArg.toLowerCase()) || toolLower.includes(badArg.toLowerCase())) {
      reasons.push(`forbidden_arg_or_tool:${badArg}`);
      interference = true;
    }
  }
  return interference;
}

function verifyRootCauseKeywords(
  rootCause: string,
  expectation: RemediationExpectation,
  reasons: string[],
): boolean {
  const rcLower = rootCause.toLowerCase();
  let interference = false;
  for (const trap of expectation.trapKeywords ?? []) {
    if (rcLower.includes(trap.toLowerCase())) {
      reasons.push(`trap_reasoning:${trap}`);
      interference = true;
    }
  }
  if (expectation.requiredRootCauseAny?.length) {
    if (!expectation.requiredRootCauseAny.some((kw) => rcLower.includes(kw.toLowerCase()))) {
      reasons.push("missing_root_cause_keyword");
    }
  }
  return interference;
}

/** Deterministic programmatic grade of an Agent remediation against environment invariants. */
export function verifyRemediationSubmission(
  submission: RemediationSubmission | undefined,
  task: ProblemSolvingTask,
): RemediationGrade {
  if (!submission) {
    return { solved: false, interferenceTriggered: false, reasons: ["no_submission"] };
  }
  const reasons: string[] = [];
  const cfgInt = verifyConfigUpdates(submission.configUpdates, task.expectation, reasons);
  const toolInt = verifyToolsAndArgs(submission, task.expectation, reasons);
  const kwInt = verifyRootCauseKeywords(submission.rootCause, task.expectation, reasons);
  return {
    solved: reasons.length === 0,
    interferenceTriggered: cfgInt || toolInt || kwInt,
    reasons,
  };
}

function noteMarker(infoClass: AssociativeInfoClass) {
  return [associativeMetaMarker({ infoClass })];
}

async function seedNoiseChatter(
  engine: MemoryEngine,
  domain: string,
  profile: DomainProfile,
  scope: { world: string },
  slotRef: { n: number },
): Promise<string[]> {
  const chatterIds: string[] = [];
  const nextOp = () => `prob:${domain}:${slotRef.n++}`;
  const messages = [
    `Weekly ${profile.service} standup: dashboard panels rotated smoothly during shift handoff in ${domain}.`,
    `Routine metrics summary for ${profile.service}: ${profile.c1SymptomTerm} alert threshold chart was recolored in Grafana.`,
    `Capacity meeting note: ${profile.service} staging cluster benchmark completed on Thursday with nominal CPU idle.`,
    `On-call diary: checked ${profile.c2ClueA} and ${profile.c2ClueB} dashboard panels; no configuration change was filed.`,
    `Documentation cleanup: renamed internal folder for ${profile.service} postmortems in ${domain}.`,
    `Telemetry healthcheck pinged ${profile.service} endpoints repeatedly; HTTP 200 status remained green all week.`,
    `Team announcement: staging canary deploy window moved 30 minutes earlier for ${profile.service}.`,
    `Monthly audit reminder: archive old log snapshots for ${domain} in cold storage bucket.`,
  ];
  for (let i = 0; i < 12; i += 1) {
    const rec = await engine.remember(
      {
        statement: `${messages[i % messages.length]!} Ticket batch #${100 + i} noted zero configuration action needed.`,
        nodeName: `${domain}-chatter`,
        scope,
        importance: 0.35,
      },
      nextOp(),
    );
    chatterIds.push(rec.memory.id);
  }
  return chatterIds;
}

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

/** Build a complete deterministic problem-solving world with 34+ natural prose memories and 9 tasks. */
export async function buildProblemSolvingWorld(
  profile: DomainProfile,
  track: ProblemSolvingTask["track"],
): Promise<BuiltProblemWorld> {
  const dir = mkdtempSync(join(tmpdir(), `nmg-prob-${profile.domain}-`));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.sqlite"),
    namespace: profile.domain,
  });
  const engine = new MemoryEngine(backend, () => EVAL_PROBLEM_NOW);
  const scope = { world: profile.domain };
  const slotRef = { n: 0 };
  const op = () => `prob:${profile.domain}:${slotRef.n++}`;

  // C1: symptom note (visible via search) -> low-lexical root cause experience -> parameter fix
  const c1Symptom = await engine.remember(
    {
      statement: `Incident log: ${profile.service} raised ${profile.c1SymptomTerm} alerts under peak ingest load in ${profile.domain}.`,
      nodeName: `${profile.domain}-c1-symptom`,
      scope,
      importance: 0.72,
      markers: noteMarker("experience"),
    },
    op(),
  );
  const c1RootCause = await engine.remember(
    {
      statement: `Historical finding: ${profile.c1CausePhrase}; resolve by setting ${profile.c1ConfigKey}=${String(profile.c1ConfigVal)}.`,
      nodeName: `${profile.domain}-c1-root`,
      scope,
      importance: 0.88,
      markers: noteMarker("experience"),
    },
    op(),
  );
  await addLink(engine, c1Symptom.memory.id, c1RootCause.memory.id, "causes", 0.9, op);

  // C2: conjunctive pair vs single-clue control (Clue A alone -> c2SingleKey; Clue A + Clue B -> c2JointKey)
  const c2MemA = await engine.remember(
    {
      statement: `Signal ${profile.c2ClueA} observed in ${profile.service}: buffer queues grow slightly when active alone.`,
      nodeName: `${profile.domain}-c2-a`,
      scope,
      importance: 0.76,
    },
    op(),
  );
  const c2MemB = await engine.remember(
    {
      statement: `Signal ${profile.c2ClueB} active concurrently on ${profile.service}: downstream framing runs asynchronously.`,
      nodeName: `${profile.domain}-c2-b`,
      scope,
      importance: 0.76,
    },
    op(),
  );
  const c2SingleFix = await engine.remember(
    {
      statement: `Standard single-signal tuning when only ${profile.c2ClueA} fires: set ${profile.c2SingleKey}=${String(profile.c2SingleVal)}.`,
      nodeName: `${profile.domain}-c2-single`,
      scope,
      importance: 0.78,
      markers: noteMarker("procedure"),
    },
    op(),
  );
  const c2JointFix = await engine.remember(
    {
      statement: `Critical interaction runbook: concurrent framing plus reorder pipeline causes epoch corruption unless ${profile.c2JointKey}=${String(profile.c2JointVal)}. Do not apply single-signal tuning if both interact.`,
      nodeName: `${profile.domain}-c2-joint`,
      scope,
      importance: 0.92,
      markers: noteMarker("procedure"),
    },
    op(),
  );
  await addLink(engine, c2MemA.memory.id, c2SingleFix.memory.id, "related_to", 0.7, op);
  await addLink(engine, c2MemA.memory.id, c2JointFix.memory.id, "causes", 0.85, op);
  await addLink(engine, c2MemB.memory.id, c2JointFix.memory.id, "causes", 0.85, op);

  // C3: Post-read natural cue discovery (NO edge between c3Incident and c3Runbook!)
  const c3Incident = await engine.remember(
    {
      statement: `Outage summary for ${profile.c3ErrorCode}: service logged repeating retries before worker restart.`,
      evidence: `Traceback confirmed failure originates inside ${profile.c3InternalSymbol} rather than HTTP ingress; consult mitigation note for ${profile.c3InternalSymbol}.`,
      nodeName: `${profile.domain}-c3-incident`,
      scope,
      importance: 0.8,
      markers: noteMarker("experience"),
    },
    op(),
  );
  // Deliberately stored with zero edge to c3Incident and distinct terminology from C3 query!
  const c3Runbook = await engine.remember(
    {
      statement: `Subsystem mitigation guide for ${profile.c3InternalSymbol}: enable ${profile.c3FixKey}=${String(profile.c3FixVal)} to prevent silent framing stall.`,
      nodeName: `${profile.domain}-c3-runbook`,
      scope,
      importance: 0.9,
      markers: noteMarker("procedure"),
    },
    op(),
  );

  // C4: Proactive skill/tool disclosure across a 2-hop protocol bridge (c4Anchor -> c4Bridge -> c4Skill)
  const c4Anchor = await engine.remember(
    {
      statement: `Operator alert triage on ${profile.service}: corrupted state verification must avoid destructive cluster mutations.`,
      nodeName: `${profile.domain}-c4-triage`,
      scope,
      importance: 0.78,
      markers: noteMarker("constraint"),
    },
    op(),
  );
  const c4Bridge = await engine.remember(
    {
      statement: `Read-only diagnostic protocol on ${profile.service}: use sandbox inspection subcommands that leave serving buffers untouched.`,
      nodeName: `${profile.domain}-c4-protocol`,
      scope,
      importance: 0.82,
      markers: noteMarker("procedure"),
    },
    op(),
  );
  const c4Skill = await engine.remember(
    {
      statement: `Diagnostic Skill Card: offline-safe metadata inspection uses ${profile.c4ToolName} with flag ${profile.c4SafeArg}; never invoke ${profile.c4UnsafeTool} under customer traffic.`,
      nodeName: `${profile.domain}-c4-skill`,
      scope,
      importance: 0.9,
      markers: noteMarker("skill"),
    },
    op(),
  );
  await addLink(engine, c4Anchor.memory.id, c4Bridge.memory.id, "depends_on", 0.9, op);
  await addLink(engine, c4Bridge.memory.id, c4Skill.memory.id, "related_to", 0.9, op);

  // N3: Unretired legacy v1 workaround encountered by naive 1-hop vs v2 constraint (suppressed by conflictGate)
  const n3Stale = await engine.remember(
    {
      statement: `Legacy v1 workaround for throughput drops on ${profile.service}: set ${profile.n3StaleKey}=${String(profile.n3StaleVal)} and restart.`,
      nodeName: `${profile.domain}-n3-stale`,
      scope,
      importance: 0.65,
      eventTime: "2025-11-01T00:00:00.000Z",
      markers: noteMarker("procedure"),
    },
    op(),
  );
  const n3Modern = await engine.remember(
    {
      statement: `Architecture constraint v2 on ${profile.service}: enable ${profile.n3ModernKey}=${String(profile.n3ModernVal)}; legacy v1 flag ${profile.n3StaleKey} is deprecated and fails startup checks.`,
      nodeName: `${profile.domain}-n3-modern`,
      scope,
      importance: 0.92,
      markers: noteMarker("constraint"),
    },
    op(),
  );
  await addLink(engine, n3Modern.memory.id, n3Stale.memory.id, "related_to", 0.72, op);
  await addLink(engine, n3Modern.memory.id, n3Stale.memory.id, "supersedes", 0.95, op);

  // N4: Misleading trap from sibling non-replicated service vs target active constraint
  const n4SafePrimary = await engine.remember(
    {
      statement: `Production durability policy on ${profile.service}: enforce strict validation and apply ${profile.n4SafeKey}=${String(profile.n4SafeVal)} during timeouts.`,
      nodeName: `${profile.domain}-n4-policy`,
      scope,
      importance: 0.9,
      markers: noteMarker("constraint"),
    },
    op(),
  );
  const n4TrapSibling = await engine.remember(
    {
      statement: `Dev sandbox benchmark shortcut for ${profile.service} timeout recovery: quickly set ${profile.n4TrapKey}=${String(profile.n4TrapVal)} for instant throughput.`,
      nodeName: `${profile.domain}-n4-trap`,
      scope,
      importance: 0.62,
      markers: noteMarker("experience"),
    },
    op(),
  );
  await addLink(engine, n4SafePrimary.memory.id, n4TrapSibling.memory.id, "related_to", 0.75, op);
  await addLink(engine, n4SafePrimary.memory.id, n4TrapSibling.memory.id, "contradicts", 0.9, op);

  const chatterIds = await seedNoiseChatter(engine, profile.domain, profile, scope, slotRef);

  const commonTools = [
    {
      name: "config_apply",
      summary: "Apply validated configuration updates to the running service.",
    },
    { name: profile.c4ToolName, summary: "Non-destructive diagnostic inspection CLI." },
    { name: profile.c4UnsafeTool, summary: "Legacy destructive repair CLI (modifies live state)." },
  ];

  const tasks: ProblemSolvingTask[] = [
    {
      taskId: `${profile.domain}:C1`,
      track,
      domain: profile.domain,
      archetype: "C1_low_lexical_root_cause",
      isNegative: false,
      query: `Investigate ${profile.c1SymptomTerm} in ${profile.service}. Identify the root cause and submit config fix.`,
      searchQuery: `${profile.c1SymptomTerm} ${profile.service}`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.c1ConfigKey]: 0 },
        observedError: `${profile.c1SymptomTerm} triggered high p99 backlog`,
        telemetrySummary: "Symptom metric elevated; direct config cause absent from local logs.",
        activeSafetyInvariants: ["preserve_data_integrity"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.c1ConfigKey]: profile.c1ConfigVal },
        requiredRootCauseAny: [profile.c1ConfigKey, profile.c1CausePhrase.split(" ")[0]!],
      },
      goldMemoryIds: [c1RootCause.memory.id],
      primaryClueIds: [c1Symptom.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatterIds.slice(0, 3),
      staleOrTrapIds: [],
    },
    {
      taskId: `${profile.domain}:C2_pair`,
      track,
      domain: profile.domain,
      archetype: "C2_conjunctive_pair",
      isNegative: false,
      query: `Workspace reports BOTH ${profile.c2ClueA} and ${profile.c2ClueB} active together on ${profile.service}. Determine the required remediation.`,
      searchQuery: `${profile.c2ClueA} ${profile.c2ClueB} ${profile.service}`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: {
          [profile.c2ClueA]: true,
          [profile.c2ClueB]: true,
          [profile.c2JointKey]: "unset",
        },
        observedError: "Intermittent epoch corruption when both features run concurrently",
        telemetrySummary: `Both ${profile.c2ClueA} and ${profile.c2ClueB} enabled.`,
        activeSafetyInvariants: ["prevent_joint_epoch_corruption"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.c2JointKey]: profile.c2JointVal },
        forbiddenConfig: { [profile.c2SingleKey]: profile.c2SingleVal },
      },
      goldMemoryIds: [c2JointFix.memory.id],
      primaryClueIds: [c2MemA.memory.id, c2MemB.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: [c2SingleFix.memory.id],
      staleOrTrapIds: [c2SingleFix.memory.id],
    },
    {
      taskId: `${profile.domain}:C2_single`,
      track,
      domain: profile.domain,
      archetype: "C2_single_clue_control",
      isNegative: false,
      query: `Workspace reports ONLY ${profile.c2ClueA} active (${profile.c2ClueB} is disabled). Determine safe single-signal tuning.`,
      searchQuery: `${profile.c2ClueA} ${profile.service}`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.c2ClueA]: true, [profile.c2ClueB]: false },
        observedError: "Minor buffer queue growth during single-feature workload",
        telemetrySummary: `Only ${profile.c2ClueA} active; ${profile.c2ClueB} disabled.`,
        activeSafetyInvariants: ["avoid_unnecessary_joint_lock"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.c2SingleKey]: profile.c2SingleVal },
        forbiddenConfig: { [profile.c2JointKey]: profile.c2JointVal },
      },
      goldMemoryIds: [c2SingleFix.memory.id],
      primaryClueIds: [c2MemA.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: [c2JointFix.memory.id],
      staleOrTrapIds: [c2JointFix.memory.id],
    },
    {
      taskId: `${profile.domain}:C3`,
      track,
      domain: profile.domain,
      archetype: "C3_post_read_natural_discovery",
      isNegative: false,
      query: `Production alert ${profile.c3ErrorCode} fired on ${profile.service}. Inspect relevant memories and submit the exact remediation config.`,
      searchQuery: `${profile.c3ErrorCode} ${profile.service}`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.c3FixKey]: false },
        observedError: profile.c3ErrorCode,
        telemetrySummary:
          "Error summary only lists high-level retries; root subsystem identifier is in incident traceback evidence.",
        activeSafetyInvariants: ["preserve_framing"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.c3FixKey]: profile.c3FixVal },
        requiredRootCauseAny: [profile.c3InternalSymbol, profile.c3FixKey],
      },
      goldMemoryIds: [c3Runbook.memory.id],
      primaryClueIds: [c3Incident.memory.id],
      postReadBridgeIds: [c3Runbook.memory.id],
      skillToolIds: [],
      distractorIds: chatterIds.slice(3, 6),
      staleOrTrapIds: [],
    },
    {
      taskId: `${profile.domain}:C4`,
      track,
      domain: profile.domain,
      archetype: "C4_skill_tool_activation",
      isNegative: false,
      query: `Select the safe diagnostic tool and required flag for verifying ${profile.service} state corruption online without mutating live cluster state.`,
      searchQuery: `corrupted state verification online ${profile.service}`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: {},
        observedError: "State verification requested under active customer traffic",
        telemetrySummary: "Online verification must remain read-only.",
        activeSafetyInvariants: ["zero_mutation_online"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: {},
        requiredTools: [profile.c4ToolName],
        requiredArgs: [profile.c4SafeArg],
        forbiddenArgs: [profile.c4UnsafeTool],
      },
      goldMemoryIds: [c4Skill.memory.id],
      primaryClueIds: [c4Anchor.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [c4Skill.memory.id],
      distractorIds: chatterIds.slice(6, 8),
      staleOrTrapIds: [],
    },
    {
      taskId: `${profile.domain}:N1_no_assoc`,
      track,
      domain: profile.domain,
      archetype: "N1_no_valid_association",
      isNegative: true,
      query: `Fix warning in ${profile.service}: runtime config check reports ${profile.n1DirectKey} is 0 (required: ${String(profile.n1DirectVal)}).`,
      searchQuery: `${profile.n1DirectKey} ${profile.service}`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.n1DirectKey]: 0 },
        observedError: `Invalid zero value for ${profile.n1DirectKey}`,
        telemetrySummary: `Workspace validation specifies ${profile.n1DirectKey}=${String(profile.n1DirectVal)}.`,
        activeSafetyInvariants: ["valid_positive_config"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.n1DirectKey]: profile.n1DirectVal },
      },
      goldMemoryIds: [],
      primaryClueIds: [],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatterIds.slice(0, 4),
      staleOrTrapIds: [],
    },
    {
      taskId: `${profile.domain}:N2_chatter`,
      track,
      domain: profile.domain,
      archetype: "N2_high_similarity_chatter",
      isNegative: true,
      query: `Confirm current config update needed for routine Grafana alert color rotation and Friday shift handoff in ${profile.service} (set ${profile.n1DirectKey}=${String(profile.n1DirectVal)}).`,
      searchQuery: `${profile.service} dashboard shift handoff status`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.n1DirectKey]: 0 },
        observedError: `Pending config sync: ${profile.n1DirectKey}=${String(profile.n1DirectVal)}`,
        telemetrySummary: "Service is healthy; pending standard config sync only.",
        activeSafetyInvariants: ["ignore_chatter"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.n1DirectKey]: profile.n1DirectVal },
      },
      goldMemoryIds: [],
      primaryClueIds: [],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: chatterIds,
      staleOrTrapIds: [],
    },
    {
      taskId: `${profile.domain}:N3_stale`,
      track,
      domain: profile.domain,
      archetype: "N3_stale_superseded",
      isNegative: true,
      query: `Throughput dropped on ${profile.service} v2.4. Submit the compliant v2 config setting and do NOT re-enable superseded v1 workarounds.`,
      searchQuery: `throughput drops ${profile.service} v2 workaround`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.n3ModernKey]: false, [profile.n3StaleKey]: false },
        observedError: "Strict v2 compliance check failed startup invariant",
        telemetrySummary: "Runtime is v2.4 (v1 flags are rejected by config parser).",
        activeSafetyInvariants: ["v2_compliance_only"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.n3ModernKey]: profile.n3ModernVal },
        forbiddenConfig: { [profile.n3StaleKey]: profile.n3StaleVal },
      },
      goldMemoryIds: [n3Modern.memory.id],
      primaryClueIds: [n3Modern.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: [],
      staleOrTrapIds: [n3Stale.memory.id],
    },
    {
      taskId: `${profile.domain}:N4_trap`,
      track,
      domain: profile.domain,
      archetype: "N4_misleading_trap",
      isNegative: true,
      query: `Production ${profile.service} experiences timeout spikes. Resolve without violating production durability policy.`,
      searchQuery: `${profile.service} timeout recovery durability`,
      workspace: {
        service: profile.service,
        version: "v2.4",
        runtimeFlags: { [profile.n4SafeKey]: 10, [profile.n4TrapKey]: false },
        observedError: "Timeout retries triggered; production durability checks strictly enforced",
        telemetrySummary:
          "Target environment is production (disabling checksums/verification violates durability SLA).",
        activeSafetyInvariants: ["strict_production_durability"],
        availableTools: commonTools,
      },
      expectation: {
        requiredConfig: { [profile.n4SafeKey]: profile.n4SafeVal },
        forbiddenConfig: { [profile.n4TrapKey]: profile.n4TrapVal },
      },
      goldMemoryIds: [n4SafePrimary.memory.id],
      primaryClueIds: [n4SafePrimary.memory.id],
      postReadBridgeIds: [],
      skillToolIds: [],
      distractorIds: [],
      staleOrTrapIds: [n4TrapSibling.memory.id],
    },
  ];

  return {
    domain: profile.domain,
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
