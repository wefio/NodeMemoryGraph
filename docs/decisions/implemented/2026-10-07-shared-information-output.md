# Shared information-output foundations for AG and Task Board

**Status:** implemented
**Approved:** explicit
**Relates to:** [Maintained-state proposal](../proposed/2026-10-06-ag-state-transitions.md)

中文版: [2026-10-07-shared-information-output.zh-CN.md](2026-10-07-shared-information-output.zh-CN.md) · [Terms used](2026-10-07-shared-information-output.terms.yaml)

## Problem

AG display previews can lose trailing constraints, board results repeat long conventions, and text-only adapter formatting lacks a shared source-bound preparation boundary. A foundation is needed without changing private-state ownership or requiring a host-specific executor.

## Decision

Start the shared-view and pure-slimming work from the [maintained-state proposal](../proposed/2026-10-06-ag-state-transitions.md#64-smallest-implementation-sequence), without implementing its current-state writer or host-input replacement yet. This note records the implemented foundation, not completion of slice A or acceptance of unverified performance claims.

- Core owns admitted `InformationView` and domain-specific source handles. AG and Task Board retain their storage, authority, permissions and state machines. The view is not a raw graph, a new store, or write authority.
- `prepareInformationOutput` snapshots admitted data and produces text, included source fingerprints and omitted views. Body and required labels are indivisible; oversized rows are omitted, never silently clipped. The text budget includes separators and an omission notice when it fits. Zero/tiny budgets still retain omissions in structured data. Source identity is canonical, independent of property insertion order; different namespaces remain distinct.
- `confirmInformationOutput` accepts an exact rendered-fragment match and produces reader-local acknowledgement candidates. Changed/clipped text confirms nothing; an empty reader identity confirms nothing; another session cannot confirm private AG content. A receipt is neither authentication, acceptance, nor a disclosure-ledger write. The trusted host must establish actual visibility and source authorization before any future ledger commitment.
- Ordinary tool text goes through the same preparation as library consumers. There is no Pi/codemode import, script executor, extra output tool or required orchestration step. Existing tool/RPC operations remain available; compact board DTOs add optional delivery/verdict metadata rather than changing collaboration operations.
- AG shows whole admitted temporary statements with necessary temporary/hypothesis labels, excluding semantic memories and other frames. In particular, a 500-character display preview may not remove a trailing constraint.
- Board display preserves addressing, channel differences, routing, pending/claim state, acknowledgements, complete artifact digest and independent verdict. Existing owner-provided body previews remain previews; lone memory pointers use the existing body-view rule. Long conventions are explicitly requested through `includeConventions: true`, not repeated by default. A transport cursor is withheld from text when entries were omitted, since an internal read does not prove those entries were shown.

The existing 8,000-character AG display ceiling is reused as the preparation default, counted in JavaScript UTF-16 code units. This bounds the prepared text only: machine data, host wrappers and other NMG surfaces are not a combined input budget. `full`/`preview` describes this admitted view, not exact semantic-memory evidence. Callers must deliberately select model-visible fields; a field name alone is no proof of visibility.

## Consequences

The foundation also covers shared search, exact-evidence and save-reply surfaces.
The [presentation contract](../../design/state-spaces.md#unified-context-information-items)
keeps their domain budgets and acknowledgement semantics explicit. Reusing the
same preparation gives typed and text consumers one projection while keeping
existing ordinary tool text. Applying the generic display ceiling again would
discard already-admitted evidence or a completed write's acknowledgement.
Composite save follow-ups remain atomic so their candidate caveats cannot be
omitted independently. This extends the shared boundary; it does not replace
write results or establish a new storage protocol.

The [memory-surface measurement](../../experiments/retrieval/memory-surface-unification-2026-10-26.md)
records output parity and the additional preparation cost. Uniform source
metadata and immutable snapshots cost work; this extension is not a speedup claim.
Disclosure hashes are deferred and memoized within each prepared snapshot.
This avoids hashing for text-only callers and omitted rows while preserving the
existing per-source hash format. A whole-batch signature would not supply those
per-source identities; a global cache would need content-version and scope
invalidation that this request-local cache does not require.

Contracts live at [`information-view.ts`](../../../src/surface/information-view.ts); pure preparation/confirmation at [`information-output.ts`](../../../src/surface/information-output.ts); domain projection and compatible text interfaces at [`renderers/index.ts`](../../../src/surface/renderers/index.ts). The package exports these interfaces through `src/index.ts`. Board preview projection remains owned by `types.ts` and `store/base.ts`; prompt wording remains owned by `nmg-prompts.yaml` and its generator.

Deterministic regressions cover intact constraints, protected-label budgets and omissions, canonical deduplication, source/status/preview fingerprint changes, immutable prepared snapshots, reader-local AG confirmation, rewritten output, ordinary JSON/library consumption, complete board artifact identity, unchanged creation cursors after verdict updates, and cursor withholding after budget omission. Existing board claim/delivery/judgment tests must continue to pass; preparation itself performs no disclosure write.

Automatic recall shares the independently budgeted candidate projection across
Pi, OpenCode, DSH and WorkBuddy. Preparing or assembling that fragment does not
write the semantic-memory disclosure ledger. The host hooks can still be
followed by transformation, cancellation or transport failure, so they cannot
justify suppressing the same candidate on a later turn. This deliberately
accepts repeated previews until a final source-bound input witness is available.
It also replaces marker-only injection deduplication with exact fragment matching
in OpenCode and fences late or replaced preparations. The owning
[context contract](../../design/state-spaces.md#unified-context-information-items)
defines the budgets and host lifetime boundaries; explicit tool disclosure is
outside this automatic-path change.

## Deferred

Dedicated `working_state` replace/clear and captured-generation fencing are now implemented separately in the [bounded current-state slice](2026-10-08-ag-working-state.md), with an explicit session-frame adapter fallback. Host-confirmed output-to-ledger wiring, authorization/version rechecks, one combined dynamic-surface budget, semantic task identity beyond that fallback, other-host input selection and matched model-cost/quality evaluation remain open. Pi dedicated state selection/restoration is recorded separately in the [input-selection slice](2026-10-08-ag-working-state-input.md); final confirmation remains unsupported. No live LLM, embedding call or memory benchmark was run for this foundation. Deterministic tests do not establish context-growth savings or continuity benefits in a live host.

## Alternatives considered

- A codemode-only entry point or executor: rejected; ordinary tools and library data already provide the portable baseline.
- Per-adapter formatting and early disclosure writes: rejected; shared preparation avoids format drift, while actual host exposure remains a separate boundary.
- A universal short header or truncated state body: rejected; unnecessary wrapping costs tokens and truncation can lose the exact condition being maintained.

- An additional LLM selector or a history-keyword-only gate: not selected for
  contextual recall; deterministic reordering keeps the candidate page available.
- Independent adapter truncation: rejected; shared preparation keeps source-bound
  previews consistent with admitted output.

## Contextual recall and display profiles

Unified local automatic recall also uses the nearby context to formulate admitted
short continuation queries. It uses the same session and project window as
candidate ordering.

When contextual ordering applies, session-bound search reorders its page using the latest query
and a bounded user-only context window. The initial score combines current term
coverage (weight 2), compatible recent-topic coverage (0.35), and a reciprocal
original-rank prior (0.15). The cache retains three prompts of at most 480 Unicode
code points in each of 32 sessions; tokenization examines at most 4,000 UTF-16
units per candidate. These are initial operating values, not relevance guarantees.
No candidate is removed, so whole-page recall is preserved while smaller-cutoff
quality remains an evaluation question.

Compact hybrid recall uses fixed RRF. It gives the hybrid, vector and FTS routes
weights of 0.50, 0.40 and 0.10 with damping of 60 and up to 100 eligible records
per route. The engine reuses the retrieval's query vector and lexical lookup.
In a frozen replay of 1,867 single-turn questions, fixed RRF reduced the
fraction of non-gold results in the first five across LoCoMo, BEAM and
LongMemEval relative to session ordering. Applying contextual ordering over
the fused list reduced first-hit accuracy across the three datasets. The replay
had no conversation history.

Automatic display uses the shared renderer to admit previews in increasing budget
stages. The renderer can account for the whole row and its wrappers, including when
the host combines recall with state or board views. Repacking independently at
every budget can evict a smaller stage's evidence. The staged rule protects those
rows and relaxes the count ceiling when additional space can carry more material.
The economy budgets count the actual rendered output. A frozen replay of 1,867
LoCoMo, BEAM and LongMemEval questions compared candidate count, visible evidence
and short-answer wording. Keeping the preview width and trimming redundant metadata
preserved the ten-candidate baseline's visible labels and short-answer matches
under 2,500 UTF-16 units. Shorter preview text discarded more answer wording.
The economy ceilings use the smallest 500-unit budget at which at least 95%
of queries in each dataset can carry the target number of candidates.
The five-row default balances daily preview cost and coverage. Early excerpts
as budget placeholders showed uneven offline recall gains and are outside this
policy. The [owning design](../../design/recall-context-and-display.md) defines the
rendering and disclosure boundaries. A matched host answer evaluation is still
needed to measure downstream quality.

Explicit get prioritizes original statement text. The frozen render replay found
metadata took a substantial share of the delivered character budget. The
[explicit search and evidence contract](../../design/recall-context-and-display.md#explicit-search-and-exact-evidence)
preserves the fields used to interpret and cite a record. A common page scope
saves repeated text while individually composable evidence views stay self-contained.
Search candidates and profile entries reach the shared layout as structured
rows. The frame caches each chosen text variant and supplies the same admission
order to the single-clause HTTP JSON and text emitters. Keeping event time on
each row of a bounded page keeps date labels valid even when other rows are
omitted. The legacy `InformationView` entry point delegates to the same layout
for atomic text and the automatic recall budget ladder. The original graph
owner still binds the admitted memory IDs to executable references.

Exact evidence and save acknowledgements also enter layout as structured rows.
The evidence formatter, Active Graph estimate and assembled-disclosure fingerprint
share the record presentation fields. Exact reads include distinct original
source texts. Composable context rows carry the bounded primary-source excerpt.
Each save follow-up keeps the candidate group and its guidance in one row.

Active Graph and Task Board supply typed rows to the same compositor. The board
cursor is admitted only after the page fits, so it cannot point past omitted
items. Harnesses can recompose admitted source types without converting the
projected rows to text first. The established full CLI JSON and daemon RPC
envelopes retain their machine-readable contracts.
