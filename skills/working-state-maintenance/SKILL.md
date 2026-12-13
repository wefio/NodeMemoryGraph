---
name: working-state-maintenance
description: Maintain a compact temporary working state during multi-step work, task changes, handoffs, or recovery. Use when updating current progress, correcting stale status, or when the user asks to 维护工作状态、精简进度、更新当前状态 or continue an interrupted task. Not for durable memory capture or a new task execution engine.
---

# Working-state maintenance

[简体中文](SKILL.zh-CN.md) · [Terms used](SKILL.terms.yaml)

Keep `working_state` as the smallest honest snapshot that lets someone else (or
you after compaction) pick the next step from real evidence. It is neither a
logbook nor proof that anything passed. You don't need to read a task-semantics
design doc to maintain it.

## How to update the snapshot

1. **Align with reality first**: Reconcile what's written with the latest user
   request and actual tool results — only open another file if you need to settle
   a missing or conflicting fact. When the user switches tasks, replace the old
   status cleanly instead of carrying stale pending steps forward or inventing a
   semantic task ID.
2. **State verification honestly**: Check completion claims against real exit
   codes, assertions, and scope. A tool call returning, a process running, or a
   file existing doesn't mean a check passed — keep planned, implemented,
   verified, and unresolved work distinct, and never turn a targeted test pass
   into "all checks passed".
3. **Keep only what changes the next step**: Drop superseded notes, resolved
   blockers, and raw runtime chatter (keep a PID or test count only while a live
   decision depends on it). Never drop a constraint, permission limit,
   unresolved blocker, or evidence pointer just to hit a line count.
4. **Rewrite whole, using only the fields you need**: Pick only the fields the
   task actually uses (`goal`, verified progress, current step, next action,
   blockers, constraints, evidence). A short task can be a single sentence;
   write only when the state materially changes, and when finished leave a concise
   outcome + limits/evidence pointer rather than a narrative.

In NMG, use `nmg_state` (`space=ag`) with complete-text `replace`; the shared
`memory_policy` owns lease lifecycle and recovery rules. Check
[working-state operations](../nmg-memory/references/optional-capabilities.md#working_state-operations)
only if you need operation or binding details. Never put secrets or hidden
reasoning into `working_state`, and don't build a second store for it.

## Respect existing task contracts

When a task already has a governing contract or board entry, that owner decides
what is approved — a sentence in `working_state` can't approve a deliverable,
grant a lease, or clear dependencies. Don't create a run, Task IR, or board
entry just to track single-Agent progress.

[Task-unit semantics](../../docs/design/task-unit-semantics.md) is optional
background for governed multi-Agent work, not a prerequisite here.

## Quick review examples

- A targeted check exited 0 while the full suite hasn't run → record the exact
  targeted scope and remaining checks, not "all checks passed".
- A probe exited 1 after writing output → record the failure/uncertainty, not
  "verified".
- A blocker cleared and the user switched tasks → drop the old blocker and
  pending steps; keep only constraints relevant to the new task.
- A long snapshot ends with an active permission boundary → trim old history,
  never truncate blindly from the bottom and drop the constraint.
