import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function normalizeCommit(raw: string | undefined): string | null {
  const value = raw?.trim();
  return value && SHA_PATTERN.test(value) ? value.slice(0, 8).toLowerCase() : null;
}

function resolveCommit(): string | null {
  const fromEnv = normalizeCommit(process.env.GITHUB_SHA);
  if (fromEnv) return fromEnv;
  try {
    const fromGit = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return normalizeCommit(fromGit);
  } catch {
    return null;
  }
}

const outDir = join(process.cwd(), "dist");
mkdirSync(outDir, { recursive: true });
writeFileSync(
  join(outDir, "build-info.json"),
  JSON.stringify({ commit: resolveCommit(), builtAt: new Date().toISOString() }, null, 2) + "\n",
  "utf8",
);
