# Progressive retrieval and ranking

[English](progressive-retrieval.md) · [简体中文](progressive-retrieval.zh-CN.md)

Retrieval maintains the existing eligibility, source, version and result-shape contracts while ranking candidates across the selected search pool. The query path combines lexical and optional dense responses, evaluates eligible candidates in the snapshot graph, hydrates selected nodes/evidence, then performs the existing temporal, neighbor and context assembly operations.

Snapshot scoring may borrow frozen records from the live projection. Selected evidence hydration detaches each borrowed record before passing results to assembly. Callers can edit returned records without changing later reads.

When filtering preserves every row in projection order, SQLite scoring borrows the frozen ID array and the existing ID lookup. A subset gets its own IDs and membership set. The resident budget counts eight bytes per ID reference. Projected BM25 reads stream row ID and score pairs from SQLite.

Within an admitted SQLite search group, node and history reads share distinct IDs in pages of at most 512. Each request receives only its own rows and owns its mutable results. Single-source results collect matching IDs until all are found. Multiple sources retain the original distinct-ID page boundaries and the backend order within each page.

## Ranking implementation boundary

A ranking graph may change candidate order and combined scores, but it does not own candidate eligibility, evidence provenance, version priority, graph expansion or memory writes. Those remain with the retrieval and assembly stages. Query-time features may be derived from the selected candidate pool and query text. Dataset labels and evaluation golds are never part of the live ranking inputs.

The current production scorer contract and evidence are recorded in the [converged retrieval decision](../decisions/implemented/2026-12-09-converged-retrieval-architecture.md) and [full-engine experiment](../experiments/retrieval/converged-retrieval-integration-2026-12-09.md). The scorer consumes the bounded 32-coordinate live feature matrix; the named rollback graphs remain configuration alternatives. Budget selection is applied after ranking and cannot exceed the configured character budget under the response-readout contract.

### Query–Kernel–Value graph

`Qkv<M,V>` expresses V = K(Q(X), A) in the existing ComputeGraph. X supplies eligible records, attributes and statistics. Q extracts matches. A describes legal addresses. K evaluates selected axes. V retains candidate alignment and can feed another K. Converged consumes 32 columns, late interaction can evaluate individual rows and diffusion accepts any number of aligned columns. A direction and readout produce scores. Character admission and set selection remain separate consumers.

A `LocalReadout` may supply full-pool anchors and a residual bound. Only a terminal ranking receives finite K. Rank fusion, population statistics, propagation and set selection retain their full inputs. A conditional readout carries the selected prefix between slots. An ordinary slot can skip residuals below its current winning score when a conservative bound proves they cannot win. Later slots and evidence supplements keep access to those same rows. Ties use the base score and then input order in the smooth readout. See the [execution decision](../decisions/implemented/2026-12-09-converged-retrieval-architecture.md).

Each PPR kernel independently reads the original match columns. The join keeps X once and omits relations with only self edges. Addresses use contiguous turns, explicit references, session or UTC event day. The last two distribute uniformly within a group. Their projections satisfy P² = P, reducing propagation with restart 0.25 to 0.25 X + 0.75 PX. Missing dates or sessions stay isolated.

When `late-needs-v1` feeds coverage selection or MMR, search matches query terms once. Ranking and selection share sparse incidences. Selection gathers the rows by memory ID in ranked order. Matchers with other vocabularies compute their own responses.

## Evaluation boundary

Ranking quality, candidate-pool reachability and budgeted-context recall are distinct measurements. Full-engine benchmarks report raw recall at rank cutoffs, candidate-pool ceiling, conditional recall relative to that ceiling, and budget-selected recall separately. A cross-lingual check over a previously used dataset is a repeated check, not an unseen blind test. Training-set replay is not an out-of-fold estimate; the experiment record identifies which metric each result represents.
