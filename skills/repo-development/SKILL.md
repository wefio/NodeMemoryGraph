---
name: repo-development
description: Modify, test, and commit this repository safely. Use for any NMG code, test, CI, packaging, or repository-tooling change.
---

# Repository development

[简体中文](SKILL.zh-CN.md) · [Terms used](SKILL.terms.yaml)

Keep the workflow small, evidence-based, and friendly to concurrent Agents.
The code and logic should be easy to maintain.

## Repository governance

- Treat the repository as the Agent's working environment. When a recurring task
  is hard to route or verify, improve its existing owner, route, or Skill instead
  of adding a private workaround or another source of truth.
- Treat an Agent completion claim as a proposal. Targeted tests, independent
  verification, clean CI, and—when the change crosses an external boundary—a
  real integration run determine whether the change holds. Each proof is scoped
  to what it actually measured.
- Move work, PRs, decisions, guardrails, and releases only through their explicit
  lifecycle operations. Do not infer a state transition from phrases such as
  "done" or "ship it" and do not bypass its prerequisites.
- Detect entropy aggressively: stale temporary work, expired guardrails,
  duplicate tests, unused compatibility layers, and superseded abstractions.
  Automatically remove only generated, cached, or explicitly expiring material;
  propose reviewable candidates before deleting source, history, public
  interfaces, issues, or pull requests.
- Keep the repository's spending bounded: never invoke live LLM, embedding, or
  full benchmark workloads unless the task explicitly calls for them.
- Keep one authoritative writer for each fact. Observe or reference GitHub,
  Contracts, repository state, verification receipts, and NMG memory through
  their owning interfaces rather than mirroring them into a competing store.
- In a shared or parallel-Agent worktree, isolate before you commit. Run
  `git status --short` first: other Agents' uncommitted changes, or a HEAD that
  moved under you, mean the tree is shared. Never `git add -A` or `git commit -a`
  there; stage only your owned paths. When the worktree is actively shared,
  prefer a dedicated `git worktree add` for your change, commit only your files,
  and hand the shared tree back by reverting only your files to HEAD. A commit
  that silently swallows another Agent's working tree is a coordination failure,
  not a merge. When the change lands or is abandoned, remove the dedicated
  worktree and its branch (`git worktree remove <path>` then `git branch -D
<name>`) so used-up worktrees do not accumulate.

## Choose the development path

### Prefer shared paths

The task entry point is where discovery starts. Determine the implementation
boundary from the computation, data, state and business semantics involved.
Before adding, changing or optimizing a capability, check other entry points
and business flows for the same responsibility or bottleneck.

- Reuse or improve the authoritative implementation of an existing shared mechanism.
- For equivalent private mechanisms, consider sharing, replacement or composition to reduce duplicate maintenance.
- Keep business-specific behavior with the business flow that owns it.
- Prefer performance changes on the shared path that reaches all applicable consumers.

Verify the actual scope of the benefit, including improvements or regressions
for other consumers. Widen the boundary when the reuse justifies the abstraction.
Require evidence of semantic equivalence before merging implementations.

Keep business-specific behavior local, share capabilities as needed and apply
general optimizations across their applicable consumers.

### Normal development

Follow [shared-path discovery](#prefer-shared-paths) to identify the relevant
responsibility. Use [scoped routes and capability lookup](references/control-plane.md)
when ownership is unclear. Check relevant [parts](../../docs/guides/parts.md)
for tooling. Confirm the nearest contracts and data owners, then make the smallest
coherent change. Widen discovery when the change touches a shared contract,
host, data source or configuration boundary.

A new algorithm or an evolving business flow can start as a local implementation,
a coarse operator or an opaque adapter. Use the existing [compute boundary](../../docs/design/unified-architecture/compute-engine.md#node-realizations-and-progressive-capabilities)
where composition or substitution matters. Keep owner-controlled invariants and
authoritative data on their existing paths. Bind supported product configuration
through L0/L1/L2. Local code can call the public contract directly.

For research, record the hypothesis, comparison, baseline and stop condition.
Keep independent controls and provisional wiring in the existing Lab or evaluation
boundary and follow [script-reuse](../script-reuse/SKILL.md). At experiment close,
identify what to maintain, retain as reproducible evidence, or retire. Preserve
useful negative evidence. Before promotion, establish the product contract,
actual callers, configuration owner and verification.

### Architecture consolidation

Review the affected flows when a responsibility repeats, changes require
cross-business synchronization, an experiment stabilizes, an abstraction stops
fitting, or maintenance cost grows. Address competing authorities for the same
system invariant when found. Use these signals and their consequences to decide
whether to consolidate. Size, node count and elapsed time can guide inspection.

Compare semantics, responsibilities and reasons to change. Separate algorithm
and policy choices, parameter values, implementation details and invariants that
all callers must share. A public capability needs a clear input, output,
constraint and effect boundary. Its actual reuse, optimization or governance
value must justify the total maintenance cost. Compare behavior and consumers
even when implementations have different shapes.

Choose the smallest change that improves the boundary. Options include extraction,
merging, splitting, inlining, substitution, narrowing a public capability back to
local scope, and retirement. Check remaining callers and migration conditions.
Use existing bindings, operator contracts, recursive subgraphs or backend
delegation when they deliver the benefit. Expose stages when independent binding,
reuse, scheduling, verification or lowering needs them. Keep internal loops
and orchestration local when their enclosing contract is sufficient. Match
effects, eligibility, lifetimes, result identity and portability to the compute
contract before widening runtime capabilities.

Leave concise evidence in the existing decision or PR summary. Name the owner,
callers, invariant or difference, chosen boundary and any remaining dependency.
Use existing checks for reliable structural constraints and call-path evidence
for semantic judgments. The [complexity Skill](../complexity-reduction/SKILL.md)
covers method-level failures.

For algorithm consolidation, trace a second actual algorithm or variant through
registration, state, budgets, candidates, disclosure and evaluation as applicable.
Identify what changes for the algorithm, what needs an adapter and what still
duplicates shared mechanisms. Where semantics match, record repeated mechanisms
as unfinished consolidation. A call-path comparison supports a design judgment.
A demonstrated second integration supports a claim about implementation effort.
When no second consumer is available, design for the current one and record the
reuse boundary that remains unverified.

## Before editing

1. Locate the target and its owning contract using the
   [discovery protocol](../../AGENTS.md#find-the-context-for-the-next-action).
   When ownership or checks are unclear, use `npm run agent:context -- <target-path>`.
   Its owner paths are lookup candidates, not a requirement to read whole files.
   Positional paths select explicit scope; `--changed` adds dirty Git paths.
   Reconciliation `unknown` means missing applicable evidence; `drifted` means
   inspect the reported mismatch. Neither status is an architectural verdict.
2. Inspect `git status --short`; preserve unrelated changes and commit only your files.
3. Read the applicable sections of the owning design and the exact code you will
   modify. For documentation or process changes, follow
   [doc-maintenance](../doc-maintenance/SKILL.md); for scripts, analysis tools,
   probes or maintenance automation, including retained and resumable jobs,
   follow [script-reuse](../script-reuse/SKILL.md).
4. State a testable outcome. For defects and lifecycle work, write the failing behavior test first.
5. Immediately before the first substantive file write, register one open in-flight
   goal on the `repo-development` Task Board channel. Its content contains only
   `goal`, `approach`, and `scope`; use one entry for the coherent task, not one
   per file or step. Follow the daemon ownership rules in
   [`nmg-memory`](../nmg-memory/SKILL.md), and retain the returned entry ID:

   ```text
   nmg board put repo-development \
     "goal=<outcome>; approach=<intended method>; scope=<owned paths>" \
     --agent <stable-agent-id> --kind goal --ttl-seconds 86400 --json
   ```

   Do not publish progress updates. Writer attribution marks the initial worker;
   another Agent may claim the same open entry if it must take over. If the board
   is unavailable because this task is repairing NMG lifecycle or board code,
   report that limitation and continue rather than making the repository
   unrepairable.

## Classify tests

[Choose the cheapest reliable check](../verification-traceability/SKILL.md#choose-the-cheapest-kind-that-can-actually-fail)
for the behaviour before deciding what the test protects and whether it blocks CI.

- **Safety:** prevents corruption, leaks, unsafe deletion, or security regressions. Blocking and durable.
- **Contract:** protects a public API, protocol, package, persistence, or supported integration. Blocking and durable.
- **Guardrail:** temporarily blocks a known regression while the design is being repaired. Put it under
  `tests/guardrails/<id>/` with `guardrail.yaml`; record `reason`, `review_after`, and `exit_criteria`.
- **Characterization/research:** measures current behavior or hypotheses. It must not redefine product
  correctness and is non-blocking in CI.

Do not turn a temporary test into permanent architecture by accident. Promote it to safety/contract,
or remove it when its exit criteria are met.

## Implement and verify

1. Make the smallest coherent change; keep optional infrastructure behind a narrow adapter.
   When adding or changing an environment gate, mode flag, or non-default feature,
   apply the [hidden-feature registration rule](../../docs/decisions/implemented/2026-09-07-register-hidden-features.md#decision)
   in the same change.
2. Update the owning design when behavior or process changes. A non-trivial
   change also adds or updates at least one record under `docs/decisions/` in the
   same commit. It is non-trivial when it alters behavior, a contract shared
   across files or packages, package or module structure, process or tooling,
   test strategy, or an on-disk, wire, or configuration format; formatting,
   comment wording, typo fixes, and behavior-free dependency bumps are exempt.
   Follow [`doc-maintenance`](../doc-maintenance/SKILL.md).
3. Run the targeted test, optionally selecting local cases by
   [route and depth](../../docs/design/ci-cd-and-quality/verification-tracks.md#when-to-run-tests).
   Then run `npm run agent:verify`. With no arguments it
   automatically detects Git changes, selects routes, executes the exact blocking
   checks, and overwrites `.nmg/verification/latest.json` with structured evidence.
   In a shared dirty worktree, pass `-- <owned-path>` so unrelated changes
   stay outside the plan. Use `--include-advisory` only when research or chaos cost
   is intentional.
4. Run long checks in the background when independent work can proceed. Record the
   tested tree, process and exit status. Match the evidence to the final change.
   During mutation sweeps, suspend reads, checks, editing and staging in that
   worktree. See [long-check execution and recovery](../../docs/decisions/implemented/2026-09-18-detached-long-checks.md).
5. Use `npm run test:research` only for research adapters; use `npm run test:chaos` for explicit lifecycle
   fault testing. Neither substitutes for product tests.
6. For CI, packaging, or generated-output changes (see
   [builds and generated artifacts](references/builds.md)), validate from a clean checkout
   or use `--require-clean` in an equivalent clean tree. CI automatically runs the
   named `verify:*` package contracts on push and pull request.
7. Commit one coherent change with only owned files. Leave unrelated user or Agent work untouched.
   Commit messages follow the repository's conventional style
   (`type(scope): summary` + a body that says what changed and why, one change
   per commit). A commit is a proposal, not a proof: the verification evidence
   (targeted test + `agent:verify`) is what makes it hold, so do not claim a
   check passed in the message unless it ran. Evidence has no third state: a
   failure that cannot be reproduced is recorded with its reproduction attempt and rate,
   or left open — never as "flaky", which is a label that closes a question nobody
   answered ([post-mortem 0004](../../docs/postmortem/0004-flaky-was-a-clock-boundary.md)).
8. Use the [PR template](../../.github/pull_request_template.md) for change rationale,
   verification evidence and unverified scope. Check its applicable items.
9. Resolve the in-flight goal after the task is completed or deliberately
   abandoned. The board records that work is active, not a step-by-step history;
   Git and verification evidence remain the source of actual implementation state.

## When to read the manual

Everything above is the path an ordinary change walks. Two subjects are only needed
for a specific kind of change:

- For RCP operations `agent:verify` does not cover (forge status, plan/compile,
  receipts, an explicit reconcile, PR binding), and for the rule against scanning
  oversized trees by default: [control plane](references/control-plane.md)
- For building this repository, regenerating outputs, subpackage installs, or
  lockfile drift: [builds and generated artifacts](references/builds.md)
