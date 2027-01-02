import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Hono } from "hono";
import { getRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import { resolveEmbeddingModelCard } from "../../providers/embedding-model-cards.ts";
import { resolveEmbedChunkChars } from "../../providers/text-chunking.ts";
import { jsonResponse } from "./json-utf8.ts";
import { requireHttpApiKey } from "./memory-http-protocol.ts";
import { isLoopbackHost, type LocalMemoryHttpConfig } from "./local-memory-http-config.ts";
import type { LocalBackendPool } from "./local-memory-http.ts";
import type {
  CrossNamespaceBackfillSweeper,
  HttpBackpressureController,
} from "./http-backpressure.ts";
import type { PiggybackBackfillCoordinator } from "./embedding-piggyback-batcher.ts";
import type { HttpBatchBackfillManager } from "./http-batch-backfill.ts";
import type { TenantPolicer } from "./tenant-policer.ts";
import type { createHttpOverload } from "./http-overload.ts";

const BUILD_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
type BuildInfo = { commit: string | null; builtAt: string | null };
let cachedBuildInfo: BuildInfo | undefined;

function normalizeCommit(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return BUILD_SHA_PATTERN.test(trimmed) ? trimmed.slice(0, 8).toLowerCase() : null;
}

function readBuildInfoFromFile(): BuildInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(REPO_ROOT, "dist", "build-info.json"), "utf8")) as {
      commit?: unknown;
      builtAt?: unknown;
    };
    return {
      commit: normalizeCommit(parsed.commit),
      builtAt: typeof parsed.builtAt === "string" ? parsed.builtAt : null,
    };
  } catch {
    return undefined;
  }
}

function readBuildInfo(): BuildInfo {
  if (cachedBuildInfo) return cachedBuildInfo;
  const fromEnv = normalizeCommit(process.env.NMG_BUILD_COMMIT);
  if (fromEnv) {
    cachedBuildInfo = { commit: fromEnv, builtAt: null };
    return cachedBuildInfo;
  }
  const fromFile = readBuildInfoFromFile();
  if (fromFile) {
    cachedBuildInfo = fromFile;
    return cachedBuildInfo;
  }
  try {
    const fromGit = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    cachedBuildInfo = { commit: normalizeCommit(fromGit), builtAt: null };
  } catch {
    cachedBuildInfo = { commit: null, builtAt: null };
  }
  return cachedBuildInfo;
}

// Only filenames registered below are served, in both source and packaged builds.
function asset(file: string, type: string) {
  const url = new URL("../../../onlion/" + file, import.meta.url);
  return async () =>
    new Response(await readFile(url, "utf8"), {
      headers: {
        "Content-Type": type + "; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    });
}

class RequestStats {
  active = 0;
  completed = 0;
  errors = 0;
  private readonly recent: number[] = [];
  record(ms: number, ok: boolean) {
    this.active--;
    if (!ok) this.errors++;
    this.recent[this.completed++ % 128] = ms;
  }
  snapshot() {
    const sorted = this.recent.toSorted((a, b) => a - b);
    const percentile = (q: number) => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
    return {
      active: this.active,
      completed: this.completed,
      errors: this.errors,
      samples: sorted.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
    };
  }
}

function summarizeModelCard(card: ReturnType<typeof resolveEmbeddingModelCard>) {
  if (!card) return null;
  return {
    id: card.id,
    contextTokens: card.contextTokens,
    maxBatchSize: card.maxBatchSize,
    rpmLimit: card.rpmLimit ?? null,
    tpmLimit: card.tpmLimit ?? null,
    defaultDimensions: card.defaultDimensions ?? null,
  };
}

function envValue(name: string): string | null {
  return process.env[name]?.trim() || null;
}

function resolveReportedBatchSize(
  card: ReturnType<typeof resolveEmbeddingModelCard>,
): number | null {
  const rawBatch = Number(process.env.NMG_EMBED_BATCH_SIZE);
  if (Number.isInteger(rawBatch) && rawBatch > 0) return rawBatch;
  return card?.maxBatchSize ?? null;
}

function describeEmbeddingIntegration() {
  const rawProvider = envValue("NMG_EMBED_PROVIDER");
  const rawBaseUrl = envValue("NMG_EMBED_BASE_URL");
  const rawModel = envValue("NMG_EMBED_MODEL");
  const enabled = Boolean(rawProvider || rawBaseUrl);
  const modelCard = enabled ? resolveEmbeddingModelCard(rawModel ?? undefined) : undefined;
  return {
    enabled,
    provider: rawProvider ?? (rawBaseUrl ? "openai" : null),
    model: rawModel,
    batchSize: resolveReportedBatchSize(modelCard),
    effectiveChunkChars: enabled ? resolveEmbedChunkChars() : null,
    modelCard: summarizeModelCard(modelCard),
  };
}

function describeIntegrations(config: LocalMemoryHttpConfig) {
  const tenantKeys = config.tenantKeys ?? [];
  const tenantCount = new Set(tenantKeys.map((entry) => entry.tenantId)).size;
  const authMode =
    config.apiKey && tenantKeys.length > 0
      ? "mixed"
      : tenantKeys.length > 0
        ? "multi-tenant"
        : config.apiKey
          ? "single-key"
          : "none";
  return {
    auth: { mode: authMode, tenantCount, tenantKeyCount: tenantKeys.length },
    images: config.imageS3
      ? {
          storage: "s3" as const,
          addressingStyle: config.imageS3.addressingStyle ?? "path",
          region: config.imageS3.region,
        }
      : { storage: "local" as const },
    embedding: describeEmbeddingIntegration(),
  };
}

type AdminPanelTelemetry = {
  backpressure?: HttpBackpressureController;
  sweeper?: CrossNamespaceBackfillSweeper;
  piggyback?: PiggybackBackfillCoordinator;
  batchBackfill?: HttpBatchBackfillManager;
  tenantPolicer?: TenantPolicer;
  overload?: ReturnType<typeof createHttpOverload>;
  queryCache?: () => ReturnType<
    NonNullable<
      import("../../providers/embedding-providers/types.ts").EmbeddingClient["queryCacheSnapshot"]
    >
  > | null;
};

function snapshotOrNull<T>(value: { snapshot(): T } | undefined): T | null {
  return value ? value.snapshot() : null;
}

// Provider and filesystem messages can echo credentials, request text or paths.
function backfillError(error: string | null) {
  if (!error) return null;
  return /\bHTTP [45]\d\d\b/u.exec(error)?.[0] ?? "Backfill failed";
}

function collectAdminTelemetry(telemetry?: AdminPanelTelemetry) {
  const batch = telemetry?.batchBackfill?.snapshot();
  return {
    backpressure: snapshotOrNull(telemetry?.backpressure),
    sweeper: snapshotOrNull(telemetry?.sweeper),
    piggyback: snapshotOrNull(telemetry?.piggyback),
    batchBackfill: batch ? { ...batch, error: backfillError(batch.error) } : null,
    tenantPolicer: snapshotOrNull(telemetry?.tenantPolicer),
    ...(telemetry?.overload ? { shed: telemetry.overload.snapshot() } : {}),
    queryCache: telemetry?.queryCache?.() ?? null,
  };
}

function mountAdminBackfillRoutes(app: Hono, key: string, telemetry?: AdminPanelTelemetry): void {
  app.post("/admin/backfill/pause", async (c) => {
    requireHttpApiKey(c.req.raw, key);
    const sweeper = telemetry?.sweeper;
    if (!sweeper) {
      return jsonResponse({ error: { code: "unavailable", message: "Sweeper disabled" } }, 404);
    }
    let nextPaused = !sweeper.isPaused();
    try {
      const body = (await c.req.json()) as { paused?: unknown };
      if (typeof body?.paused === "boolean") nextPaused = body.paused;
    } catch {
      // Empty body toggles pause state.
    }
    sweeper.setPaused(nextPaused);
    sweeper.refreshPendingSummary();
    return jsonResponse({ sweeper: sweeper.snapshot() });
  });

  app.post("/admin/backfill/batch", async (c) => {
    requireHttpApiKey(c.req.raw, key);
    const manager = telemetry?.batchBackfill;
    if (!manager) {
      return jsonResponse(
        { error: { code: "unavailable", message: "Batch backfill unavailable" } },
        400,
      );
    }
    try {
      return jsonResponse(await manager.start());
    } catch (error) {
      return jsonResponse(
        {
          error: {
            code: "batch_backfill_error",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        400,
      );
    }
  });
}

export function mountHttpPanels(
  app: Hono,
  config: LocalMemoryHttpConfig,
  pool?: LocalBackendPool,
  telemetry?: AdminPanelTelemetry,
) {
  app.get("/", asset("admin-panel-template.html", "text/html"));
  app.get("/api-panel.js", asset("api-panel.js", "text/javascript"));
  app.get("/panel.css", asset("panel.css", "text/css"));

  const key = config.adminKey;
  if (!key || !isLoopbackHost(config.host)) return;
  const add = new RequestStats(),
    search = new RequestStats();
  for (const [path, stats] of [
    ["/add", add],
    ["/search", search],
  ] as const) {
    app.post(path, async (c, next) => {
      const start = performance.now();
      stats.active++;
      try {
        await next();
      } finally {
        stats.record(performance.now() - start, c.res.ok);
      }
    });
  }

  app.use("/admin/*", async (c, next) => {
    if (!c.env) return c.notFound();
    const peer = getConnInfo(c).remote.address;
    if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") return c.notFound();
    await next();
  });
  app.get("/admin", asset("diagnostics.html", "text/html"));
  app.get("/admin/diagnostics.js", asset("diagnostics.js", "text/javascript"));
  app.get("/admin/status", (c) => {
    requireHttpApiKey(c.req.raw, key);
    const scheduler = getRuntimeScheduler();
    const { rss, heapUsed } = process.memoryUsage();
    const poolStats = pool?.snapshot();
    return jsonResponse({
      build: readBuildInfo(),
      uptimeSeconds: Math.floor(process.uptime()),
      rss,
      heapUsed,
      cache: scheduler.residentMemory.snapshot(),
      scheduler: scheduler.activeCounts,
      pool: poolStats
        ? { ...poolStats, lastBackfillError: backfillError(poolStats.lastBackfillError) }
        : null,
      add: add.snapshot(),
      search: search.snapshot(),
      ...collectAdminTelemetry(telemetry),
      integrations: describeIntegrations(config),
    });
  });
  mountAdminBackfillRoutes(app, key, telemetry);
}
