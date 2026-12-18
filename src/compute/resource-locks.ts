import type { ComputeResourceProfile } from "./compute-contracts.ts";

export type ResourceAllocStatus = "OK" | "LATER" | "NEVER";

export type ResourceAcquireResult =
  | { readonly status: "OK"; readonly release: () => void }
  | { readonly status: "LATER"; readonly blockedBy: string }
  | { readonly status: "NEVER"; readonly reason: string };

export class ResourceUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Resource unavailable: ${reason}`);
    this.name = "ResourceUnavailableError";
    this.reason = reason;
  }
}

interface LockState {
  readers: number;
  writer: boolean;
}

export function hasNamedResources(profile: ComputeResourceProfile | undefined): boolean {
  return Boolean(profile?.reads?.length || profile?.writes?.length || profile?.exclusive?.length);
}

/** Atomically acquires a node's whole resource set. Waiting owns no partial lock. */
export class ResourceLockManager {
  private readonly locks = new Map<string, LockState>();
  // Connection-bound projections have a single reusable reader per backend.
  // Identity avoids collisions between unrelated stores with the same namespace.
  private readonly snapshotOwners = new WeakSet<object>();
  private readonly retired = new Set<string>();
  private readonly maxReaders = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  onRelease(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  retire(key: string): void {
    this.retired.add(key);
    this.notifyListeners();
  }

  restore(key: string): void {
    if (this.retired.delete(key)) {
      this.notifyListeners();
    }
  }

  setMaxReaders(key: string, limit: number): void {
    this.maxReaders.set(key, Math.floor(limit));
    this.notifyListeners();
  }

  checkAdmission(profile: ComputeResourceProfile | undefined): {
    readonly status: ResourceAllocStatus;
    readonly reason?: string;
  } {
    const keys = resourceKeys(profile);
    for (const [key, exclusive] of keys) {
      const verdict = this.checkKeyAdmission(key, exclusive);
      if (verdict.status !== "OK") return verdict;
    }
    return { status: "OK" };
  }

  tryAcquireWithStatus(
    profile: ComputeResourceProfile | undefined,
    snapshotOwner?: object,
  ): ResourceAcquireResult {
    const keys = resourceKeys(profile);
    for (const [key, exclusive] of keys) {
      const verdict = this.checkKeyAdmission(key, exclusive);
      if (verdict.status === "NEVER") {
        return { status: "NEVER", reason: verdict.reason ?? key };
      }
      if (verdict.status === "LATER") {
        return { status: "LATER", blockedBy: key };
      }
    }
    if (snapshotOwner) {
      if (this.snapshotOwners.has(snapshotOwner))
        return { status: "LATER", blockedBy: "snapshot_owner" };
      this.snapshotOwners.add(snapshotOwner);
    }
    for (const [key, exclusive] of keys) {
      const state = this.locks.get(key) ?? { readers: 0, writer: false };
      if (exclusive) state.writer = true;
      else state.readers += 1;
      this.locks.set(key, state);
    }
    return { status: "OK", release: () => this.release(keys, snapshotOwner) };
  }

  tryAcquire(profile: ComputeResourceProfile | undefined): (() => void) | undefined {
    const result = this.tryAcquireWithStatus(profile);
    return result.status === "OK" ? result.release : undefined;
  }

  async withResources<T>(
    profile: ComputeResourceProfile | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const initial = this.tryAcquireWithStatus(profile);
    if (initial.status === "NEVER") throw new ResourceUnavailableError(initial.reason);
    const release = initial.status === "OK" ? initial.release : await this.waitForAcquire(profile);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private waitForAcquire(profile: ComputeResourceProfile | undefined): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      const unsubscribe = this.onRelease(() => {
        const result = this.tryAcquireWithStatus(profile);
        if (result.status === "OK") {
          unsubscribe();
          resolve(result.release);
        } else if (result.status === "NEVER") {
          unsubscribe();
          reject(new ResourceUnavailableError(result.reason));
        }
      });
    });
  }

  private checkKeyAdmission(
    key: string,
    exclusive: boolean,
  ): { readonly status: ResourceAllocStatus; readonly reason?: string } {
    if (this.retired.has(key)) {
      return { status: "NEVER", reason: `resource_retired:${key}` };
    }
    const state = this.locks.get(key);
    if (!exclusive && this.maxReaders.has(key)) {
      const cap = this.maxReaders.get(key)!;
      if (cap <= 0) return { status: "NEVER", reason: `resource_capacity_zero:${key}` };
      if ((state?.readers ?? 0) >= cap) {
        return { status: "LATER", reason: `resource_reader_cap:${key}` };
      }
    }
    if (state && (state.writer || exclusive)) {
      return { status: "LATER", reason: `resource_busy:${key}` };
    }
    return { status: "OK" };
  }

  private release(keys: ReadonlyMap<string, boolean>, snapshotOwner?: object): void {
    if (snapshotOwner) this.snapshotOwners.delete(snapshotOwner);
    for (const [key, exclusive] of keys) {
      const state = this.locks.get(key)!;
      if (exclusive) state.writer = false;
      else state.readers -= 1;
      if (!state.writer && state.readers === 0) this.locks.delete(key);
    }
    if (snapshotOwner || keys.size > 0) this.notifyListeners();
  }

  private notifyListeners(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function resourceKeys(profile: ComputeResourceProfile | undefined): Map<string, boolean> {
  const keys = new Map<string, boolean>();
  for (const key of profile?.reads ?? []) keys.set(key, false);
  for (const key of profile?.writes ?? []) keys.set(key, true);
  for (const key of profile?.exclusive ?? []) keys.set(key, true);
  return keys;
}
