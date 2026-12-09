# Progressive retrieval and ranking

[English](progressive-retrieval.md) · [简体中文](progressive-retrieval.zh-CN.md)

Retrieval maintains the existing eligibility, source, version and result-shape contracts while ranking candidates across the selected search pool. The query path combines lexical and optional dense responses, evaluates eligible candidates in the snapshot graph, hydrates selected nodes/evidence, then performs the existing temporal, neighbor and context assembly operations.

## Ranking implementation boundary

A ranking graph may change candidate order and combined scores, but it does not own candidate eligibility, evidence provenance, version priority, graph expansion or memory writes. Those remain with the retrieval and assembly stages. Query-time features may be derived from the selected candidate pool and query text. Dataset labels and evaluation golds are never part of the live ranking inputs.

The current production scorer contract and evidence are recorded in the [converged retrieval decision](../decisions/implemented/2026-12-09-converged-retrieval-architecture.md) and [full-engine experiment](../experiments/retrieval/converged-retrieval-integration-2026-12-09.md). The scorer consumes the bounded 32-coordinate live feature matrix; the named rollback graphs remain configuration alternatives. Budget selection is applied after ranking and cannot exceed the configured character budget under the response-readout contract.

## Evaluation boundary

Ranking quality, candidate-pool reachability and budgeted-context recall are distinct measurements. Full-engine benchmarks report raw recall at rank cutoffs, candidate-pool ceiling, conditional recall relative to that ceiling, and budget-selected recall separately. A cross-lingual check over a previously used dataset is a repeated check, not an unseen blind test. Training-set replay is not an out-of-fold estimate; the experiment record identifies which metric each result represents.
