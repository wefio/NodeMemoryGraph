# Choose verification tracks and interpret static checks

[中文](verification-tracks.zh-CN.md) · [Terms used](verification-tracks.terms.yaml)

**Authority:** [Code quality and CI/CD](../ci-cd-and-quality.md).

## Verification tracks

Choose the entry for the behavior under test. Product correctness, research
characterization and fault injection are not interchangeable evidence. Running
one track does not imply the others ran. `package.json` owns exact command sets;
[the CI contract](../ci-cd-and-quality.md#ci-contract) owns triggering and aggregation.

### When to run tests

| Stage | What to run |
| --- | --- |
| During development | Start with the smallest case that distinguishes the outcomes. Use the cumulative command below for broader feedback. |
| Agent completion before commit | Follow the [development workflow](../../../skills/repo-development/SKILL.md#classify-tests) for targeted tests and `npm run agent:verify`. Routes determine the applicable gate. |
| Local commit and push | With [hooks enabled](../../../skills/repo-development/references/builds.md), commits format staged TypeScript in scope. Pushes run `check` and `check:tests` unless all refs are deletions. |
| PRs targeting main and pushes to main | [CI](../ci-cd-and-quality.md#ci-contract) verifies the checkout independently by change scope. Performance, memory and dataset claims require their own benchmarks. |

Use `npm run test:through -- <layer> [route ...]` during development. With no
route, selection starts from all `test:product` files. Route names select the
union of their `tests` patterns in [agent-context.yaml](../../../agent-context.yaml),
intersected with the product files and deduplicated. The runner visits `unit`,
`integration` and `e2e` up to the requested layer, preserving unit isolation.
It skips empty layers and stops on the first failed layer. An unknown route or
any named route with no product files within the requested depth fails before execution.

```sh
npm run test:through -- unit core-store
npm run test:through -- integration core-store board-coordination
npm run build
npm run test:through -- e2e daemon-cli
```

Build before end-to-end runs. This command provides local feedback only. It
issues no RCP receipt and cannot satisfy the pre-commit verification gate.
For a single layer use the [individual commands](../ci-cd-and-quality.md#test-layers).

### Get quick feedback on shared Bun cases

After `npm run build`, try these shortcuts within `test:bun`.

```sh
bun run test:bun --changed=HEAD
bun run test:bun --seed=512 --rerun-each=2
bun run test:bun --timings=.nmg/bun-timings.json --update-timings
bun run test:bun --timings=.nmg/bun-timings.json --shard=1/2
bun run test:bun --timings=.nmg/bun-timings.json --shard=2/2
```

- `--changed` follows imports. Compare with `origin/main` for branch changes. Report zero cases as untested even on exit 0.
- Replay a `--randomize` seed with `--seed`. For per-case comparisons across layers use `npm run test:flake`.
- Record timings before running both shards. CI keeps the full set. Use `agent:verify` for Node isolation and changes beyond static imports.

### When to use layered scenarios

Start with the [complete example](../../../skills/verification-traceability/references/layered-tests.ts.example).
Split it at the file markers. The regression entry uses the same
`.scenario.test.ts` suffix and imports only ordinary helpers.

Use [scenario](../../../tests/helpers/scenario.ts) when several layers check the same
behaviour with shared inputs. Keep ordinary tests on `test()`. In a
`*.scenario.test.ts` file write one top-level `scenario("name", { ... })`
call per scenario with a unique literal name within the file. Declare all three
keys (`unit`, `integration`, `e2e`). Supply at least one inline callback.
It can call an imported helper. Avoid importing modules that register tests.

For each other layer write an inline object such as
`e2e: { exempt: "The ID is computed before any service call.", evidence: "Unit compares IDs across profiles and repeated construction." }`.
Explain why that layer crosses no additional relevant boundary and which
assertion covers the risk. Discovery requires two nonblank string literals.
Reviewers assess whether the evidence suffices.
See [historical writes](../../../tests/cli/source-clock.scenario.test.ts) and
[embedding configuration](../../../tests/core/embedding/embedding-contract.scenario.test.ts).

Optional `cases` supplies a nonempty list for all declared layers. Each callback
receives `(input, t)` with an independent `structuredClone` of the input.
Omit the list to run once per layer with `undefined`. Pass small parameters.
Set up and release resources in callbacks since each layer loads the module
separately. A callback such as `unit(input, t) { ... }` is shorthand for
`unit: { run(input, t) { ... } }`. Both run once without shared inputs or
once per input when supplied. Only a layer with shared inputs may add a selector.
To run fewer cases, use
`integration: { cases: xs => xs.filter(x => x.kind === "at"), run(input, t) { ... } }`.
Only the selected layer invokes its selector, before registering tests. Return
a nonempty subset of the supplied items without duplicates. An empty selection
fails. Explain in a comment why omitted neighbors exercise the same behavior
or where the difference is checked. Keep selectors pure and load database or
CLI fixtures inside the callback. [Concurrent reads](../../../tests/core/scheduler/concurrent-reads.scenario.test.ts)
keeps both neighbors because partial batches can affect result isolation.

[Integer inputs](../../../tests/helpers/boundaries.ts) work in ordinary tests too.
Supply a `label` and choose the appropriate domain (`integer` by default,
`nonnegative-int` or `positive-int`). Invalid values fail. For time, record the
unit explicitly. Offsets use that unit without conversion.

- `boundary(16, { label: "requests", neighbors: [-1, 1] })` returns sorted,
  distinct values tagged `below`, `at`, or `above`. Omitting neighbors produces
  only the center. The older `boundaries(...)` keeps its adjacent size behavior.
- `range(0, 1024, { label: "turn", mode: "boundary+sample", max: 5 })` keeps both
  endpoints and samples evenly spaced step indices within budget. Use `mode: "all"`
  for every step. Both modes include the end even after a short final step.
  The default step is one and the default maximum is 32. Required inputs exceeding
  the maximum fail. Add any critical neighbors explicitly.

`npm run test:layers -- --scenarios` reads declarations statically. Each file
runs once per participating layer. The matrix shows `yes` for callbacks and
`exempt` with both notes for exemptions. Exemptions register no skipped test. Individual and cumulative commands register only the current
layer's callbacks and preserve unit isolation. Direct `node --test` and product
runs register all callbacks. Neither the inventory nor an all-skipped
run proves a pass.

### Choose a test or combined verification entry

| Command | Surface | Purpose |
| --- | --- | --- |
| `npm run test:product` | Core, CLI, adapters, docs, Skills, tools and test support | Product correctness. |
| `npm run test:coverage` | The product set plus coverage evidence | Blocking CI. |
| `npm run test:bun` | Shared HTTP, JSON-RPC and SQLite cases on Bun | Blocking CI. |
| `npm run test:research` | `tests/benchmarks`, `tests/evals`, `tests/official` | Non-blocking research characterization. |
| `npm run test:chaos` | Windows fault injection and process/file-lock lifecycle | Separate blocking track. |
| `npm test` | All `tests/**/*.test.ts` | Complete local compatibility entry. |
| `npm run verify:static` | Build/package/type/mutation anchors/lint/format/docs/context/complexity | Shared local and CI contract. |
| `npm run verify:product-ci` | Build plus product coverage | Shared local and CI contract. |

A local run's plan and results determine which blocking/advisory checks actually
executed. A track name does not establish that every check ran. See the
[verification pipeline](../ci-cd-and-quality.md#agent-verification-pipeline)
for routing and failure handling.

### Use local analysis and automatic fixes deliberately

See [Bun profile reports](../../../skills/repo-development/references/builds.md#read-bun-profiles) for `npm run perf:profile`. Use `npm run perf:hotspots` for stored
timing shares, `npm run hotspot:modules` for static call counts and
`npm run lint:fix` for local fixes.

Bun uses `--no-script` to avoid recursion in lint and type checks. Both TypeScript projects run incrementally. Each verification collects fresh exit statuses.

### Interpret lint and formatting coverage

`npm run lint` uses `bunfig.toml` to scan
`src/ .pi/extensions/ plugins/ tests/ evals/ scripts/`.
Account for these exceptions:

- `@typescript-eslint/no-unused-vars` and `no-useless-assignment` both detect
  values never read. In `tests/`, `evals/`, and `scripts/`, they report
  `warn`; in `src/`, they remain errors. Other rules use the same standard on
  development surfaces and `src/`.
- Tests, research harnesses, scripts and tools print by design, so `no-console`
  is disabled on those surfaces.

Inspect liveness warnings for a missing consumer or assertion; do not simply
delete the clue to silence them. Three unused bindings in
`tests/core/graph-cycles.test.ts` were missing assertions, part of the rationale
for not promoting these two development-surface rules to blocking errors. See
[the static-coverage decision](../../decisions/implemented/2026-09-16-ci-static-coverage.md).

`tests/scripts/lint-config-coverage.test.ts` protects scanning coverage:
`lint` and `lint:fix` have the same surface, and every directory-anchored `files:`
block is covered and still matches files. `bun lint --print-config` supplies effective severities;
promoting a rule is a deliberate policy change.

`format` and `format:check` cover `**/*.ts` under `src/`, `.pi/`,
`plugins/`, `tests/`, `evals/`, and `scripts/`. The staged format
hook shares that surface; subpackages retain their own workflow. Guard tests bind
both commands and the hook. Formatting does not repair deliberately incorrect
behavior in evaluation fixtures; the same decision owns this boundary.

### Separate type checking from mechanism-word checking

`npm run check:tests` runs
`bun check --no-script --incremental -p tsconfig.tests.json --noUnusedLocals --noUnusedParameters` and belongs to
the blocking `verify:static` and `ci-and-tests` sets. It checks `tests/`, standalone
`evals/ooo-execution/*.test.ts` harnesses, explicitly included source and imported
dependencies. Frozen `evals/ooo-execution/fixtures/` and archived evidence are not
independent compiler entries. Type-check inclusion does not imply default product
execution. `tests/scripts/test-groups.test.ts` compares real compiler entries with
the on-demand selection list. This is not coverage of every `evals/`, `scripts/`
or `tools/` file; see the [recovery-test decision](../../decisions/implemented/2026-10-13-recovery-tests-use-frozen-declarations.md).

`check:policy-words` runs once in the blocking `verify:static` and `ci-and-tests`
sets. [Mechanism, not policy](../../decisions/implemented/2026-09-21-mechanism-not-policy.md#decision)
owns its vocabulary, classifications and scan surface. The check rejects
unregistered hits and record drift; it does not prove the mechanism layer has no
policy decisions.

### Separate mutation-anchor resolution from mutation testing

`mutation:anchors` in `verify:static` runs
`scripts/ci/mutation-teeth.ts --anchors-only`: it resolves every named mutant location
without running cases or writing files. Anchor resolution is not evidence that
mutation tests passed.

The check prevents stale anchors from disappearing silently: `mutation:teeth`
is not in a CI job, and a mutant whose location cannot be matched is reported as
inapplicable and excluded from the sweep denominator. The full sweep remains
outside the gate. It executes cases, costs minutes and is a standing pre-push
rule; [the decision](../../decisions/implemented/2026-09-24-mutants-are-derived-not-anchored.md)
owns its rationale and historical defects.

### Interpret complexity baselines and unmeasured files

`complexity:gate` in `verify:static` defaults to
`git merge-base HEAD origin/main`; `--base <ref>` overrides it. Check:

1. **Which baseline?** Each run reports it. A merge base includes committed branch
   changes; `HEAD` compares only uncommitted changes and can falsely report no
   change in a clean CI checkout.
2. **Which method?** AST object/class owners distinguish same-named methods,
   independently of line numbers. A map keyed only by Bun lint's bare method name
   can reuse the wrong baseline. Dropping one method below the reporting threshold
   must not transfer its baseline to another; another owner's complexity debt
   must not mask growth. Existing thresholds and growth limits remain unchanged.
3. **Which changes were unmeasured?** Name them. Bun lint rejection or parse failure
   can also yield zero findings; unmeasured is not measured-and-clean.

### Keep keyless tests isolated from ambient providers

`eval:*`, `benchmark:*`, live LLM/embedding and official large datasets do not run
in keyless CI. Research tests may verify adapters and scoring contracts, not use
external credentials or promote experiment constants into product defaults.

Tests that launch a daemon or MCP server must call `stripProviderEnv()` from
`tests/helpers/test-env.ts` at module top level, clearing
`NMG_EMBED*` / `NMG_SUMMARY*` / `NMG_JUDGE*`. The daemon inherits the test process
environment; an ambient provider such as `NMG_EMBED_PROVIDER=gemini` makes recall
slow, nondeterministic and dependent on an external service. A test that needs a
provider supplies its environment explicitly.

`tests/support/test-env-guard.test.ts` scans `tests/**/*.test.ts` for daemon-start
paths, including `connectDaemon(`, `StdioClientTransport`, `bin/nmg.mjs`, tutorial
scripts and the pi extension harness. A matching test without a module-top call
fails.

### Interpret coverage concurrency and liveness

The coverage track uses concurrency 2 to avoid memory peaks and false Windows
file-lock failures from c8 instrumentation plus cross-process/SQLite tests.
Ordinary product tests retain concurrency 4. The c8 0.01% line floor checks that
nonzero source evidence exists; it is liveness, not a coverage-quality target.
See [the decision](../../decisions/implemented/2026-09-23-coverage-evidence-liveness.md).
