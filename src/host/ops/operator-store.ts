import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EmbeddingAttempt } from "../../providers/embedding-providers/types.ts";
import type { EmbeddingProvider } from "../../providers/embedding-provider.ts";
import { publishEmbeddingUsage, type DailyEmbeddingUsage } from "./embedding-usage.ts";

export interface ManagedEmbedding {
  provider: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  dimensions?: number;
  profile?: string;
}

export interface OperatorSettings {
  revision: number;
  active?: ManagedEmbedding;
  candidate?: ManagedEmbedding;
  useManaged: boolean;
}

type Activity = {
  day: string;
  kind: "automaticRecall" | "search";
  outcome: "success" | "empty" | "failure";
  count: number;
};

/** Service-owned configuration and bounded metadata. No memory bodies enter this database. */
export class OperatorStore {
  constructor(privatePath: string, usageDirectory?: string) {
    this.path = privatePath;
    this.usageDirectory = usageDirectory;
  }
  private readonly path: string;
  private readonly usageDirectory?: string;
  private initialized = false;
  private usageDirty = true;
  private readonly pending = new Map<string, Activity>();
  private readonly pendingEmbeddings = new Map<string, DailyEmbeddingUsage>();
  private timer?: ReturnType<typeof setTimeout>;

  private open(): DatabaseSync {
    mkdirSync(dirname(this.path), { recursive: true });
    if (!existsSync(this.path)) {
      try {
        closeSync(openSync(this.path, "wx", 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const db = new DatabaseSync(this.path);
    db.exec("PRAGMA busy_timeout=250");
    if (!this.initialized) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
      INSERT OR IGNORE INTO settings VALUES (1,0,'{"useManaged":false}');
      CREATE TABLE IF NOT EXISTS activity (day TEXT NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(day,kind,outcome));
      CREATE TABLE IF NOT EXISTS embedding_activity (
        day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, outcome TEXT NOT NULL,
        count INTEGER NOT NULL, total_ms REAL NOT NULL, max_ms REAL NOT NULL,
        PRIMARY KEY(day,provider,model,outcome)
      );`);
      this.initialized = true;
    }
    return db;
  }

  read(): OperatorSettings {
    if (!existsSync(this.path)) return { revision: 0, useManaged: false };
    const db = this.open();
    try {
      const row = db.prepare("SELECT revision,payload FROM settings WHERE id=1").get()!;
      return {
        ...JSON.parse(String(row.payload)),
        revision: Number(row.revision),
      } as OperatorSettings;
    } finally {
      db.close();
      this.publishUsage();
    }
  }

  write(expectedRevision: number, state: Omit<OperatorSettings, "revision">): OperatorSettings {
    const db = this.open();
    try {
      const result = db
        .prepare("UPDATE settings SET revision=revision+1,payload=? WHERE id=1 AND revision=?")
        .run(JSON.stringify(state), expectedRevision);
      if (Number(result.changes) !== 1) throw new Error("Operator configuration revision conflict");
      return { ...state, revision: expectedRevision + 1 };
    } finally {
      db.close();
      this.publishUsage();
    }
  }

  record(kind: Activity["kind"], outcome: Activity["outcome"]): void {
    const day = new Date().toISOString().slice(0, 10);
    const key = `${day}/${kind}/${outcome}`;
    const existing = this.pending.get(key);
    if (existing) existing.count++;
    else this.pending.set(key, { day, kind, outcome, count: 1 });
    this.scheduleFlush();
  }

  recordEmbedding(provider: EmbeddingProvider, attempt: EmbeddingAttempt): void {
    const { model, outcome, durationMs } = attempt;
    const day = new Date().toISOString().slice(0, 10);
    const key = JSON.stringify([day, provider, model, outcome]);
    const entry = this.pendingEmbeddings.get(key);
    if (entry) {
      entry.count++;
      entry.totalMs += durationMs;
      entry.maxMs = Math.max(entry.maxMs, durationMs);
    } else {
      this.pendingEmbeddings.set(key, {
        day,
        provider,
        model,
        outcome,
        count: 1,
        totalMs: durationMs,
        maxMs: durationMs,
      });
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 1000);
    this.timer.unref();
  }

  private flush(): void {
    if (this.pending.size || this.pendingEmbeddings.size) this.flushActivity();
    this.publishUsage();
  }

  private flushActivity(): void {
    try {
      this.persistActivity();
      if (this.pendingEmbeddings.size) this.usageDirty = true;
      this.pending.clear();
      this.pendingEmbeddings.clear();
    } catch {
      // Retry on the next batch or snapshot without interrupting retrieval.
      const oldest = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      for (const rows of [this.pending, this.pendingEmbeddings]) {
        for (const [key, row] of rows) if (row.day < oldest) rows.delete(key);
      }
    }
  }

  private publishUsage(): void {
    if (!this.usageDirectory || !this.usageDirty || !existsSync(this.path)) return;
    try {
      const db = this.open();
      try {
        // Serialize publication of this database with any other local writer.
        db.exec("BEGIN IMMEDIATE");
        const rows = db
          .prepare(
            `SELECT day,provider,model,outcome,count,total_ms AS totalMs,max_ms AS maxMs
             FROM embedding_activity WHERE day >= date('now','-29 days')`,
          )
          .all() as unknown as DailyEmbeddingUsage[];
        publishEmbeddingUsage(this.usageDirectory, this.path, rows);
        db.exec("COMMIT");
        this.usageDirty = false;
      } finally {
        db.close();
      }
    } catch {
      // The database remains authoritative. Retry on the next batch or close.
    }
  }

  private persistActivity(): void {
    const db = this.open();
    try {
      db.exec("BEGIN");
      const increment = db.prepare(
        "INSERT INTO activity VALUES (?,?,?,?) ON CONFLICT(day,kind,outcome) DO UPDATE SET count=count+excluded.count",
      );
      for (const { day, kind, outcome, count } of this.pending.values())
        increment.run(day, kind, outcome, count);
      const embeddings = db.prepare(
        `INSERT INTO embedding_activity VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(day,provider,model,outcome) DO UPDATE SET
           count=count+excluded.count,
           total_ms=total_ms+excluded.total_ms,
           max_ms=MAX(max_ms,excluded.max_ms)`,
      );
      for (const {
        day,
        provider,
        model,
        outcome,
        count,
        totalMs,
        maxMs,
      } of this.pendingEmbeddings.values())
        embeddings.run(day, provider, model, outcome, count, totalMs, maxMs);
      db.prepare("DELETE FROM activity WHERE day < date('now','-30 days')").run();
      db.prepare("DELETE FROM embedding_activity WHERE day < date('now','-29 days')").run();
      db.exec("COMMIT");
    } finally {
      db.close();
      this.publishUsage();
    }
  }

  close(): void {
    clearTimeout(this.timer);
    this.flush();
  }

  embeddingUsage() {
    this.flush();
    const db = this.open();
    try {
      return db
        .prepare(
          `SELECT provider, model, SUM(count) AS requests,
                SUM(CASE WHEN outcome='success' THEN count ELSE 0 END) AS succeeded,
                SUM(CASE WHEN outcome='failure' THEN count ELSE 0 END) AS failed,
                SUM(CASE WHEN outcome='cancelled' THEN count ELSE 0 END) AS cancelled,
                SUM(CASE WHEN outcome='success' THEN total_ms END)
                  / SUM(CASE WHEN outcome='success' THEN count END) AS averageMs,
                MAX(CASE WHEN outcome='success' THEN max_ms END) AS maxMs
         FROM embedding_activity WHERE day >= date('now','-29 days')
         GROUP BY provider,model ORDER BY requests DESC,provider,model`,
        )
        .all();
    } finally {
      db.close();
      this.publishUsage();
    }
  }

  activity(): Array<{ day: string; kind: string; outcome: string; count: number }> {
    this.flush();
    const db = this.open();
    try {
      return db
        .prepare(
          "SELECT day,kind,outcome,count FROM activity WHERE day >= date('now','-30 days') ORDER BY day DESC,kind,outcome",
        )
        .all()
        .map((row) => ({
          day: String(row.day),
          kind: String(row.kind),
          outcome: String(row.outcome),
          count: Number(row.count),
        }));
    } finally {
      db.close();
      this.publishUsage();
    }
  }
}

const ENV_FIELDS = {
  provider: "NMG_EMBED_PROVIDER",
  model: "NMG_EMBED_MODEL",
  baseUrl: "NMG_EMBED_BASE_URL",
  apiKey: "NMG_EMBED_API_KEY",
  dimensions: "NMG_EMBED_DIMENSIONS",
  profile: "NMG_EMBED_PROFILE",
} as const;

export function managedEmbeddingEnvironment(
  base: NodeJS.ProcessEnv,
  settings: OperatorSettings,
): NodeJS.ProcessEnv {
  if (!settings.useManaged || !settings.active) return base;
  const environment = { ...base };
  delete environment.GEMINI_API_KEY;
  delete environment.JINA_API_KEY;
  delete environment.CLOUDFLARE_API_TOKEN;
  for (const [field, key] of Object.entries(ENV_FIELDS)) {
    delete environment[key];
    const value = settings.active[field as keyof ManagedEmbedding];
    if (value !== undefined) environment[key] = String(value);
  }
  return environment;
}

export function publicEmbedding(config: ManagedEmbedding | undefined) {
  if (!config) return null;
  const { apiKey, ...publicConfig } = config;
  return { ...publicConfig, keyConfigured: Boolean(apiKey) };
}
