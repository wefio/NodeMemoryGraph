import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { antigravitySafeId, antigravityUuid, type AntigravityBinding } from "./session.ts";

interface TurnScope {
  turnId: string;
  sessionId: string;
  projectDir?: string;
}

interface SessionScope {
  version: 1;
  nativeId: string;
  sessionId: string;
  currentTurnId?: string;
  reset: boolean;
  turns: TurnScope[];
  commitNudge?: boolean;
}

function validSession(value: unknown, nativeId: string): value is string {
  if (value === `antigravity-${nativeId}`) return true;
  const prefix = `antigravity-${nativeId}-`;
  if (typeof value !== "string" || !value.startsWith(prefix)) return false;
  try {
    antigravityUuid(value.slice(prefix.length));
    return true;
  } catch {
    return false;
  }
}

function validTurn(value: unknown, nativeId: string): value is TurnScope {
  if (!value || typeof value !== "object") return false;
  const turn = value as TurnScope;
  try {
    antigravitySafeId(turn.turnId, "turn identifier");
  } catch {
    return false;
  }
  return (
    validSession(turn.sessionId, nativeId) &&
    (turn.projectDir === undefined ||
      (typeof turn.projectDir === "string" && isAbsolute(turn.projectDir)))
  );
}

function validScope(state: SessionScope, nativeId: string): boolean {
  return (
    state.version === 1 &&
    state.nativeId === nativeId &&
    Array.isArray(state.turns) &&
    state.turns.length <= 128 &&
    state.turns.every((turn) => validTurn(turn, nativeId)) &&
    typeof state.reset === "boolean" &&
    validSession(state.sessionId, nativeId)
  );
}

/** Host-owned routing metadata only. The daemon owns working state and evidence. */
export class AntigravitySessionStore {
  readonly directory: string;

  constructor(dataDirectory: string) {
    this.directory = join(dataDirectory, "antigravity-sessions");
  }

  private path(nativeId: string): string {
    return join(this.directory, `${antigravityUuid(nativeId)}.json`);
  }

  private async read(binding: AntigravityBinding): Promise<SessionScope> {
    if (!binding.nativeId) throw new Error("Antigravity native conversation ID is required");
    const nativeId = antigravityUuid(binding.nativeId);
    let raw: string;
    try {
      raw = await readFile(this.path(nativeId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {
        version: 1,
        nativeId,
        sessionId: binding.sessionId,
        reset: false,
        turns: [],
      };
    }
    const state = JSON.parse(raw) as SessionScope;
    if (!validScope(state, nativeId)) {
      throw new Error("Invalid Antigravity session routing record");
    }
    return state;
  }

  private async write(nativeId: string, state: SessionScope): Promise<void> {
    const filePath = this.path(nativeId);
    await mkdir(this.directory, { recursive: true });
    const temporary = `${filePath}.${randomUUID()}.pending`;
    try {
      await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, filePath);
    } catch (error) {
      await unlink(temporary).catch((cleanup: NodeJS.ErrnoException) => {
        if (cleanup.code !== "ENOENT") throw cleanup;
      });
      throw error;
    }
  }

  async admit(binding: AntigravityBinding, projectDir?: string): Promise<AntigravityBinding> {
    if (!binding.nativeId || (projectDir !== undefined && !isAbsolute(projectDir))) {
      throw new Error("Antigravity admission needs a native conversation and valid cwd");
    }
    const state = await this.read(binding);
    const turnId = binding.turnId ? antigravitySafeId(binding.turnId, "turn") : randomUUID();
    const previous = state.turns.find((turn) => turn.turnId === turnId);
    if (
      previous &&
      (previous.sessionId !== state.sessionId || previous.projectDir !== projectDir)
    ) {
      throw new Error("Conflicting or obsolete Antigravity turn admission");
    }
    if (!previous) {
      state.turns.push({
        turnId,
        sessionId: state.sessionId,
        ...(projectDir ? { projectDir } : {}),
      });
      state.turns = state.turns.slice(-128);
    }
    state.currentTurnId = turnId;
    await this.write(state.nativeId, state);
    return {
      ...binding,
      sessionId: state.sessionId,
      turnId,
      ...(projectDir ? { projectDir } : {}),
    };
  }

  async resolve(binding: AntigravityBinding): Promise<AntigravityBinding> {
    if (!binding.nativeId) return binding;
    const state = await this.read(binding);
    const turnId = binding.turnId ?? state.currentTurnId;
    const turn = turnId ? state.turns.find((entry) => entry.turnId === turnId) : undefined;
    if (!turn) {
      if (state.reset) throw new Error("Antigravity reset requires hook admission for this turn");
      return { ...binding, sessionId: state.sessionId };
    }
    if (turn.sessionId !== state.sessionId) {
      throw new Error("Obsolete Antigravity session generation");
    }
    if (turn.projectDir !== undefined && !isAbsolute(turn.projectDir)) {
      throw new Error("Invalid Antigravity turn project scope");
    }
    return {
      ...binding,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      ...(turn.projectDir ? { projectDir: turn.projectDir } : {}),
    };
  }

  async reset(binding: AntigravityBinding): Promise<void> {
    const state = await this.read(binding);
    state.sessionId = `antigravity-${state.nativeId}-${randomUUID()}`;
    state.reset = true;
    delete state.currentTurnId;
    delete state.commitNudge;
    await this.write(state.nativeId, state);
  }

  async current(binding: AntigravityBinding): Promise<AntigravityBinding> {
    if (!binding.nativeId) return binding;
    const state = await this.read(binding);
    const turn =
      (state.currentTurnId
        ? state.turns.find(
            (entry) => entry.turnId === state.currentTurnId && entry.sessionId === state.sessionId,
          )
        : undefined) ?? state.turns.findLast((entry) => entry.sessionId === state.sessionId);
    return {
      ...binding,
      sessionId: state.sessionId,
      turnId: turn?.turnId,
      projectDir: turn?.projectDir,
    };
  }

  async nudge(binding: AntigravityBinding, consume = false): Promise<boolean> {
    if (!binding.nativeId) return false;
    const state = await this.read(binding);
    if (binding.sessionId !== state.sessionId) {
      throw new Error("Obsolete Antigravity session generation");
    }
    const pending = state.commitNudge === true;
    state.commitNudge = !consume;
    if (pending || !consume) await this.write(state.nativeId, state);
    return pending;
  }
}
