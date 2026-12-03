import type { InformationPurpose } from "../../information-view.ts";
import type { ComposedFrame, SelectedSurfaceRow, SurfaceRow } from "../../surface-frame.ts";
import { evidenceRecordText, rememberAckText } from "./evidence.ts";
import { boardEntryLabels } from "./state.ts";
import { associativeCueText, searchCandidateText, tesseraText, userProfileText } from "./search.ts";

const FORMATTERS: {
  [K in SurfaceRow["kind"]]: (row: Extract<SurfaceRow, { kind: K }>) => string;
} = {
  search_candidate: searchCandidateText,
  associative_cue: associativeCueText,
  tessera: tesseraText,
  user_profile: userProfileText,
  evidence_record: evidenceRecordText,
  remember_ack: rememberAckText,
  board_entry: ({ payload }) => payload.content,
  ag_item: ({ payload }) => payload.statement,
  text_block: ({ payload }) => payload.text,
};

export function formatRowText<K extends SurfaceRow["kind"]>(
  row: Extract<SurfaceRow, { kind: K }>,
): string {
  return FORMATTERS[row.kind as K](row);
}

export function formatRowLabels(row: SurfaceRow): readonly string[] | undefined {
  if (row.kind !== "board_entry") return row.requiredLabels;
  return [
    ...(row.requiredLabels ?? []),
    boardEntryLabels(row.payload, row.channelContext),
    ...(row.preview ? ["[preview]"] : []),
  ];
}

const PURPOSE_ENVELOPES: Record<InformationPurpose, readonly [string, string]> = {
  state: ["<nmg_state>", "</nmg_state>"],
  material: ["<nmg_material>", "</nmg_material>"],
  reasoning: ["<nmg_reasoning>", "</nmg_reasoning>"],
  guidance: ["<nmg_guidance>", "</nmg_guidance>"],
  diagnostic: ["<nmg_diagnostics>", "</nmg_diagnostics>"],
};

export const OUTPUT_PURPOSES = Object.keys(PURPOSE_ENVELOPES) as InformationPurpose[];

export function contextEnvelope(
  purpose: InformationPurpose,
  allAg: boolean,
): readonly [string, string] {
  if (!Object.hasOwn(PURPOSE_ENVELOPES, purpose))
    throw new RangeError("Unsupported information purpose");
  if (purpose === "state" && allAg) {
    return ['<nmg_state space="ag">\n<nmg_working_state>', "</nmg_working_state>\n</nmg_state>"];
  }
  return PURPOSE_ENVELOPES[purpose];
}

function renderGroup(rows: readonly SelectedSurfaceRow[]): string {
  const sections = new Set<string>();
  return rows
    .map(({ row: { section }, renderedText }) => {
      if (!section || sections.has(section)) return renderedText;
      sections.add(section);
      return `${section}\n${renderedText}`;
    })
    .join("\n");
}

export function emitText(frame: ComposedFrame): string {
  const { rows, omissionNotice } = frame;
  if (frame.format === "flat")
    return [renderGroup(rows), omissionNotice].filter(Boolean).join("\n");
  const groups = OUTPUT_PURPOSES.flatMap((purpose) => {
    const items = rows.filter(({ row }) => row.purpose === purpose);
    if (!items.length) return [];
    const [open, close] = contextEnvelope(
      purpose,
      items.every(({ row }) => row.source?.kind === "ag"),
    );
    return [`${open}\n${renderGroup(items)}\n${close}`];
  });
  return [...groups, omissionNotice].filter(Boolean).join("\n\n");
}
