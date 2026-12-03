import type {
  InformationOutputReceipt,
  InformationSource,
  InformationView,
  PreparedInformationOutput,
} from "./information-view.ts";
import { composeFrame } from "./layout-engine.ts";
import { emitText, formatRowText } from "./emitters/text/index.ts";
import type { LayoutBudget, SurfaceRow } from "./surface-frame.ts";

export type InformationOutputOptions = Pick<LayoutBudget, "format" | "maxCharacters">;

function legacyRow(view: InformationView): SurfaceRow {
  return {
    kind: "text_block",
    purpose: view.purpose ?? "material",
    source: view.source,
    preview: view.preview,
    requiredLabels: view.requiredLabels,
    automaticRecall: view.automaticRecall,
    payload: { text: view.body, ...(view.purpose === undefined ? { implicitPurpose: true } : {}) },
  };
}

export function informationView(row: SurfaceRow, body = formatRowText(row)): InformationView {
  return copyView({
    ...(row.kind === "text_block" && row.payload.implicitPurpose ? {} : { purpose: row.purpose }),
    source: row.source,
    requiredLabels: row.requiredLabels,
    preview: row.preview,
    automaticRecall: row.automaticRecall,
    body,
  });
}

/** Compatibility for callers that still assemble body-based views. */
export function prepareInformationOutput(
  views: readonly (InformationView | SurfaceRow)[],
  options: InformationOutputOptions = {},
): PreparedInformationOutput {
  const rows = views.map((view) =>
    "kind" in view ? structuredClone(view) : legacyRow(copyView(view)),
  );
  const frame = composeFrame(rows, options);
  let snapshot: readonly InformationView[] | undefined;
  let omitted: readonly InformationView[] | undefined;
  return Object.freeze({
    text: emitText(frame),
    get views() {
      return (snapshot ??= Object.freeze(rows.map((row) => informationView(row))));
    },
    get included() {
      return frame.included;
    },
    get omitted() {
      return (omitted ??= Object.freeze(frame.omitted.map((row) => informationView(row))));
    },
  });
}

/** A host reports the exact prepared fragment, not arbitrary surrounding text.
 * Clipping/rewriting has no verifiable source association and confirms nothing.
 * This receipt is not authentication, acceptance, or a disclosure-ledger write.
 */
export function confirmInformationOutput(
  output: PreparedInformationOutput,
  confirmation: { sessionId: string; text: string },
): InformationOutputReceipt {
  const matches = confirmation.sessionId.trim().length > 0 && confirmation.text === output.text;
  const entries = matches
    ? output.included.filter(
        (entry) =>
          (entry.source.kind !== "ag" && entry.source.kind !== "workspace") ||
          entry.source.sessionId === confirmation.sessionId,
      )
    : [];
  return Object.freeze({
    sessionId: confirmation.sessionId,
    entries: Object.freeze(entries),
  });
}

function copySource(source: InformationSource): InformationSource {
  switch (source.kind) {
    case "ag":
      return Object.freeze({
        kind: source.kind,
        sessionId: source.sessionId,
        taskFrameId: source.taskFrameId,
        itemId: source.itemId,
      });
    case "board":
      return Object.freeze({
        kind: source.kind,
        taskId: source.taskId,
        entryId: source.entryId,
      });
    case "memory":
      return Object.freeze({
        kind: source.kind,
        memoryId: source.memoryId,
        activeGraphId: source.activeGraphId,
      });
    case "workspace":
      return Object.freeze({
        kind: source.kind,
        sessionId: source.sessionId,
        generatedAt: source.generatedAt,
      });
    case "event":
      return Object.freeze({
        kind: source.kind,
        eventId: source.eventId,
        revision: source.revision,
        part: source.part,
      });
    case "agent":
      return Object.freeze({
        kind: source.kind,
        agentId: source.agentId,
        ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      });
    default:
      throw new RangeError("Unsupported information source");
  }
}

function copyView(view: InformationView): InformationView {
  return Object.freeze({
    body: view.body,
    ...(view.purpose ? { purpose: view.purpose } : {}),
    source: view.source ? copySource(view.source) : undefined,
    requiredLabels: view.requiredLabels ? Object.freeze([...view.requiredLabels]) : undefined,
    preview: view.preview,
    ...(view.automaticRecall !== undefined ? { automaticRecall: view.automaticRecall } : {}),
  });
}
