# Develop from shared capabilities

[中文](2026-11-30-capability-oriented-development.zh-CN.md) · [Terms used](2026-11-30-capability-oriented-development.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

PR #195 added 23,254 lines, including 11,364 under evals and 5,798 under src
outside Lab. The diff size motivates inspection. The paths below explain where
review missed shared ownership. The existing rules already require one owner,
reusable script parts, hidden-feature registration and scoped verification.
The bootstrap tells the Agent to stop when a local action looks clear.
A valid local implementation and green function-level checks can leave the
cross-host contract, duplicated policy or unused experiment undiscovered.

Capability discovery helps find reuse. It also needs a stop rule for local
implementation and a route for retiring a public abstraction when its cost
outgrows its value. Without those choices, the review can push an experiment
into shared code before its boundary is understood.

## Decision

The [bootstrap](../../../AGENTS.md#find-the-context-for-the-next-action) starts
from responsibility and the nearest contract. The
[development Skill](../../../skills/repo-development/SKILL.md) owns two modes:
normal development leaves room for local and provisional implementations.
Architecture consolidation starts from evidence of shared responsibility or
maintenance cost and can move boundaries in either direction. Competing
authorities for one system invariant call for immediate attention. The
[compute design](../../design/unified-architecture/compute-engine.md#node-realizations-and-progressive-capabilities)
explains how coarse and transparent implementations fit the same execution model.
Existing structural checks stay at their owners. Review handles semantic
equivalence and migration evidence.

Shared-path discovery treats the first entry point as a clue. A cross-consumer
bottleneck calls for identifying the authoritative mechanism and checking the
benefit and regressions at the affected consumers.

The existing context command resolves two capability lookups from
[agent-context.yaml](../../../agent-context.yaml) and displays their source paths.
Explicit lookups include their owner routes. Ordinary path lookups keep their
local scope and omit the unrequested capability index. Route validation and
verification remain in the existing tooling.

## Case replay

These cases use merge 917603ce, its first parent for diff counts, the existing
context command and the changed command. The code observations below concern
the landed PR. The tool regression exercises navigation on the same paths.

| Case                                                        | What the previous workflow surfaced                                                                                                                                                                                                                                                                                                                                                                       | What the revised workflow surfaced and the resulting review                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuse of query vectors across cutoffs                       | The HTTP path selected the AML owner. The embedding capability lookup returned unknown. The HTTP service called the same provider interface as the daemon, so an HTTP-only cache could satisfy the reported benchmark.                                                                                                                                                                                    | Query embedding lookup returns the provider factory and both hosts. Their call sites support putting query-only reuse at the shared client boundary and keeping retrieval per request. The routing regression checks both host paths; the cache decision remains a design result of the replay.                                                                                                               |
| Private composition and configuration in associative recall | The core-memory route already linked the compute design. Six recipes used the same recipe builder; external attention spelled out much of the same recall-to-assembly chain again. Its selected graph uses ordinary extraction even though the module registers a separate extraction operator that does reads. HTTP also adds its own bridge search and tail selection behind a transport-level boolean. | Search composition lookup connects the recipe builder, registered operators and runtime resolver. Following the actual recipe separates shared wiring, algorithm loops and adaptive reads. Remaining choices are to compare the two recipe structures for reuse, surface read stages only when they need scheduling or binding, and justify or converge the HTTP-specific switch through the L0/L1/L2 policy. |
| Research disclosure and a local kernel                      | The evaluation and core routes provide tests for their areas. The attention disclosure helper has test and evaluation consumers while the product recipe uses a separate pack operator. The display of a helper in core did not establish a product consumer.                                                                                                                                             | The experiment-close review identifies a concrete convergence candidate and asks which ranking and budget invariants genuinely match. Preserve the controlled comparison and leave the competing policies distinct until that is established. A single-column autodiff kernel still resolves to the same core-memory route and can be checked with forward and gradient regressions.                          |

Source landmarks for replay include
[the HTTP search service](../../../src/host/http/memory-http-service.ts),
[the provider factory](../../../src/providers/embedding-provider.ts),
[the daemon query client](../../../src/host/http/local-memory-embeddings.ts),
[associative activation](../../../src/engine/operators/associative-activation.ts),
[external attention](../../../src/engine/operators/associative-attention.ts),
[effective configuration](../../../src/scheduler/config/runtime-config.ts) and
[the agent experiment](../../../evals/associative-gnn/agent-problem-solving.ts).

### Normal development and consolidation in the associative change

- **Keep the local algorithm.** `propagateExternalAttention` owns a multi-round
  propagation loop. The named recipe replaces the propagation operator and adds
  a candidate input. The loop is a useful coarse boundary as long as callers
  need the propagation result and its declared effects. A need to schedule
  independent reads would justify a separately visible stage.
- **Review the duplicated recipe wiring.** GNN uses the shared recipe builder.
  External attention declares the same seven stage IDs and thirteen edges, plus
  a candidate edge from temporal recall into propagation. Those shared edges
  represent the same candidate flow and can be reviewed for composition.
  Preserve the extra dependency and each variant's disclosure parameters.
- **Separate shared obligations from disclosure policy.** The HTTP tail
  protects a prefix and consumes result slots. The graph's protected outlet
  preserves primary results and emits cues separately. The evaluation packing
  helper can redistribute its primary and cue budgets. These paths have
  overlapping responsibilities and different output contracts. Check common
  input eligibility, duplicate suppression and primary protection at their
  authoritative boundary. Keep the evaluation budget counterfactual independent
  while it measures a distinct policy. If it remains evaluation-only, an
  evaluation-local helper is a possible outcome. The HTTP selection flag is also
  an explicit candidate for shared configuration review. Multiple paths alone
  do not establish conflicting authority.

## Alternatives considered

- Require graph decomposition or public abstraction when a feature first lands.
  The associative propagation loop and budget control show where a local
  implementation can preserve useful experimentation without a new contract.
- Require a repository-wide architecture pass for each edit. The kernel example
  shows where that adds reading without informing the implementation.
- Detect architectural duplication with file size, graph-node or test-count gates.
  These checks cannot distinguish a useful independent baseline from duplicated
  product policy or determine who owns a shared contract.
- Change the prose alone. The current RCP already has scoped capability lookup.
  Its declarations and output can expose the relevant owners with a small change.

## Consequences

The infrastructure earns its maintenance cost when the next algorithm can reuse
state, budgets, candidate organization, disclosure and evaluation through existing
contracts. In the #195 replay, the GNN and external attention recipes share seven
node positions and thirteen edges. External attention adds a candidate dependency
to propagation. This shows a concrete opportunity to reuse the wiring and a
dependency the shared recipe must preserve. It does not establish that the two
algorithms can share all five mechanisms. The development Skill owns that
integration review.

Ordinary work keeps a path-based entry. Shared work exposes the implementation
and callers before selecting the edit. The review can now point to concrete
existing routes and evidence without a new gate or registry. The static gates
still verify their existing structural contracts.

## Deferred

The case replay establishes discovery and review coverage for these scopes.
It does not measure review accuracy, elapsed time or engineering cost across
future tasks. Product cleanup identified in the cases remains follow-up work.
