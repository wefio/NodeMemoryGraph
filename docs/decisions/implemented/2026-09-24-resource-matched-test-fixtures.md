# Match test fixtures to the resource an assertion observes

[中文](2026-09-24-resource-matched-test-fixtures.zh-CN.md) · [Terms used](2026-09-24-resource-matched-test-fixtures.terms.yaml)

**Status:** implemented
**Approved:** auto

## Problem

The four resource needs in product tests were confused with four fixed runner
partitions. A fixed schedule was slower on the current worktree, but that result
does not answer whether each resource class has avoidable setup cost.

## Decision

Choose fixtures by the assertion's observable boundary: in-process data for pure
decisions, an independent in-memory SQLite store for one-connection behavior, a
unique file database or workspace for persistence and path behavior, and real
Git/CLI/HTTP/process resources for external behavior. This choice is orthogonal
to Safety/Contract/Guardrail and narrow/full verification membership.

RCP orchestration tests that do not observe Git discovery, dirty scope, or commit
provenance inject a fixed `RepositoryProvider` observation and create no Git
repository. The tests that assert those boundaries keep the real provider and
repository. That real-Git fixture still runs `init`, `add`, and `commit`, but
supplies identity through `git -c` on the commit call instead of launching two
separate configuration processes for every fixture.

[Check selection](../../../skills/verification-traceability/SKILL.md#choose-the-cheapest-kind-that-can-actually-fail)
weighs feedback time and maintenance cost. A fixed layer ratio cannot tell us
whether a check distinguishes the relevant outcomes. Keeping layers for
execution avoids maintaining the same case matrix at every layer or adding
another set of labels.

[Cumulative local runs](../../design/ci-cd-and-quality/verification-tracks.md#when-to-run-tests)
reuse the product scope, route declarations and layer classifier. Separate
runner invocations cost a startup per populated layer but preserve unit isolation
and allow early exit. Depth affects local feedback only. Issuing a full receipt
for a partial run would overstate its evidence. Repeating cumulative suites in
each Git hook would add waiting time.

[Layered scenarios](../../design/ci-cd-and-quality/verification-tracks.md#when-to-use-layered-scenarios)
keep shared inputs near assertions across boundaries. Reading callback names
statically avoids executing fixtures during discovery or maintaining a second
list of capabilities. This costs a module load per selected layer and requires
inline callbacks. Requiring a reason and alternative evidence in each unused
layer keeps omissions visible without a separate tag registry. Each layer can select
a nonempty subset before registering tests. This keeps expensive fixtures off
unselected inputs and prevents a filter from silently removing coverage.
Discovery reads declarations only, so actual counts require execution.
Ordinary tests keep file-level classification.

## Alternatives considered

- Treat the classes as fixed Node worker partitions. Rejected: the measured
  partition and file-order candidates were slower than the existing route.
- Use a fixed observation for every RCP test. Rejected because scope, commit,
  forge, and Git-failure assertions must exercise real repository behavior.
- Initialize Git for every orchestration test. Rejected because these tests
  consume the provider result without asserting how Git produced it.
- Share one mutable database or Git repository between tests. Rejected because
  test order and concurrent runs could then affect the result.

## Consequences

- Ten reconciliation tests retain real Git observation; eight use the fixed
  observation. Each real-Git fixture also starts two fewer Git child processes.
  The repeated file-level improvement is measured, but a whole-suite speedup
  remains unproven.
- The fixture rule guides setup only; route coverage and the 150-second result
  deadline remain owned by the verification contracts.
- Restore real Git for any fixed-observation test whose assertion comes to
  depend on Git scope or provenance. Repeal the commit-identity shortcut if a
  test needs repository-local Git identity configuration or a supported Git
  environment behaves differently.
