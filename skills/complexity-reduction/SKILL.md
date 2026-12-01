---
name: complexity-reduction
description: Reduce cyclomatic complexity in NMG code (CodeFactor Complex Method, or local scripts/check/complexity-gate.ts). Use when a method is flagged as too complex, or before committing code that grows a method's branching.
---

# Complexity reduction

[简体中文](SKILL.zh-CN.md) · [Terms used](SKILL.terms.yaml)

Cyclomatic complexity counts linearly independent paths through a method: every
`if`, `else if`, `for`, `while`, `case`, `catch`, `&&`, `||`, and `?:` adds one.
High complexity means many paths to test and maintain. CodeFactor enforces a
threshold on the PR diff; the local
[`complexity:gate`](../../package.json) does the same before push.

## When to use

- CodeFactor reports `Complex Method` on your PR.
- `npm run complexity:gate` fails (a changed method grew, or a new method
  exceeds the cap).
- You are about to add branching to an already-large method.

## Diagnose first

Identify which methods are over the threshold and whether you introduced them:

```text
npx eslint --no-config-lookup --format json \
  --rule '{"complexity": ["error", 15]}' <file>                 # per-method complexity

git show <base>:<file> | npx eslint --no-config-lookup --format json \
  --stdin --stdin-filename <file> --rule '{"complexity": ["error", 15]}'   # baseline (was it already complex?)
```

Rule-only runs must pass `--no-config-lookup` (ESLint 9 otherwise merges the
repo config into the run) and `--format json` (the text formatters are not
stable to parse).

### Baseline gotcha: the gate is self-referential on main

When auditing a landed change, select its pre-merge baseline explicitly. For
example, on a merge commit use `npm run complexity:gate -- --base HEAD^1`.
The default baseline still measures uncommitted edits against main.

The gate measures branching within methods. Check first whether the branching
comes from repeated policy, extra state or mixed responsibilities. Extract a
helper when it clarifies a responsibility or dependency. Use the
[development workflow](../repo-development/SKILL.md#choose-the-development-path)
for shared and cross-module changes. If CodeFactor separately reports a
pre-existing method, inspect its finding and record the scope in verification.

## Choose a repair

- Use guard clauses when they expose a failure boundary and leave a clear main path.
- Extract a responsibility with a useful contract. Keep dependent steps together
  when splitting them would hide data dependencies.
- Use a lookup table when alternatives already come from the same data contract.
- Simplify syntax when it improves reading and preserves behavior. A lower
  score from moving the same branches is weak evidence of a better design.

The shared-scope observer's `collectScopePaths` cleanup is an example. Early
returns clarified tool and service prerequisites. Extraction and dispatch have
separate roles, and recording stayed with the caller.

## Verify

Run the affected contract or behavior tests and `npm run complexity:gate` against
the intended baseline. For a change crossing boundaries, review the caller
contracts with the [development workflow](../repo-development/SKILL.md#choose-the-development-path).
