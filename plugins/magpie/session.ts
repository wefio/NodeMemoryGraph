import { SessionHandles, type SealedSessionBinding } from "../../src/adapters/session-handles.ts";

export interface MagpieIdentity {
  origin?: string;
  agent?: string;
  session?: string;
  cwd?: string;
  kind?: string;
}

export type MagpieBinding = SealedSessionBinding;

/** Sealed, time-limited handles cross Magpie's sessionless tool transport. */
export class MagpieSessions {
  private readonly handles: SessionHandles;

  constructor(dataDirectory: string) {
    this.handles = new SessionHandles(dataDirectory, {
      namespace: "magpie",
      prefix: "magpie",
      purpose: "nmg-magpie-handle-v1",
    });
  }

  async admit(identity: MagpieIdentity): Promise<MagpieBinding | null> {
    if (!["local", "magpie-key"].includes(identity.origin ?? "")) return null;
    if (!identity.agent?.trim() || !identity.session?.trim() || identity.kind === "subagent")
      return null;
    return this.handles.derive([identity.agent, identity.session], identity.cwd);
  }

  open(): Promise<MagpieBinding> {
    return this.handles.open();
  }

  resolve(handle: unknown): Promise<MagpieBinding> {
    return this.handles.resolve(handle);
  }
}
