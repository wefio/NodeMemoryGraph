# Builds and generated artifacts

[简体中文](builds.zh-CN.md) · [Terms used](builds.terms.yaml)

Use Node.js 26, npm and Bun 1.5.0 for development checks. Run `npm ci` at the root using the single `package-lock.json`. The `check`, `check:tests`, `lint` and `format:check` npm scripts call Bun. Node installations and `npm run build` work without Bun. After building, run `npm run test:bun` for shared HTTP, JSON-RPC and SQLite cases.

Configure the formatting hook once per clone: `git config core.hooksPath .githooks`.
The hook runs `bun run format --staged`. Bun stops the commit if a partially
staged file needs formatting. Set aside the unstaged edits first to preserve the intended commit.

Use `bun run test:bun --changed=HEAD` for local feedback and `npm run perf:profile`
for Markdown CPU and heap reports. See [selection and replay](../../../docs/design/ci-cd-and-quality/verification-tracks.md#get-quick-feedback-on-shared-bun-cases).

Regenerable outputs are **not** tracked (see the rejected decision
[Track build artifacts in version control](../../../docs/decisions/rejected/2026-09-02-track-build-artifacts-in-git.md)):

- `dist/` (root tsc build), `plugins/dsh/dsh-nmg/lib/` (tsdown), and
  `src/surface/prompts/nmg-prompts.generated.ts` (from `nmg-prompts.yaml`) are
  gitignored; the tree stays clean only if you never `git add` them.
- A change to `src/` that feeds a generated output is verified by
  regeneration, not by committing the output.

Reproduce locally, in this order:

1. Root package: `npm ci` (or `npm install` when adding a dependency), then
   `npm run build` — regenerates `src/surface/prompts/nmg-prompts.generated.ts` and
   `dist/`.
2. Subpackages with their own lockfile (currently `plugins/dsh/dsh-nmg`, pnpm):
   `cd plugins/dsh/dsh-nmg && pnpm install --frozen-lockfile && pnpm run build` —
   regenerates `lib/`. `npm run verify:packages` runs every subpackage from a
   frozen lockfile automatically.
   Before starting a linked DSH web profile, also follow the adapter's
   [startup prerequisites](../../../plugins/dsh/dsh-nmg/README.md#启动前构建).
3. `npm run check:lock` fails when the root `package-lock.json` drifted from
   `package.json`; fix with `npm install --package-lock-only`.

When a change touches a subpackage's `src/`, `package.json`, or its lockfile,
`npm run agent:verify` covers it through `verify:static` →
`verify:packages`/`check:lock`.

## Read Bun profiles

`npm run perf:profile` runs the SQLite vector index tests in Bun and writes two
local Markdown reports. Each run replaces the previous reports. Check test success
and timestamps before reading summaries. To focus on shared scans, use
`bun run perf:profile --test-name-pattern="queued hybrid"`.

- Read the first 30 lines of `.nmg/profiles/cpu.md` for hotspots before following call chains.
- Read the first 80 lines of `.nmg/profiles/heap.md` for heap size at exit and retained sizes. Look up retainer chains by object ID. Keep the full report local because it may contain sensitive values.

The cases include database setup and teardown. The heap snapshot cannot measure
peak RSS or all native SQLite memory. Keep the runtime and cases fixed for
comparisons and measure Node separately.
