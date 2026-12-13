import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export interface SealedSessionBinding {
  sessionId: string;
  agentId: string;
  projectDir?: string;
  handle: string;
}

export interface SessionHandlesOptions {
  namespace?: string;
  prefix?: string;
  purpose?: string;
  lifetimeMs?: number;
}

const DEFAULT_LIFETIME_MS = 24 * 60 * 60 * 1000;

function sanitizeProjectDir(projectDir?: string): { projectDir?: string } {
  return projectDir && projectDir.length <= 2048 && isAbsolute(projectDir) ? { projectDir } : {};
}

/** Sealed, time-limited handles isolate logical sessions over shared or sessionless transports. */
export class SessionHandles {
  private readonly directory: string;
  private readonly prefix: string;
  private readonly purpose: string;
  private readonly lifetimeMs: number;
  private pendingKey?: Promise<Buffer>;

  constructor(dataDirectory: string, options: SessionHandlesOptions = {}) {
    this.directory = join(dataDirectory, options.namespace ?? "mcp");
    this.prefix = options.prefix ?? "mcp";
    this.purpose = options.purpose ?? "nmg-session-handle-v1";
    this.lifetimeMs = options.lifetimeMs ?? DEFAULT_LIFETIME_MS;
  }

  private key(): Promise<Buffer> {
    return (this.pendingKey ??= this.loadKey().catch((error: unknown) => {
      this.pendingKey = undefined;
      throw error;
    }));
  }

  private async loadKey(): Promise<Buffer> {
    await mkdir(this.directory, { recursive: true });
    const path = join(this.directory, "session-key");
    const temporary = join(this.directory, `session-key-${randomUUID()}.pending`);
    await writeFile(temporary, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await unlink(temporary);
    }
    const key = await readFile(path);
    if (key.length !== 32) throw new Error("Invalid session handle key");
    return key;
  }

  private async handleKey(): Promise<Buffer> {
    return createHmac("sha256", await this.key())
      .update(this.purpose)
      .digest();
  }

  async open(projectDir?: string): Promise<SealedSessionBinding> {
    return this.issue(`${this.prefix}-${randomUUID()}`, projectDir);
  }

  async derive(parts: readonly string[], projectDir?: string): Promise<SealedSessionBinding> {
    const id = createHmac("sha256", await this.key())
      .update(JSON.stringify(parts))
      .digest("hex");
    return this.issue(`${this.prefix}-${id}`, projectDir);
  }

  async issue(sessionId: string, projectDir?: string): Promise<SealedSessionBinding> {
    const binding = { sessionId, agentId: sessionId, ...sanitizeProjectDir(projectDir) };
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await this.handleKey(), nonce);
    const body = Buffer.concat([
      cipher.update(JSON.stringify({ ...binding, expiresAt: Date.now() + this.lifetimeMs })),
      cipher.final(),
    ]);
    const handle = Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
    return { ...binding, handle };
  }

  async resolve(handle: unknown): Promise<SealedSessionBinding> {
    if (typeof handle !== "string" || handle.length > 8192) {
      throw new Error("A session handle is required");
    }
    const sealed = Buffer.from(handle, "base64url");
    if (sealed.length < 29 || sealed.toString("base64url") !== handle) {
      throw new Error("Invalid session handle");
    }
    const key = await this.handleKey();
    let scope: Omit<SealedSessionBinding, "handle"> & { expiresAt: number };
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
      decipher.setAuthTag(sealed.subarray(12, 28));
      const body = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
      scope = JSON.parse(body.toString("utf8"));
    } catch {
      throw new Error("Invalid session handle");
    }
    if (scope.expiresAt <= Date.now()) throw new Error("Session handle expired");
    return {
      sessionId: scope.sessionId,
      agentId: scope.agentId,
      ...sanitizeProjectDir(scope.projectDir),
      handle,
    };
  }
}
