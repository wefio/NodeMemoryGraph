import type { SessionActiveGraphItemKind } from "../engine/session-active-graph.ts";
import type { EvidenceRowPayload, RememberAckPayload } from "./evidence-projection.ts";
import type { TesseraHit, UserProfileEntry } from "../engine/types.ts";
import type {
  AutomaticRecallEconomyLimit,
  InformationOutputEntry,
  InformationPurpose,
  InformationSource,
} from "./information-view.ts";
import type { CompactAssociativeCue, CompactSearchCandidate } from "./search-projection.ts";

export type SurfaceRowDensity = "full" | "compact";
export type SurfaceRowTier = "chrome" | "primary" | "neighbor" | "bookmark" | "cue";

export interface SurfaceRowBase<K extends string, P> {
  readonly kind: K;
  readonly purpose: InformationPurpose;
  readonly source?: InformationSource;
  readonly tier?: SurfaceRowTier;
  readonly dedupKey?: string;
  readonly requiredLabels?: readonly string[];
  /** Compatibility for sources with the historical default material purpose. */
  readonly implicitPurpose?: true;
  /** Transport cursor. Emit only when the rest of the page is complete. */
  readonly completePageOnly?: true;
  readonly preview?: boolean;
  readonly automaticRecall?: AutomaticRecallEconomyLimit | "full";
  /** A heading shared by admitted rows in this section. */
  readonly section?: string;
  readonly payload: Readonly<P>;
}

export type SearchCandidateRow = SurfaceRowBase<
  "search_candidate",
  CompactSearchCandidate & { refKey?: string; timeLabel?: string }
> & {
  /** Relevance order when the host presents admitted search results chronologically. */
  readonly selectionRank?: number;
  readonly economy?: boolean;
  readonly inlineEvent?: boolean;
  readonly includeRelativeScore?: boolean;
  readonly includeReferenceKey?: boolean;
};

export interface BoardEntryPayload {
  id?: string;
  taskId: string;
  entryKind?: string;
  status?: string;
  agentId?: string;
  content: string;
  to?: string | null;
  serialState?: string | null;
  claimedBy?: string | null;
  ackedBy?: readonly string[];
  ackCount?: number;
  deliveredBy?: string | null;
  deliverableDigest?: string | null;
  verdict?: string | null;
  judgedBy?: string | null;
  eventId?: string;
  eventRevision?: number;
  eventNotice?: boolean;
  notificationSourceId?: string;
  notificationChannelId?: string;
  notificationOrigin?: boolean;
  invitation?: boolean;
}

export type SurfaceTextRow = SurfaceRowBase<"text_block", { text: string }>;

export type SurfaceRow =
  | SearchCandidateRow
  | SurfaceRowBase<"associative_cue", CompactAssociativeCue & { refKey?: string }>
  | SurfaceRowBase<"tessera", Pick<TesseraHit, "id" | "path" | "line" | "label" | "stale">>
  | SurfaceRowBase<"user_profile", UserProfileEntry>
  | (SurfaceRowBase<"evidence_record", EvidenceRowPayload> & { readonly sharedScope?: boolean })
  | SurfaceRowBase<"remember_ack", RememberAckPayload>
  | (SurfaceRowBase<"board_entry", BoardEntryPayload> & { readonly channelContext?: string })
  | SurfaceRowBase<"ag_item", { statement: string; itemKind: SessionActiveGraphItemKind }>
  | SurfaceTextRow;

export interface SelectedSurfaceRow<R extends SurfaceRow = SurfaceRow> {
  readonly row: R;
  readonly density: SurfaceRowDensity;
  readonly renderedText: string;
}

export interface LayoutBudget {
  readonly format?: "flat" | "context";
  /** Omission uses the format's default ceiling. null allows unbounded tool output. */
  readonly maxCharacters?: number | null;
  readonly maxMemoryRows?: number;
  /** Optional relevance and character-cost weighting for search rows. */
  readonly searchDensity?: {
    readonly exponent: number;
    readonly scores: ReadonlyMap<string, number>;
    readonly protectedPrefix?: number;
  };
  readonly previewCodePoints?: number;
  readonly query?: string;
  /** Charge displayed bodies only, ignoring IDs, labels, envelopes, chrome, and notices. */
  readonly searchBodyOnly?: boolean;
  readonly adaptiveDowngrade?: boolean;
  readonly completeShortestGaps?: boolean;
  readonly cueReserve?: { minPageChars: number; maxChars: number; share: number };
}

export interface ComposedFrame {
  readonly format: "flat" | "context";
  readonly rows: readonly SelectedSurfaceRow[];
  readonly included: readonly InformationOutputEntry[];
  readonly omitted: readonly SurfaceRow[];
  readonly omissionNotice?: string;
}
