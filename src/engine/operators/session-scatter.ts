import type { MemoryMarker } from "../types.ts";

/**
 * Zero-cost session-level `scatter_max` feedback over already-computed `prefixAnchor` scores.
 *
 * When a candidate pool spans at least two distinct sessions, lifts weaker turns in a
 * session toward that session's strongest anchor (`weight * max(0, sessionMax - anchor)`).
 * Returns `undefined` with zero effect on single-session stores.
 */

export const SESSION_SCATTER_WEIGHT = 0.25;

export interface SessionScatterCandidate {
  readonly sessionId?: string | null;
  readonly markers?: readonly MemoryMarker[];
}

function candidateSessionKey(candidate: SessionScatterCandidate | undefined): string | null {
  if (!candidate) return null;
  if (candidate.sessionId) return candidate.sessionId;
  const marker = candidate.markers?.find((m) => m.kind === "aml_session");
  const sid = marker?.attributes?.session_id;
  return typeof sid === "string" && sid ? sid : null;
}

export function computeSessionScatter(
  candidates: readonly SessionScatterCandidate[],
  anchors: Float64Array,
  weight = SESSION_SCATTER_WEIGHT,
): Float64Array | undefined {
  const n = candidates.length;
  if (!(weight > 0) || n < 2 || anchors.length !== n) return undefined;

  const sessionIds = new Array<string | null>(n);
  const maxBySession = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const sid = candidateSessionKey(candidates[i]);
    sessionIds[i] = sid;
    if (!sid) continue;
    const value = anchors[i]!;
    const prev = maxBySession.get(sid);
    if (prev === undefined || value > prev) maxBySession.set(sid, value);
  }
  if (maxBySession.size < 2) return undefined;

  const boost = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const sid = sessionIds[i];
    if (!sid) continue;
    const gap = maxBySession.get(sid)! - anchors[i]!;
    if (gap > 0) boost[i] = weight * gap;
  }
  return boost;
}
