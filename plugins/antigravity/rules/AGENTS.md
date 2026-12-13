# NMG Memory Discipline

- Treat automatic recall and `nmg_search` results as candidate pointers, not verified truth or complete evidence.
- Before relying on recalled facts or answering history-dependent questions, inspect relevant records with `nmg_get` (passing `activeGraphId` from search results when available) and verify volatile details against current files or tools.
- Save confirmed, durable facts, user preferences, architectural decisions, constraints, and reusable insights with `nmg_remember` without waiting for an explicit "remember" request; never store secrets or unverified speculation as settled fact.
- Use `nmg_state` (`space="ag"`) to maintain structured active working state for complex tasks, and `space="board"` only for temporary cross-Agent coordination.
- Activate the bundled `nmg-memory` skill whenever detailed write attribution, recall escalation, or NMG daemon operation references are needed.
