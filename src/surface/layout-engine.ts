import { focusedPreview, previewLimit } from "./search-preview.ts";
import { createHash } from "node:crypto";
import {
  DEFAULT_CONTEXT_OUTPUT_CHARACTERS,
  DEFAULT_INFORMATION_OUTPUT_CHARACTERS,
  type AutomaticRecallEconomyLimit,
  type InformationOutputEntry,
  type InformationPurpose,
  type InformationSource,
} from "./information-view.ts";
import {
  contextEnvelope,
  formatRowLabels,
  formatRowText,
  OUTPUT_PURPOSES,
} from "./emitters/text/index.ts";
import { lengthAwarePriorities } from "../engine/operators/response-readout.ts";
import { sentenceAlignedPreview } from "../providers/text-chunking.ts";
import type {
  ComposedFrame,
  LayoutBudget,
  SelectedSurfaceRow,
  SurfaceRow,
  SurfaceRowDensity,
  SurfaceRowTier,
  SurfaceTextRow,
} from "./surface-frame.ts";

interface MeasuredRow extends SelectedSurfaceRow {
  readonly original: SurfaceRow;
  readonly body: string;
  readonly bodyLength: number;
  readonly fingerprintText?: string;
  readonly recallHeader?: boolean;
}

const SELECTION_PRIORITY: Record<InformationPurpose, number> = {
  state: 0,
  reasoning: 1,
  diagnostic: 2,
  material: 3,
  guidance: 4,
};

const TIER_PRIORITY: Record<SurfaceRowTier, number> = {
  chrome: 0,
  primary: 1,
  neighbor: 2,
  bookmark: 3,
  cue: 4,
};

export function textRow(
  purpose: InformationPurpose,
  text: string,
  tier?: SurfaceRowTier,
): SurfaceTextRow {
  return { kind: "text_block", purpose, tier, payload: { text } };
}

export function composeFrame(
  input: readonly SurfaceRow[],
  budget: LayoutBudget = {},
): ComposedFrame {
  const format = budget.format ?? "flat";
  if (format !== "flat" && format !== "context") throw new RangeError("Unsupported output format");
  const defaultBudget =
    format === "flat" ? DEFAULT_INFORMATION_OUTPUT_CHARACTERS : DEFAULT_CONTEXT_OUTPUT_CHARACTERS;
  const maximum =
    budget.maxCharacters === null ? Infinity : (budget.maxCharacters ?? defaultBudget);
  if (budget.maxCharacters != null && (!Number.isSafeInteger(maximum) || maximum < 0)) {
    throw new RangeError("Information output budget must be a nonnegative safe integer");
  }
  const snapshot = input.map(snapshotSurfaceRow);
  const order = new Map(snapshot.map((row, index) => [row, index]));
  const ordered = [...snapshot].sort(
    (a, b) =>
      selectionPriority(a, format, budget.searchDensity?.protectedPrefix) -
        selectionPriority(b, format, budget.searchDensity?.protectedPrefix) ||
      compareCandidateRank(a, b),
  );
  const candidates = measureRows(ordered, budget);
  orderSearchDensity(candidates, budget.searchDensity, budget.searchBodyOnly);
  const size = new OutputSize(format, budget.maxMemoryRows, budget.searchBodyOnly);
  const reserve = reservedCueCharacters(candidates, maximum, budget.cueReserve);
  const regular = candidates.filter(({ row }) => !row.completePageOnly);
  const { rows, omitted, duplicates } = selectRows(regular, size, maximum, budget, reserve);
  const omissionNotice = appendOmissionNotice(
    rows,
    omitted,
    size,
    budget.searchBodyOnly ? Infinity : maximum,
    format,
    reserve > 0,
  );
  appendCompletePageRows(
    candidates,
    rows,
    omitted,
    size,
    budget.searchBodyOnly ? Infinity : maximum,
  );
  completeShortestPreviewGaps(rows, size, maximum, budget);
  orderForEmission(rows, order, format);
  const selected = Object.freeze(
    rows.map(({ row, density, renderedText }) => Object.freeze({ row, density, renderedText })),
  );
  let included: readonly InformationOutputEntry[] | undefined;
  return Object.freeze({
    format,
    rows: selected,
    omitted: Object.freeze([...omitted, ...duplicates]),
    omissionNotice,
    get included() {
      return (included ??= Object.freeze(rows.flatMap(outputEntry)));
    },
  });
}

function orderSearchDensity(
  rows: MeasuredRow[],
  density: LayoutBudget["searchDensity"],
  bodyOnly = false,
) {
  if (density === undefined || density.exponent <= 0) return;
  const primary = rows.filter(
    ({ row }) =>
      row.kind === "search_candidate" &&
      row.tier === "primary" &&
      (row.selectionRank ?? 0) >= (density.protectedPrefix ?? 0),
  );
  const values = primary.map(({ row }) => {
    return row.kind === "search_candidate" ? (density.scores.get(row.payload.id) ?? 0) : 0;
  });
  const priorities = lengthAwarePriorities(
    values,
    primary.map(({ bodyLength, renderedText }) => (bodyOnly ? bodyLength : renderedText.length)),
    density.exponent,
  );
  const priorityByRow = new Map(primary.map((row, index) => [row, priorities[index]!]));
  const preferred = [...primary].sort((a, b) => priorityByRow.get(b)! - priorityByRow.get(a)!);
  let index = 0;
  for (const [i, row] of rows.entries()) if (priorityByRow.has(row)) rows[i] = preferred[index++]!;
}

function selectionPriority(
  row: SurfaceRow,
  format: ComposedFrame["format"],
  protectedPrefix = 0,
): number {
  const reserved =
    row.kind === "search_candidate" && (row.selectionRank ?? Infinity) < protectedPrefix;
  const tier = reserved
    ? TIER_PRIORITY.primary
    : row.tier === undefined
      ? 0
      : TIER_PRIORITY[row.tier];
  return (format === "context" ? SELECTION_PRIORITY[row.purpose] * 5 : 0) + tier;
}

function compareCandidateRank(a: SurfaceRow, b: SurfaceRow): number {
  if (a.kind !== "search_candidate" || b.kind !== "search_candidate") return 0;
  return (a.selectionRank ?? 0) - (b.selectionRank ?? 0);
}

function orderForEmission(
  rows: MeasuredRow[],
  order: Map<SurfaceRow, number>,
  format: ComposedFrame["format"],
): void {
  if (format === "flat") {
    rows.sort((a, b) => order.get(a.original)! - order.get(b.original)!);
    return;
  }
  rows.sort(
    (a, b) => OUTPUT_PURPOSES.indexOf(a.row.purpose) - OUTPUT_PURPOSES.indexOf(b.row.purpose),
  );
}

export function snapshotSurfaceRow(row: SurfaceRow): SurfaceRow {
  return freezeSnapshot(structuredClone(row));
}

function shouldCompleteShortestGaps(maximum: number, budget: LayoutBudget): boolean {
  if (!Number.isFinite(maximum) || budget.completeShortestGaps === false) return false;
  return (
    budget.completeShortestGaps === true ||
    (budget.adaptiveDowngrade === true && budget.previewCodePoints === undefined)
  );
}

function previewGapLength(current: MeasuredRow, expanded: MeasuredRow, bodyOnly: boolean): number {
  return bodyOnly
    ? expanded.bodyLength - current.bodyLength
    : expanded.renderedText.length - current.renderedText.length;
}

function completeShortestPreviewGaps(
  rows: MeasuredRow[],
  size: OutputSize,
  maximum: number,
  budget: LayoutBudget,
): void {
  if (!shouldCompleteShortestGaps(maximum, budget)) return;
  let remaining = maximum - size.length;
  if (remaining <= 0) return;
  const bodyOnly = Boolean(budget.searchBodyOnly);
  const expandBudget: LayoutBudget = { ...budget, previewCodePoints: 0 };
  const upgrades: Array<{ index: number; expanded: MeasuredRow; gap: number }> = [];
  for (let index = 0; index < rows.length; index++) {
    const current = rows[index]!;
    if (
      current.row.kind !== "search_candidate" ||
      current.original.kind !== "search_candidate" ||
      current.row.payload.preview === current.original.payload.preview
    ) {
      continue;
    }
    const expanded = measureRow(current.original, "full", expandBudget);
    const gap = previewGapLength(current, expanded, bodyOnly);
    if (gap > 0 && gap <= remaining) upgrades.push({ index, expanded, gap });
  }
  upgrades.sort((a, b) => a.gap - b.gap || a.index - b.index);
  for (const { index, expanded, gap } of upgrades) {
    if (gap > remaining) continue;
    const current = rows[index]!;
    size.update(current, -1);
    size.update(expanded, 1);
    rows[index] = expanded;
    remaining -= gap;
  }
}

function appendCompletePageRows(
  candidates: readonly MeasuredRow[],
  selected: MeasuredRow[],
  omitted: SurfaceRow[],
  size: OutputSize,
  maximum: number,
): void {
  for (const candidate of candidates) {
    if (!candidate.row.completePageOnly) continue;
    if (!omitted.length && tryAppend(candidate, size, maximum)) selected.push(candidate);
    else omitted.push(candidate.original);
  }
}

function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

function measureRows(rows: readonly SurfaceRow[], budget: LayoutBudget) {
  const identities = new Set<string>();
  const candidates: MeasuredRow[] = [];
  for (const row of rows) {
    // Validate flat rows too. Context uses the same purpose vocabulary.
    contextEnvelope(row.purpose, false);
    const measured = measureRow(row, "full", budget);
    if (!measured.renderedText) continue;
    const key = row.dedupKey === undefined ? fallbackDedupKey(measured) : undefined;
    if (key !== undefined && identities.has(key)) continue;
    if (key !== undefined) identities.add(key);
    candidates.push(measured);
  }
  return candidates;
}

function measureRow(
  original: SurfaceRow,
  density: SurfaceRowDensity,
  budget: LayoutBudget = {},
): MeasuredRow {
  const row = rowAtDensity(original, density, budget.previewCodePoints, budget.query);
  const body = formatRowText(row);
  const bodyLength = searchBodyLength(row);
  const renderedText = [...(formatRowLabels(row) ?? []), body].filter(Boolean).join(" ");
  return { row, original, body, bodyLength, density, renderedText };
}

export function rowAtDensity(
  row: SurfaceRow,
  density: SurfaceRowDensity,
  previewCodePoints?: number,
  query?: string,
): SurfaceRow {
  const limit = previewLimit(
    density,
    previewCodePoints,
    row.kind === "search_candidate" && row.payload.userProfile,
  );
  if (!limit) return row;
  if (row.kind === "search_candidate") {
    const preview = focusedPreview(row.payload.preview, limit, query);
    if (preview === row.payload.preview) return row;
    const payload = { ...row.payload, preview };
    delete payload.previewComplete;
    return Object.freeze({ ...row, payload: Object.freeze(payload) });
  }
  if (row.kind === "user_profile") {
    const statement = sentenceAlignedPreview(row.payload.statement, limit);
    return Object.freeze({ ...row, payload: Object.freeze({ ...row.payload, statement }) });
  }
  return row;
}

function fallbackDedupKey({ row, renderedText }: MeasuredRow): string | undefined {
  if (!row.source) return undefined;
  return JSON.stringify([
    sourceIdentity(row.source),
    Boolean(row.preview),
    ...fingerprintPurpose(row),
    renderedText,
  ]);
}

function fingerprintPurpose(row: SurfaceRow): readonly InformationPurpose[] {
  return row.implicitPurpose ? [] : [row.purpose];
}

function selectRows(
  candidates: readonly MeasuredRow[],
  size: OutputSize,
  maximum: number,
  budget: LayoutBudget,
  reserve: number,
) {
  const recall = budget.format === "context" ? candidates.filter(isAutomaticRecall) : [];
  const staged = new Set(recall);
  const rows: MeasuredRow[] = [];
  const omitted: SurfaceRow[] = [];
  const duplicates: SurfaceRow[] = [];
  const selectedKeys = new Set<string>();
  for (const candidate of candidates) {
    if (candidate === recall[0]) {
      const admitted = packAutomaticRecall(
        recall,
        size,
        maximum,
        candidates.length,
        Boolean(budget.searchBodyOnly),
      );
      rows.push(...admitted);
      const selected = new Set(admitted.map(({ original }) => original));
      omitted.push(
        ...recall.filter(({ original }) => !selected.has(original)).map(({ original }) => original),
      );
    }
    if (staged.has(candidate)) continue;
    const { dedupKey, tier } = candidate.row;
    if (dedupKey !== undefined && selectedKeys.has(dedupKey)) {
      duplicates.push(candidate.original);
      continue;
    }
    const ceiling = maximum - (tier === "cue" ? 0 : reserve);
    const fit = fitRow(candidate, size, ceiling, budget);
    if (fit) {
      rows.push(fit);
      if (dedupKey !== undefined) selectedKeys.add(dedupKey);
    } else omitted.push(candidate.original);
  }
  return { rows, omitted, duplicates };
}

function reservedCueCharacters(
  candidates: readonly MeasuredRow[],
  maximum: number,
  reserve = { minPageChars: 600, maxChars: 240, share: 0.18 },
): number {
  if (
    !Number.isFinite(maximum) ||
    maximum < reserve.minPageChars ||
    !candidates.some(({ row }) => row.tier === "cue")
  )
    return 0;
  return Math.min(reserve.maxChars, Math.floor(maximum * reserve.share));
}

function fitRow(
  full: MeasuredRow,
  size: OutputSize,
  ceiling: number,
  budget: LayoutBudget,
): MeasuredRow | undefined {
  if (tryAppend(full, size, ceiling)) return full;
  if (!budget.adaptiveDowngrade || !["search_candidate", "user_profile"].includes(full.row.kind))
    return undefined;
  const compact = measureRow(full.original, "compact", budget);
  return tryAppend(compact, size, ceiling) ? compact : undefined;
}

function appendOmissionNotice(
  rows: MeasuredRow[],
  omitted: SurfaceRow[],
  size: OutputSize,
  maximum: number,
  format: ComposedFrame["format"],
  reservedCues: boolean,
): string | undefined {
  if (!omitted.length) return undefined;
  for (;;) {
    const notice = `omitted=${omitted.length}`;
    const separator = rows.length === 0 ? 0 : format === "flat" ? 1 : 2;
    if (size.length + separator + notice.length <= maximum) return notice;
    const index =
      format === "flat"
        ? flatNoticeEviction(rows, reservedCues)
        : rows.findLastIndex(canEvictForNotice);
    if (index < 0) return undefined;
    const [removed] = rows.splice(index, 1);
    size.update(removed!, -1);
    omitted.unshift(removed!.original);
  }
}

function flatNoticeEviction(rows: readonly MeasuredRow[], reservedCues: boolean): number {
  if (reservedCues) {
    const index = rows.findLastIndex(({ row }) => row.tier !== "cue");
    if (index >= 0) return index;
  }
  return rows.length - 1;
}

function canEvictForNotice(row: MeasuredRow): boolean {
  return (
    row.row.purpose !== "state" &&
    row.row.purpose !== "diagnostic" &&
    row.row.source?.kind !== "workspace" &&
    !row.recallHeader &&
    !isAutomaticRecall(row)
  );
}

function outputEntry({
  row,
  renderedText,
  fingerprintText = renderedText,
}: MeasuredRow): InformationOutputEntry[] {
  if (!row.source) return [];
  const contentHash = createHash("sha256")
    .update(
      JSON.stringify([
        sourceIdentity(row.source),
        fingerprintText,
        Boolean(row.preview),
        ...fingerprintPurpose(row),
      ]),
    )
    .digest("hex");
  return [
    Object.freeze({
      source: row.source,
      contentHash,
      disclosure: row.preview ? "preview" : "full",
    }),
  ];
}

const RECALL_CHARACTER_STAGES = [1_500, 2_000, 2_500, 3_000, 4_000, 5_000, 6_000, 8_000, 12_000];
const RECALL_CHARACTERS_PER_SLOT = 125;
const MIN_RECALL_SLOTS = 20;
const MAX_RECALL_SLOTS = 48;
const RECALL_RANK_DAMPING = 40;
const RECALL_LENGTH_FLOOR = 400;
const RECALL_LENGTH_EXPONENT = 0.5;
const ECONOMY_RECALL_LIMITS = new Set<AutomaticRecallEconomyLimit>([3, 5, 10]);

function isAutomaticRecall(row: MeasuredRow): boolean {
  const { row: surface } = row;
  return (
    (surface.automaticRecall === "full" ||
      ECONOMY_RECALL_LIMITS.has(surface.automaticRecall as AutomaticRecallEconomyLimit)) &&
    surface.purpose === "material" &&
    surface.source?.kind === "memory" &&
    surface.preview === true
  );
}

function tryAppend(row: MeasuredRow, size: OutputSize, ceiling: number): boolean {
  size.update(row, 1);
  if (size.fits(ceiling)) return true;
  size.update(row, -1);
  return false;
}

function packAutomaticRecall(
  recall: readonly MeasuredRow[],
  size: OutputSize,
  maximum: number,
  rowCount: number,
  bodyOnly = false,
): MeasuredRow[] {
  const used = size.length;
  const stages = automaticRecallStages(recall, maximum - used);
  const group = compactRecallGroup(recall);
  const fullMode = !recall.some(({ row }) => typeof row.automaticRecall === "number");
  const selected: MeasuredRow[] = [];
  const remaining = new Set(orderRecallCandidates(group.rows, fullMode, bodyOnly));
  if (group.header) size.update(group.header, 1);
  // The notice can always fit after a successful admission without removing its source row.
  const noticeRoom = bodyOnly ? 0 : `\n\nomitted=${rowCount}`.length;
  for (const { characters, slots } of stages) {
    for (const row of remaining) {
      if (selected.length >= slots) break;
      if (!tryAppend(row, size, used + characters - noticeRoom)) continue;
      selected.push(row);
      remaining.delete(row);
    }
  }
  if (group.header) {
    if (selected.length > 0) return [group.header, ...selected];
    size.update(group.header, -1);
  }
  return selected;
}

/** Guard short records (<=400 UTF-16 units) from length distortion while letting
 * concise high-rank records outcompete oversized full statements under budget. */
function orderRecallCandidates(
  rows: readonly MeasuredRow[],
  fullMode: boolean,
  bodyOnly = false,
): MeasuredRow[] {
  if (!fullMode) return [...rows];
  return rows
    .map((row, rank) => ({
      row,
      rank,
      score:
        RECALL_RANK_DAMPING /
        (RECALL_RANK_DAMPING + rank) /
        Math.pow(
          Math.max(bodyOnly ? row.bodyLength : row.renderedText.length, RECALL_LENGTH_FLOOR),
          RECALL_LENGTH_EXPONENT,
        ),
    }))
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .map(({ row }) => row);
}

/** Keep per-record source labels for typed rows and receipts, and show their common text once. */
function compactRecallGroup(recall: readonly MeasuredRow[]): {
  rows: readonly MeasuredRow[];
  header?: MeasuredRow;
} {
  const labelText = recall[0]?.row.requiredLabels?.filter(Boolean).join(" ");
  if (!labelText || !recall.every(isCompactRecallWithLabels(labelText))) return { rows: recall };
  return {
    header: { ...measureRow(textRow("material", labelText), "full"), recallHeader: true },
    rows: recall.map((row) => ({
      ...row,
      renderedText: row.body,
      fingerprintText: row.renderedText,
    })),
  };
}

function isCompactRecallWithLabels(labelText: string) {
  return ({ row, body }: MeasuredRow) =>
    typeof row.automaticRecall === "number" &&
    Boolean(body) &&
    row.requiredLabels?.filter(Boolean).join(" ") === labelText;
}

function automaticRecallStages(
  recall: readonly MeasuredRow[],
  available: number,
): { characters: number; slots: number }[] {
  const economy = recall
    .map(({ row }) => row.automaticRecall)
    .filter((limit): limit is AutomaticRecallEconomyLimit => typeof limit === "number");
  if (economy.length) {
    return [{ characters: available, slots: Math.min(...economy) }];
  }
  return RECALL_CHARACTER_STAGES.filter((stage) => stage < available)
    .concat(available)
    .map((characters) => ({
      characters,
      slots: Math.min(
        MAX_RECALL_SLOTS,
        Math.max(MIN_RECALL_SLOTS, Math.floor(characters / RECALL_CHARACTERS_PER_SLOT)),
      ),
    }));
}

function searchBodyLength(row: SurfaceRow) {
  switch (row.kind) {
    case "search_candidate":
      return row.payload.preview.length;
    case "associative_cue":
      return row.payload.cue.length;
    case "user_profile":
      return row.payload.statement.length;
    case "text_block":
      return row.tier === "chrome" ? 0 : row.payload.text.length;
    default:
      return formatRowText(row).length;
  }
}

/** Counts the same UTF-16 units as renderRows without rebuilding admitted text.
 * State wrappers can shrink when a non-AG item enters, so rejected additions
 * must restore both counts, not just subtract the candidate body length.
 */
class OutputSize {
  private count = 0;
  private memories = 0;
  private characters = 0;
  private readonly groups = new Map<
    InformationPurpose,
    { count: number; characters: number; nonAg: number }
  >();
  private readonly format: "flat" | "context";
  private readonly maxMemoryRows: number;
  private readonly sections = new Map<string, number>();

  private readonly bodyOnly: boolean;
  constructor(format: "flat" | "context", maxMemoryRows = Infinity, bodyOnly = false) {
    this.bodyOnly = bodyOnly;
    this.format = format;
    this.maxMemoryRows = maxMemoryRows;
  }

  update(row: MeasuredRow, direction: 1 | -1): void {
    const characters = this.bodyOnly
      ? direction * row.bodyLength
      : direction * row.renderedText.length + this.headingDelta(row.row, direction);
    this.count += direction;
    this.memories += direction * Number(row.row.source?.kind === "memory");
    this.characters += characters;
    if (this.format === "flat") return;
    const purpose = row.row.purpose;
    const group = this.groups.get(purpose) ?? { count: 0, characters: 0, nonAg: 0 };
    group.count += direction;
    group.characters += characters;
    group.nonAg += direction * Number(row.row.source?.kind !== "ag");
    this.groups.set(purpose, group);
  }

  fits(ceiling: number): boolean {
    return this.length <= ceiling && this.memories <= this.maxMemoryRows;
  }

  private headingDelta(row: SurfaceRow, direction: 1 | -1): number {
    if (!row.section) return 0;
    const key = this.format === "flat" ? row.section : JSON.stringify([row.purpose, row.section]);
    const before = this.sections.get(key) ?? 0;
    const after = before + direction;
    this.sections.set(key, after);
    return (Number(after > 0) - Number(before > 0)) * (row.section.length + 1);
  }

  get length(): number {
    if (this.bodyOnly) return this.characters;
    if (this.format === "flat") return this.characters + Math.max(0, this.count - 1);
    let total = 0;
    let groupCount = 0;
    for (const [purpose, group] of this.groups) {
      if (group.count === 0) continue;
      const [open, close] = contextEnvelope(purpose, group.nonAg === 0);
      total += open.length + close.length + group.characters + group.count + 1;
      groupCount++;
    }
    return total + Math.max(0, groupCount - 1) * 2;
  }
}

function sourceIdentity(source: InformationSource): string {
  switch (source.kind) {
    case "ag":
      return JSON.stringify([source.kind, source.sessionId, source.taskFrameId, source.itemId]);
    case "board":
      return JSON.stringify([source.kind, source.taskId, source.entryId]);
    case "memory":
      return JSON.stringify([source.kind, source.memoryId, source.activeGraphId ?? null]);
    case "workspace":
      return JSON.stringify([source.kind, source.sessionId, source.generatedAt]);
    case "event":
      return JSON.stringify([source.kind, source.eventId, source.revision, source.part]);
    case "agent":
      return source.sessionId
        ? JSON.stringify([source.kind, source.agentId, source.sessionId])
        : JSON.stringify([source.kind, source.agentId]);
  }
}
