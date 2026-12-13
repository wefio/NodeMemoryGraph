# NMG Agent Guide

This file sets the lightweight discovery rules for working in this repository.
Module lists, commands, implementation status, and environment setup live in
their owning docs rather than here.

## Finding the right context

1. Start from the goal, owning contract, and affected callers. Search for the
   behavior or symbols you need, and follow the
   [development workflow](skills/repo-development/SKILL.md#choose-the-development-path)
   to see whether the task calls for local edits or broader consolidation.
2. Read the instructions along the path you are touching and the nearest
   relevant README. Look up repository Skills by name and description, and
   follow the specialized workflow whenever its stated condition applies.
3. Read the exact contract, code, and tests involved together so you don't miss
   conditions or edge cases. Follow links only when you actually need a missing
   definition, dependency, or obligation — background links aren't reading
   assignments.
4. Stop expanding your search once ownership, affected callers, your next step,
   and how to verify it are clear. Reopen discovery if new findings overturn
   any of those.

## Keeping shared knowledge accurate

Establish facts from the current code and owning docs; use past experiments and
decision records to understand *why* things were built that way. Each rule or
command lives once in its owning doc — link to the owner rather than copying it
across guides. When a change alters behavior, update the existing owner doc
instead of adding a duplicate summary, and leave unrelated working-tree changes
untouched.

Any knowledge the team needs must stay recoverable from the shared repo or an
explicit shared task reference — keep required files out of cache or temp
directories. Local memory, indexes, and past agent sessions are helpful
shortcuts, never the sole source of truth.

## Ownership and judgment

Work from context, not step-by-step control: once the goal and owning contracts
are clear, use your own judgment to carry the change through. If you spot an
obvious local defect along your path — a broken link, stale path, dead script
reference, or misleading comment — fix it on the spot instead of walking past
it. When an issue is larger or carries real risk, fix it only if it fits the
task; otherwise note it clearly or ask before widening scope.
