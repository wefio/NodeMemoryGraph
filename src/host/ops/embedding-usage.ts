import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EmbeddingAttempt } from "../../providers/embedding-providers/types.ts";

const DAY_MS = 86_400_000;
const ROLLUP_FILE = /^[a-f0-9]{64}\.json$/u;
const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/u;

export interface DailyEmbeddingUsage {
  day: string;
  provider: string;
  model: string;
  outcome: EmbeddingAttempt["outcome"];
  count: number;
  totalMs: number;
  maxMs: number;
}

interface UsagePublication {
  publishedAt: number;
  rows: DailyEmbeddingUsage[];
}

interface EmbeddingUsageTotals {
  provider: string;
  model: string;
  requests: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  totalMs: number;
  maxMs: number | null;
}

/** All database directories under the same OS user publish into this directory. */
export function localEmbeddingUsageDirectory(): string {
  return join(homedir(), ".nmg", "embedding-usage-v1");
}

/** The database author replaces its complete rollup after committing counters. */
export function publishEmbeddingUsage(
  directory: string,
  operatorDatabase: string,
  rows: DailyEmbeddingUsage[],
): void {
  const source = createHash("sha256").update(realpathSync.native(operatorDatabase)).digest("hex");
  const path = join(directory, `${source}.json`);
  if (!rows.length && !existsSync(path)) return;
  const temporary = `${path}.${randomUUID()}.pending`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, JSON.stringify({ publishedAt: Date.now(), rows }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Magpie can read user-level aggregates without opening a database or using RPC. */
export async function readLocalEmbeddingUsage(directory = localEmbeddingUsageDirectory()) {
  const today = new Date().toISOString().slice(0, 10);
  const startDay = new Date(Date.now() - 29 * DAY_MS).toISOString().slice(0, 10);
  const totals = new Map<string, EmbeddingUsageTotals>();
  let databaseCount = 0;
  let unreadable = 0;
  let lastPublication = 0;
  for (const file of await rollupFiles(directory)) {
    try {
      const publication = await readPublication(join(directory, file));
      const rows = publication.rows.filter(({ day }) => day >= startDay && day <= today);
      if (!rows.length) continue;
      databaseCount++;
      lastPublication = Math.max(lastPublication, publication.publishedAt);
      for (const row of rows) addUsage(totals, row);
    } catch {
      unreadable++;
    }
  }
  const rows = [...totals.values()]
    .sort(
      (a, b) =>
        b.requests - a.requests ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    )
    .map(({ totalMs, ...row }) => ({
      ...row,
      averageMs: row.succeeded ? totalMs / row.succeeded : null,
    }));
  return {
    databaseCount,
    unreadable,
    publishedAt: lastPublication ? new Date(lastPublication).toISOString() : null,
    rows,
  };
}

async function rollupFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && ROLLUP_FILE.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readPublication(path: string): Promise<UsagePublication> {
  const publication = JSON.parse(await readFile(path, "utf8")) as Partial<UsagePublication> | null;
  if (
    !publication ||
    typeof publication.publishedAt !== "number" ||
    !Number.isFinite(new Date(publication.publishedAt).getTime()) ||
    !Array.isArray(publication.rows) ||
    !publication.rows.every(isUsageRow)
  ) {
    throw new Error("Invalid embedding usage rollup");
  }
  return { publishedAt: publication.publishedAt, rows: publication.rows };
}

function isUsageRow(value: unknown): value is DailyEmbeddingUsage {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<DailyEmbeddingUsage>;
  const validOutcome =
    row.outcome === "success" || row.outcome === "failure" || row.outcome === "cancelled";
  return (
    typeof row.day === "string" &&
    UTC_DAY.test(row.day) &&
    typeof row.provider === "string" &&
    typeof row.model === "string" &&
    validOutcome &&
    Number.isSafeInteger(row.count) &&
    Number(row.count) > 0 &&
    Number.isFinite(row.totalMs) &&
    Number(row.totalMs) >= 0 &&
    Number.isFinite(row.maxMs) &&
    Number(row.maxMs) >= 0
  );
}

function addUsage(totals: Map<string, EmbeddingUsageTotals>, row: DailyEmbeddingUsage): void {
  const key = JSON.stringify([row.provider, row.model]);
  const totalsRow = totals.get(key) ?? {
    provider: row.provider,
    model: row.model,
    requests: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    totalMs: 0,
    maxMs: null,
  };
  totalsRow.requests += row.count;
  if (row.outcome === "success") {
    totalsRow.succeeded += row.count;
    totalsRow.totalMs += row.totalMs;
    totalsRow.maxMs = Math.max(totalsRow.maxMs ?? 0, row.maxMs);
  } else if (row.outcome === "failure") {
    totalsRow.failed += row.count;
  } else {
    totalsRow.cancelled += row.count;
  }
  totals.set(key, totalsRow);
}
