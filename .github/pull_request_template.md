## Change summary

<!-- Explain in one or two paragraphs what this PR changes and why. Follow the
     proof-before-trust rule in ci-cd-and-quality.md: PR prose is not evidence
     that a change works; the checklist and CI are. -->

**What** (what changed):

**Why** (why it changed / what problem it addresses):

**Changes** (key changes, by file or module):

<!-- For shared changes, research promotion or architecture consolidation, use Changes
     or link the owning decision. Name the contract, callers, chosen boundary and evidence.
     For consolidation, name the trigger, shared semantics, retained differences and migration work.
     For experiment disposition, state where the evidence lives. See skills/repo-development/SKILL.md. -->

---

## Not verified

<!-- State the scope this PR did not verify: routes not run, platforms or
     environments not built or started, build modes not covered, and behaviors
     without reproduction steps. Write None. only when nothing remains
     unverified. This is a scope declaration, not evidence: it cannot replace
     any check, and an all-green gate does not make it unnecessary. -->

**Not verified** (what was not verified):

---

## Completion checklist

<!-- Review each item before merging. GitHub owns PR/CI status; this checklist
     is only a submitter-side preflight. -->

### Local quality checks

- [ ] If dependencies or a lockfile changed: `npm run check:lock` passes, the root `package-lock.json` is synchronized, and `npm audit --omit=dev --audit-level=high` reports no vulnerabilities
- [ ] If a subpackage changed (such as `plugins/dsh/dsh-nmg`): `npm run verify:packages` passes (frozen-lockfile install + build), and `pnpm-lock.yaml`/the lockfile matches `package.json`
- [ ] For documentation changes, `npm run docs:check` was run; decision/design changes follow the doc-maintenance rules
- [ ] List the affected document owners and paths, or explain why none apply.
- [ ] `## Not verified` is filled in (write `None.` if nothing remains); non-trivial changes include a decision record
- [ ] No reproducible build artifacts are committed: do not check in `dist/`, `plugins/dsh/dsh-nmg/lib/`, `src/prompts/nmg-prompts.generated.ts`, or `.nmg-search-scope` (see `docs/decisions/rejected/2026-09-02-track-build-artifacts-in-git.md`)

### RCP (Repository Control Plane)

<!-- See skills/repo-development/references/control-plane.md for command details. -->

- [ ] Before the first substantive write, register an in-flight goal on the `repo-development` board:
      `nmg board put repo-development "goal=…; approach=…; scope=…" --agent <id> --kind goal` (then resolve it)
- [ ] Reconcile the changed route successfully and record evidence:
      `npm run agent:verify -- <path>` (or `nmg-rcp reconcile <contract> --apply --workspace-ready`)
      → `.nmg/verification/latest.json` covers the changed route
- [ ] Commit only files owned by this PR; do not absorb another Agent's staged or working-tree changes
      (check with `git status --short`)

### CI completion confirmation

<!-- Observe the aggregate result through RCP/forge. -->

- [ ] `All checks passed` from `nmg-rcp forge-status --pr <PR number>` is SUCCESS
      (or CI Status Snapshot `.nmg-ci/status.json` has `conclusion: "success"` and `failures: []`)
- [ ] CodeFactor passes
- [ ] The Static job passes (all `verify:static` subchecks + Dependency audit; if the audit fails due to a new upstream advisory, run `npm audit fix`, update and commit `package-lock.json`; do not change the audit threshold)

> CI Status Snapshot is a read-only observation of GitHub status
> (`authority: observation-only`), not authorization or a merge decision;
> merging still requires an explicit action.
