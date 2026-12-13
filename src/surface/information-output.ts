import type {
  InformationOutputReceipt,
  InformationSource,
  InformationView,
  PreparedInformationOutput,
} from "./information-view.ts";
import { composeFrame, snapshotSurfaceRow } from "./layout-engine.ts";
import { emitText, formatRowLabels, formatRowText } from "./emitters/text/index.ts";
import type { LayoutBudget, SurfaceRow } from "./surface-frame.ts";

export interface PreparedSurfaceOutput extends PreparedInformationOutput {
  /** Unpacked rows for local hosts composing a larger frame. */
  readonly projectedRows: readonly SurfaceRow[];
}

export type InformationOutputOptions = Pick<
  LayoutBudget,
  "format" | "maxCharacters" | "searchBodyOnly" | "query" | "previewCodePoints"
>;

function legacyRow(view: InformationView): SurfaceRow {
  return {
    kind: "text_block",
    purpose: view.purpose ?? "material",
    source: view.source,
    preview: view.preview,
    requiredLabels: view.requiredLabels,
    automaticRecall: view.automaticRecall,
    implicitPurpose: view.purpose === undefined ? true : undefined,
    payload: { text: view.body },
  };
}

export function informationView(row: SurfaceRow): InformationView {
  return copyView({
    ...(row.implicitPurpose ? {} : { purpose: row.purpose }),
    source: row.source,
    requiredLabels: formatRowLabels(row),
    preview: row.preview,
    automaticRecall: row.automaticRecall,
    body: formatRowText(row),
  });
}

/** Compatibility for callers that still assemble body-based views. */
export function prepareInformationOutput(
  views: readonly (InformationView | SurfaceRow)[],
  options: InformationOutputOptions = {},
): PreparedSurfaceOutput {
  const rows = Object.freeze(
    views.map((view) => snapshotSurfaceRow("kind" in view ? view : legacyRow(copyView(view)))),
  );
  const frame = composeFrame(rows, options);
  let snapshot: readonly InformationView[] | undefined;
  let omitted: readonly InformationView[] | undefined;
  const output: PreparedSurfaceOutput = {
    get projectedRows() {
      return rows;
    },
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
  };
  // Keep the RPC wire shape. Hosts sharing this local preparation can compose
  // the projected rows directly instead of materializing compatibility bodies.
  Object.defineProperty(output, "projectedRows", { enumerable: false });
  return Object.freeze(output);
}

export function prepareContextSurface(
  views: readonly (InformationView | SurfaceRow)[],
  options: Omit<InformationOutputOptions, "format"> = {},
): PreparedSurfaceOutput {
  return prepareInformationOutput(views, {
    searchBodyOnly: true,
    ...options,
    format: "context",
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
