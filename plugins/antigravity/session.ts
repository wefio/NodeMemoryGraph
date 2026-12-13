import type { McpSessionBinding } from "../../src/adapters/mcp-tools.ts";

export interface AntigravityBinding extends McpSessionBinding {
  nativeId?: string;
  turnId?: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

export function antigravityUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error("Invalid Antigravity conversation identifier");
  }
  return value.toLowerCase();
}

export function antigravitySafeId(value: unknown, label = "identifier"): string {
  if (typeof value !== "string" || !SAFE_ID_PATTERN.test(value)) {
    throw new Error(`Invalid Antigravity ${label}`);
  }
  return value;
}

function boundNative(nativeId: string, turnId?: string): AntigravityBinding {
  const sessionId = `antigravity-${nativeId}`;
  return { nativeId, turnId, sessionId, agentId: sessionId };
}

function candidateNativeId(metadata: Record<string, unknown> | undefined): unknown {
  if (!metadata) return undefined;
  return (
    metadata.conversationId ??
    metadata.sessionId ??
    metadata["x-antigravity-conversation-id"] ??
    metadata["x-antigravity-session-id"]
  );
}

/** Resolve Antigravity MCP request identity from host metadata, env, or fallback. */
export function antigravityMcpBinding(
  metadata: Record<string, unknown> | undefined,
  fallbackSessionId: string,
): AntigravityBinding {
  const candidate = candidateNativeId(metadata);
  if (typeof candidate === "string" && UUID_PATTERN.test(candidate)) {
    return boundNative(candidate.toLowerCase());
  }
  const envSession = process.env.NMG_SESSION_ID?.trim();
  if (envSession && SAFE_ID_PATTERN.test(envSession)) {
    const agentId = process.env.NMG_AGENT_ID?.trim();
    return {
      sessionId: envSession,
      agentId: agentId && SAFE_ID_PATTERN.test(agentId) ? agentId : envSession,
    };
  }
  return { sessionId: fallbackSessionId, agentId: fallbackSessionId };
}

export function antigravityHookBinding(payload: Record<string, unknown>): AntigravityBinding {
  const nativeId = antigravityUuid(payload.conversationId);
  const turnId =
    payload.turnId === undefined ? undefined : antigravitySafeId(payload.turnId, "turn identifier");
  return boundNative(nativeId, turnId);
}
