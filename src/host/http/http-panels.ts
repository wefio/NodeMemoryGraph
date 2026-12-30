import { readFile } from "node:fs/promises";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Hono } from "hono";
import { getRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import { jsonResponse } from "./json-utf8.ts";
import { requireHttpApiKey } from "./memory-http-protocol.ts";
import { isLoopbackHost, type LocalMemoryHttpConfig } from "./local-memory-http-config.ts";
import type { LocalBackendPool } from "./local-memory-http.ts";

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
  const rawProvider = process.env.NMG_EMBED_PROVIDER?.trim() || null;
  const rawBaseUrl = process.env.NMG_EMBED_BASE_URL?.trim() || null;
  const rawModel = process.env.NMG_EMBED_MODEL?.trim() || null;
  const rawBatch = Number(process.env.NMG_EMBED_BATCH_SIZE);
  const embeddingEnabled = Boolean(rawProvider || rawBaseUrl);
  return {
    auth: { mode: authMode, tenantCount, tenantKeyCount: tenantKeys.length },
    images: config.imageS3
      ? {
          storage: "s3" as const,
          addressingStyle: config.imageS3.addressingStyle ?? "path",
          region: config.imageS3.region,
        }
      : { storage: "local" as const },
    embedding: {
      enabled: embeddingEnabled,
      provider: rawProvider ?? (rawBaseUrl ? "openai" : null),
      model: rawModel,
      batchSize: Number.isInteger(rawBatch) && rawBatch > 0 ? rawBatch : null,
    },
  };
}

export function mountHttpPanels(app: Hono, config: LocalMemoryHttpConfig, pool?: LocalBackendPool) {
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
    return jsonResponse({
      uptimeSeconds: Math.floor(process.uptime()),
      rss,
      heapUsed,
      cache: scheduler.residentMemory.snapshot(),
      scheduler: scheduler.activeCounts,
      pool: pool?.snapshot() ?? null,
      add: add.snapshot(),
      search: search.snapshot(),
      integrations: describeIntegrations(config),
    });
  });
}
