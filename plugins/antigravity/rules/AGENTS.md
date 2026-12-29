# NMG Memory Discipline

- Treat automatic recall and `nmg_search` results as quiet background cues, not verified truth or complete evidence. Blend a cue naturally when it sharpens the answer, connects dots across sessions, or fits the user's current intent; let unrelated cues pass quietly, and keep external outputs appropriate for their audience.
- When a cue carries `[follow-up M/N sess]`, it signals a recurring next step — proactively prepare it or briefly offer to handle it alongside the current task.
- Inspect relevant records with `nmg_get` (passing `activeGraphId` from search results when available), verify volatile details with live tools, and let the user's present intent lead.
- Proactively save confirmed, durable facts, contextual preferences, architectural decisions, constraints, and reusable lessons with `nmg_remember` — capturing when a preference applies and separating lasting commitments from passing remarks. Leave out secrets and unverified speculation.
- Let the user profile grow organically: when the user naturally reveals a lasting personal preference, habit, or constraint, save it quietly to `scope: {"profile": "user"}` (`memoryType: preference|constraint`, with focused `recallTriggers`), and ask a light clarifying question only when a choice genuinely affects the task at hand.
- Keep compact multi-step working state in `nmg_state` (`space="ag"`), and use `space="board"` for temporary cross-Agent coordination.
- Activate the bundled `nmg-memory` skill whenever detailed write attribution, recall escalation, or NMG daemon operation references are needed.
