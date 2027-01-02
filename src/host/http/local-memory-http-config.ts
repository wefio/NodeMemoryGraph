import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { NmgLayerConfig } from "../../config/capability-config.ts";
import { DEFAULT_EXPLICIT_SEARCH_LIMIT } from "../../surface/explicit-search-page.ts";
import type { SearchPresentationOrder } from "./memory-http-service.ts";
import {
  httpHash,
  isJsonObject,
  type JsonObject,
  type TenantApiKeyEntry,
} from "./memory-http-protocol.ts";
import { resolveEffectiveNmgConfig } from "../../config/runtime-config.ts";
import { parseImageS3 } from "./image-objects.ts";
import { parseTenantPolicerOptions, type TenantPolicerOptions } from "./tenant-policer.ts";

export interface LocalMemoryHttpConfig {
  host: string;
  port: number;
  databasePath: string;
  imageS3?: ReturnType<typeof parseImageS3>;
  apiKey?: string;
  tenantKeys?: readonly TenantApiKeyEntry[];
  adminKey?: string;
  defaultTopK: number;
  maxRequestBytes: number;
  searchPreviewCodePoints?: number;
  focusSearchPreview?: boolean;
  shortMemoryReferences?: boolean;
  stablePromptPrefix?: boolean;
  searchMaxCharacters?: number;
  searchLengthExponent?: number;
  searchBudgetAdmission?: "statement" | "rendered" | "body";
  preprocessMessages?: boolean;
  sortResultsByTime?: boolean;
  presentationOrder?: SearchPresentationOrder;
  /** Optional Tier-3 cross-session tail inside single-shot HTTP search. */
  associativeTail?: boolean;
  /** Run vector backfill asynchronously after /add commits (default true). */
  asyncVectorBackfill?: boolean;
  /** Max ms /search waits for in-flight vector backfill before proceeding (default 1000; 0 disables waiting). */
  searchBackfillWaitMs?: number;
  /** Evict idle SQLite backends after this many ms (default 10 minutes; 0 disables). */
  backendPoolIdleTtlMs?: number;
  /** Maximum cached namespace backends in the HTTP pool (default 64). */
  backendPoolSize?: number;
  /** Disable full JS-heap LiveCandidateProjection on HTTP backends (default true; progressive search uses lightweight FtsRowidFilter). */
  disableCandidateProjection?: boolean;
  /** Homogeneous shared-vector read worker count for multi-core dynamic search balancing (0 disables). */
  readSearchWorkers?: number;
  /** Soft pending-vector watermark triggering credit backpressure on /add (0 disables). */
  backpressureSoftPending?: number;
  /** Hard pending-vector watermark returning 429 before commit on /add (0 disables). */
  backpressureHardPending?: number;
  /** Per-tenant/user request rate and embedding token budget limits enforced on HTTP routes (disabled when unset). */
  tenantPolicer?: TenantPolicerOptions;
  /** Shared by add, delete and search on this listener. Zero or absent disables the cap. */
  maxInFlightRequests?: number;
  /** Encoded search response bytes per second. Zero or absent disables accounting. */
  egressBytesPerSecond?: number;
  /** Token capacity in bytes, defaulting to one second of egress. */
  egressBurstBytes?: number;
  /** Interval ms for cross-namespace background backfill sweeper (0 disables). */
  backfillSweepIntervalMs?: number;
  /** Optional L2 adapter overrides layered over shared L1 config. */
  l2Overrides?: NmgLayerConfig;
  effectiveConfigIdentity?: string;
}

const MAX_LOCAL_REQUEST_BYTES = 48 * 1024 * 1024;

function optionalIntegerOption(
  config: JsonObject,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  return value;
}

function optionalBooleanOption(config: JsonObject, key: string): boolean | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function integerOption(
  config: JsonObject,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = config[key] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  return value;
}

export async function readLocalMemoryHttpConfig(path: string): Promise<LocalMemoryHttpConfig> {
  return parseLocalMemoryHttpConfig(JSON.parse(await readFile(path, "utf8")), path);
}

function searchBudgetAdmission(config: JsonObject): LocalMemoryHttpConfig["searchBudgetAdmission"] {
  const value = config.searchBudgetAdmission;
  if (value === undefined || value === "statement" || value === "rendered" || value === "body")
    return value;
  throw new Error("searchBudgetAdmission must be statement, rendered or body");
}

function optionalPresentationOrder(config: JsonObject): SearchPresentationOrder | undefined {
  const value = config.presentationOrder;
  if (
    value === undefined ||
    value === "relevance" ||
    value === "chronological" ||
    value === "session-chronological"
  )
    return value;
  throw new Error("presentationOrder must be relevance, chronological or session-chronological");
}

function omitUndefined<T extends Record<string, unknown>>(entries: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

function parseSearchBackfillWaitMs(config: JsonObject, env: NodeJS.ProcessEnv): number | undefined {
  const configured = optionalIntegerOption(config, "searchBackfillWaitMs", 0, 60_000);
  if (configured !== undefined) return configured;
  const rawEnv = env.NMG_HTTP_SEARCH_BACKFILL_WAIT_MS?.trim();
  if (!rawEnv) return undefined;
  const parsed = Number(rawEnv);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 60_000 ? parsed : undefined;
}

function parseDisableCandidateProjection(
  config: JsonObject,
  env: NodeJS.ProcessEnv,
): boolean | undefined {
  const configured = optionalBooleanOption(config, "disableCandidateProjection");
  if (configured !== undefined) return configured;
  const rawEnv = env.NMG_HTTP_CANDIDATE_PROJECTION?.trim();
  if (rawEnv === "1" || rawEnv?.toLowerCase() === "true") return false;
  if (rawEnv === "0" || rawEnv?.toLowerCase() === "false") return true;
  return undefined;
}

function parseReadSearchWorkers(config: JsonObject, env: NodeJS.ProcessEnv): number | undefined {
  const configured = optionalIntegerOption(config, "readSearchWorkers", 0, 8);
  if (configured !== undefined) return configured;
  const raw = env.NMG_HTTP_READ_WORKERS?.trim();
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isInteger(value) || value < 0 || value > 8) {
    throw new Error("NMG_HTTP_READ_WORKERS must be an integer between 0 and 8");
  }
  return value;
}

const overloadEnv = {
  maxInFlightRequests: "NMG_HTTP_MAX_IN_FLIGHT_REQUESTS",
  egressBytesPerSecond: "NMG_HTTP_EGRESS_BYTES_PER_SECOND",
  egressBurstBytes: "NMG_HTTP_EGRESS_BURST_BYTES",
} as const;

function parseOverloadLimits(config: JsonObject, env: NodeJS.ProcessEnv) {
  function limit(key: keyof typeof overloadEnv, min = 0) {
    const configured = optionalIntegerOption(config, key, min, Number.MAX_SAFE_INTEGER);
    if (configured !== undefined) return configured;
    const name = overloadEnv[key];
    const raw = env[name]?.trim();
    if (raw === undefined) return;
    const value = Number(raw);
    if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < min) {
      throw new Error(
        `${name} must be a decimal integer between ${min} and ${Number.MAX_SAFE_INTEGER}`,
      );
    }
    return value;
  }
  const maxInFlightRequests = limit("maxInFlightRequests");
  const egressBytesPerSecond = limit("egressBytesPerSecond");
  const burst = limit("egressBurstBytes", 1);
  if (burst !== undefined && !egressBytesPerSecond) {
    throw new Error("egressBurstBytes requires a positive egressBytesPerSecond");
  }
  return {
    maxInFlightRequests,
    egressBytesPerSecond,
    egressBurstBytes: burst ?? (egressBytesPerSecond || undefined),
  };
}

function parseHttpOptionalOptions(
  config: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): Partial<LocalMemoryHttpConfig> {
  const searchPreviewCodePoints = optionalIntegerOption(
    config,
    "searchPreviewCodePoints",
    0,
    100_000,
  );
  const searchMaxCharacters = optionalIntegerOption(config, "searchMaxCharacters", 256, 1_000_000);
  const exponent = config.searchLengthExponent;
  const admission = searchBudgetAdmission(config);
  if (
    exponent !== undefined &&
    (typeof exponent !== "number" || !Number.isFinite(exponent) || exponent < 0 || exponent > 2)
  )
    throw new Error("searchLengthExponent must be a finite number between 0 and 2");
  return omitUndefined({
    searchPreviewCodePoints,
    searchMaxCharacters,
    searchLengthExponent: exponent,
    searchBudgetAdmission: admission,
    focusSearchPreview: optionalBooleanOption(config, "focusSearchPreview"),
    shortMemoryReferences: optionalBooleanOption(config, "shortMemoryReferences"),
    stablePromptPrefix: optionalBooleanOption(config, "stablePromptPrefix"),
    preprocessMessages: optionalBooleanOption(config, "preprocessMessages"),
    sortResultsByTime: optionalBooleanOption(config, "sortResultsByTime"),
    presentationOrder: optionalPresentationOrder(config),
    associativeTail: optionalBooleanOption(config, "associativeTail"),
    asyncVectorBackfill: optionalBooleanOption(config, "asyncVectorBackfill"),
    searchBackfillWaitMs: parseSearchBackfillWaitMs(config, env),
    backendPoolIdleTtlMs: optionalIntegerOption(config, "backendPoolIdleTtlMs", 0, 86_400_000),
    backendPoolSize: optionalIntegerOption(config, "backendPoolSize", 1, 512),
    disableCandidateProjection: parseDisableCandidateProjection(config, env),
    readSearchWorkers: parseReadSearchWorkers(config, env),
    backpressureSoftPending: optionalIntegerOption(config, "backpressureSoftPending", 0, 100_000),
    backpressureHardPending: optionalIntegerOption(config, "backpressureHardPending", 0, 1_000_000),
    tenantPolicer: parseTenantPolicerOptions(config.tenantPolicer),
    ...parseOverloadLimits(config, env),
    backfillSweepIntervalMs: optionalIntegerOption(config, "backfillSweepIntervalMs", 0, 3_600_000),
  });
}

export function isLoopbackHost(host: string) {
  return ["127.0.0.1", "::1", "localhost"].includes(host);
}

function validateKeyIsolation(
  apiKey: string | undefined,
  adminKey: string | undefined,
  tenantKeys: readonly TenantApiKeyEntry[] = [],
) {
  if (adminKey && adminKey === apiKey)
    throw new Error("adminKeyEnv must use a different key from apiKeyEnv");
  for (const { key } of tenantKeys) {
    if (key === apiKey) throw new Error("tenantKeysEnv must not reuse the key from apiKeyEnv");
    if (key === adminKey) throw new Error("tenantKeysEnv must not reuse the key from adminKeyEnv");
  }
}

function listenerConfig(config: JsonObject, env: NodeJS.ProcessEnv) {
  const host = config.host ?? "127.0.0.1";
  if (typeof host !== "string" || !host.trim()) throw new Error("host must be a nonempty string");
  const apiKey = configuredApiKey(config.apiKeyEnv, env);
  const tenantKeys = configuredTenantKeys(config.tenantKeysEnv, env);
  if (!apiKey && !tenantKeys && !isLoopbackHost(host))
    throw new Error(
      "apiKeyEnv is required for a non-loopback HTTP listener (or configure tenantKeysEnv)",
    );

  const adminKey = configuredApiKey(config.adminKeyEnv, env, "adminKeyEnv");
  if (adminKey && !isLoopbackHost(host))
    throw new Error("adminKeyEnv requires a loopback HTTP listener");
  validateKeyIsolation(apiKey, adminKey, tenantKeys);

  return {
    host,
    apiKey,
    ...(adminKey ? { adminKey } : {}),
    ...(tenantKeys ? { tenantKeys } : {}),
  };
}

export function parseLocalMemoryHttpConfig(
  config: unknown,
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalMemoryHttpConfig {
  if (!isJsonObject(config)) throw new Error("HTTP config must be a JSON object");
  const allowed = [
    "host",
    "port",
    "databasePath",
    "imageS3",
    "apiKeyEnv",
    "tenantKeysEnv",
    "adminKeyEnv",
    "defaultTopK",
    "maxRequestBytes",
    "focusSearchPreview",
    "shortMemoryReferences",
    "stablePromptPrefix",
    "searchPreviewCodePoints",
    "searchMaxCharacters",
    "searchLengthExponent",
    "searchBudgetAdmission",
    "preprocessMessages",
    "sortResultsByTime",
    "presentationOrder",
    "associativeTail",
    "asyncVectorBackfill",
    "searchBackfillWaitMs",
    "backendPoolIdleTtlMs",
    "backendPoolSize",
    "disableCandidateProjection",
    "readSearchWorkers",
    "backpressureSoftPending",
    "backpressureHardPending",
    "tenantPolicer",
    ...Object.keys(overloadEnv),
    "backfillSweepIntervalMs",
    "bindings",
    "runtime",
    "allowAlgorithmicOverrides",
    "allowedAlgorithmicVariants",
  ];
  const unknown = Object.keys(config).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`Unknown HTTP configuration field: ${unknown}`);
  if (typeof config.databasePath !== "string" || !config.databasePath.trim())
    throw new Error("databasePath must name a file-backed SQLite database");
  const listener = listenerConfig(config, env);
  const l2Overrides = extractHttpL2Overrides(config);
  const resolved = resolveEffectiveNmgConfig({
    l2: l2Overrides,
    l2Source: path,
    environment: env,
    dataDir: dirname(resolve(dirname(path), config.databasePath)),
  });

  const result: LocalMemoryHttpConfig = {
    ...listener,
    databasePath: resolve(dirname(path), config.databasePath),
    ...(config.imageS3 === undefined ? {} : { imageS3: parseImageS3(config.imageS3) }),
    port: integerOption(config, "port", 8787, 0, 65535),
    defaultTopK: integerOption(config, "defaultTopK", DEFAULT_EXPLICIT_SEARCH_LIMIT, 1, 100),
    maxRequestBytes: integerOption(
      config,
      "maxRequestBytes",
      MAX_LOCAL_REQUEST_BYTES,
      1,
      MAX_LOCAL_REQUEST_BYTES,
    ),
    ...parseHttpOptionalOptions(config, env),
    ...(l2Overrides ? { l2Overrides } : {}),
  };
  Object.defineProperty(result, "effectiveConfigIdentity", {
    value: resolved.resultIdentityHash,
    enumerable: false,
    configurable: true,
  });
  return result;
}

function extractHttpL2Overrides(config: JsonObject): NmgLayerConfig | undefined {
  const hasLayerFields =
    config.bindings !== undefined ||
    config.runtime !== undefined ||
    config.allowAlgorithmicOverrides !== undefined ||
    config.allowedAlgorithmicVariants !== undefined;
  if (!hasLayerFields) return undefined;
  if (config.runtime !== undefined && !isJsonObject(config.runtime)) {
    throw new Error("runtime configuration must be an object");
  }
  if (config.bindings !== undefined && !isJsonObject(config.bindings)) {
    throw new Error("bindings configuration must be an object");
  }
  return {
    ...(isJsonObject(config.bindings)
      ? { bindings: config.bindings as NmgLayerConfig["bindings"] }
      : {}),
    ...(isJsonObject(config.runtime)
      ? { runtime: config.runtime as NmgLayerConfig["runtime"] }
      : {}),
    ...(typeof config.allowAlgorithmicOverrides === "boolean"
      ? { allowAlgorithmicOverrides: config.allowAlgorithmicOverrides }
      : {}),
    ...(Array.isArray(config.allowedAlgorithmicVariants)
      ? { allowedAlgorithmicVariants: config.allowedAlgorithmicVariants.map(String) }
      : {}),
  };
}

function configuredApiKey(
  name: unknown,
  env: NodeJS.ProcessEnv,
  field = "apiKeyEnv",
): string | undefined {
  if (name === undefined) return;
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
    throw new Error(`${field} must be an environment variable name`);
  const key = env[name];
  if (!key?.trim()) throw new Error(`HTTP API key environment variable is empty: ${name}`);
  return key;
}

function configuredTenantKeys(
  name: unknown,
  env: NodeJS.ProcessEnv,
): readonly TenantApiKeyEntry[] | undefined {
  if (name === undefined) return undefined;
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
    throw new Error("tenantKeysEnv must be an environment variable name");
  const raw = env[name];
  if (!raw?.trim()) throw new Error(`HTTP tenant keys environment variable is empty: ${name}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`HTTP tenant keys environment variable must contain valid JSON: ${name}`);
  }
  if (!isJsonObject(parsed) || Object.keys(parsed).length === 0)
    throw new Error("tenantKeysEnv must be a non-empty JSON object mapping tenant IDs to API keys");
  return tenantKeyEntries(parsed);
}

function tenantKeyEntries(parsed: JsonObject): TenantApiKeyEntry[] {
  const entries: TenantApiKeyEntry[] = [];
  const seen = new Set<string>();
  for (const [tenantId, rawKeys] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(tenantId) || tenantId.includes(".."))
      throw new Error(`Invalid tenant ID in tenantKeysEnv: ${tenantId}`);
    const keys = typeof rawKeys === "string" ? [rawKeys] : Array.isArray(rawKeys) ? rawKeys : null;
    if (!keys || keys.length === 0)
      throw new Error(`tenantKeysEnv entry for ${tenantId} must be a non-empty string or array`);
    for (const key of keys) {
      if (typeof key !== "string" || !key.trim())
        throw new Error(`tenantKeysEnv entry for ${tenantId} must contain non-empty string keys`);
      const digest = httpHash(key);
      if (seen.has(digest))
        throw new Error(`Duplicate API key in tenantKeysEnv for tenant ${tenantId}`);
      seen.add(digest);
      entries.push({ tenantId, key });
    }
  }
  return entries;
}
