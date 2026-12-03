import type { InformationPurpose, InformationView } from "../../surface/information-view.ts";
import type { SessionActiveGraphSnapshot } from "../../engine/session-active-graph.ts";
import type { ReasoningCheckpoint } from "../../lab/reasoning-workspace.ts";
import { projectSessionActiveGraphRows } from "../../surface/renderers/state.ts";
import { informationView } from "../../surface/information-output.ts";
import { textRow } from "../../surface/layout-engine.ts";
import type { SurfaceRow } from "../../surface/surface-frame.ts";
import { prepareWorkingStateInput } from "./working-state-input.ts";

/** Raw owner results, not parsed tool text. The existing projection keeps
 * admission/labels; only automatic continuity requests the owner turn window.
 */
export function contextStateRows(
  snapshot: SessionActiveGraphSnapshot | null,
  sessionId: string,
): readonly SurfaceRow[] {
  if (!snapshot) return [];
  if (snapshot.sessionId !== sessionId) throw new Error("Foreign AG context snapshot");
  if (!Number.isSafeInteger(snapshot.disclosureTurn) || snapshot.disclosureTurn < 0) {
    throw new Error("Invalid AG context turn");
  }
  const currentState = prepareWorkingStateInput(snapshot);
  return projectSessionActiveGraphRows(snapshot, {
    contextTurn: snapshot.disclosureTurn,
  }).filter((view) => view.purpose !== "state" || currentState !== null);
}

export function contextStateViews(
  snapshot: SessionActiveGraphSnapshot | null,
  sessionId: string,
): readonly InformationView[] {
  return contextStateRows(snapshot, sessionId).map((row) => informationView(row));
}

/** A checkpoint is a self-contained owner projection. Its preview/scratchpad
 * nature cannot become exact evidence through grouping or confirmation.
 */
export function checkpointInformationRows(
  checkpoint: ReasoningCheckpoint | null,
  sessionId: string,
): SurfaceRow[] {
  if (!checkpoint) return [];
  if (checkpoint.sessionId !== sessionId) throw new Error("Foreign reasoning checkpoint");
  return [
    {
      ...textRow("reasoning", checkpoint.text),
      source: {
        kind: "workspace",
        sessionId,
        generatedAt: checkpoint.generatedAt,
      },
      requiredLabels: ["[temporary]", "[scratchpad preview; not verified fact]"],
      preview: true,
    },
  ];
}

export function checkpointInformationViews(
  checkpoint: ReasoningCheckpoint | null,
  sessionId: string,
): InformationView[] {
  return checkpointInformationRows(checkpoint, sessionId).map((row) => informationView(row));
}

/** Each generated control/diagnostic item stays independent; it has no fact
 * source or write authority merely because it appears in the same message.
 */
export function contextNoticeRows(
  text: string,
  purpose: InformationPurpose = "guidance",
): SurfaceRow[] {
  return text ? [textRow(purpose, text)] : [];
}

export function contextNotice(
  body: string,
  purpose: InformationPurpose = "guidance",
): InformationView[] {
  return body ? [{ purpose, body }] : [];
}

/** Explicit history access is not an instruction to stage working context. */
export function contextBoardEntries<T extends { status?: string }>(
  entries: readonly T[],
  historyRead: boolean,
): T[] {
  return historyRead ? [] : entries.filter((entry) => entry.status === "open");
}
