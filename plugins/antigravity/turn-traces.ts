import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  answerAttributionReferences,
  type AnswerAttributionReference,
} from "../../src/host/ops/feedback.ts";
import type { MemoryContext } from "../../src/engine/types.ts";
import { antigravitySafeId, antigravityUuid, type AntigravityBinding } from "./session.ts";

export interface AntigravityTurnTrace {
  activeGraphId: string;
  memoryVersions: AnswerAttributionReference[];
}

async function readSlot(path: string): Promise<AntigravityTurnTrace | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as AntigravityTurnTrace;
  } catch {
    return undefined;
  }
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Independent immutable files permit parallel MCP results without a shared writer slot.
 * References contain IDs and hashes. The daemon owns candidate text and derivation. */
export class AntigravityTurnTraces {
  readonly directory: string;

  constructor(dataDirectory: string) {
    this.directory = join(dataDirectory, "antigravity-sessions", "traces");
  }

  private path(binding: AntigravityBinding): string {
    if (!binding.nativeId || !binding.turnId) {
      throw new Error("Antigravity trace needs a native conversation and turn");
    }
    const nativeId = antigravityUuid(binding.nativeId);
    const turnId = antigravitySafeId(binding.turnId, "turn identifier");
    const generation = createHash("sha256").update(binding.sessionId).digest("hex");
    return join(this.directory, nativeId, generation, turnId);
  }

  async note(binding: AntigravityBinding, context: MemoryContext): Promise<void> {
    const id = context.activeGraph?.id;
    if (!id || context.results.length === 0 || !binding.nativeId || !binding.turnId) return;
    antigravitySafeId(id, "activeGraphId");
    const directory = this.path(binding);
    await mkdir(directory, { recursive: true });
    const record: AntigravityTurnTrace = {
      activeGraphId: id,
      memoryVersions: answerAttributionReferences(context.results).slice(0, 50),
    };
    await this.storeReference(directory, record);
  }

  private async storeReference(directory: string, record: AntigravityTurnTrace): Promise<void> {
    for (let slot = 0; slot < 32; slot++) {
      const path = join(directory, `${slot}.json`);
      try {
        await writeFile(path, JSON.stringify(record), { flag: "wx", mode: 0o600 });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const existing = await readSlot(path);
      if (existing?.activeGraphId === record.activeGraphId) return;
    }
  }

  private async files(binding: AntigravityBinding): Promise<string[]> {
    try {
      return (await readdir(this.path(binding))).filter((name) =>
        /^(?:\d|[12]\d|3[01])\.json$/.test(name),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async finish(
    binding: AntigravityBinding,
    record: (trace: AntigravityTurnTrace) => Promise<void>,
  ): Promise<void> {
    if (!binding.nativeId || !binding.turnId) return;
    if (await pathExists(join(this.path(binding), "cancelled"))) return this.discard(binding);
    for (const name of await this.files(binding)) {
      const path = join(this.path(binding), name);
      const trace = JSON.parse(await readFile(path, "utf8")) as AntigravityTurnTrace;
      antigravitySafeId(trace.activeGraphId, "activeGraphId");
      if (!Array.isArray(trace.memoryVersions)) {
        throw new Error("Invalid Antigravity turn trace reference");
      }
      await record(trace);
      await unlink(path);
    }
  }

  async discard(binding: AntigravityBinding): Promise<void> {
    if (!binding.nativeId || !binding.turnId) return;
    for (const name of await this.files(binding)) await unlink(join(this.path(binding), name));
  }

  async cancel(binding: AntigravityBinding): Promise<void> {
    if (!binding.nativeId || !binding.turnId) return;
    await mkdir(this.path(binding), { recursive: true });
    await writeFile(join(this.path(binding), "cancelled"), "");
    await this.discard(binding);
  }

  async observeOnce(
    binding: AntigravityBinding,
    callId: string,
    observe: () => Promise<void>,
  ): Promise<void> {
    if (!binding.nativeId || !binding.turnId) return observe();
    const directory = this.path(binding);
    const id = createHash("sha256").update(callId).digest("hex");
    const path = join(directory, `observed-${id}.done`);
    if (await pathExists(path)) return;
    await observe();
    await mkdir(directory, { recursive: true });
    await writeFile(path, "");
  }

  async continued(binding: AntigravityBinding, mark = false): Promise<boolean> {
    if (!binding.nativeId || !binding.turnId) return false;
    const path = join(this.path(binding), "continued");
    if (mark) {
      await mkdir(this.path(binding), { recursive: true });
      await writeFile(path, "");
      return true;
    }
    return pathExists(path);
  }
}
