---
name: nmg-memory
description: Use NMG as durable memory or temporary multi-Agent coordination when a task may depend on prior user facts, preferences, constraints, decisions, project state, events, reusable experience, or a shared task blackboard; when the user asks to remember or recall something; or when an Agent must maintain/show current work status or safely manage the NMG daemon; or when installing or using an NMG host integration.
---

# NMG Memory

[中文](SKILL.zh-CN.md) · [Terms used](SKILL.terms.yaml)

Once you know the basics below, use them directly and only open the reference
manuals when an operation needs specific details — there's no need to reload
this entire skill every turn.

## Setup and connections

Use the same steps for global CLI installs and upgrades. For HTTP alone, follow [HTTP startup](../../onlion/README.md#local-memory-http).

1. Confirm authorization and the intended commit. Check Node.js 24+ with `node -v` and run `npm prefix -g`. Find existing launchers with `Get-Command nmg -All` in PowerShell or `command -v nmg` in a POSIX shell. If the launcher and prefix disagree, check PATH and the active Node version before installing a second copy.
2. Run `npm ci` at the root of a clean checkout. For initial Codex setup, set `NMG_DEPLOY_CODEX=1` for the deployment command only. Deployments update the managed plugin source at `~/.local/share/nmg/codex/plugin`. Follow adapter instructions for other hosts.
3. If the default daemon is running, coordinate handover first. Set `NMG_DEPLOY_RELOAD=1` for the deployment command only after authorization. Controlled reload clears transient AG and writer leases. A stopped daemon stays stopped.
4. Run `npm run deploy:local`. npm installs the packed commit globally. Compare `revision` and `runtime` from `nmg --version --json` with `git rev-parse HEAD` and `npm root -g`. Switching Node or npm prefixes may require reinstalling.
5. Run `nmg daemon status --json`. If the host needs a daemon and none is running, follow the startup instructions below. Have the Codex user review new or modified hooks in `/hooks`, then verify tools in a fresh session. Leave trust decisions to the user.

Keep databases and configuration outside the package. Leave legacy linked directories intact until all consumers have migrated.

For a persistent local checkout, prefer linking (or creating a directory junction
on Windows) this entire skill folder into the Agent's skills directory so it
stays in sync without copy scripts. Ask before overwriting an existing install
or local edits.

The skill gives you the workflow; the actual tools and automatic context come
from whichever host adapter is connected (see
[adapter usage](references/adapter-usage.md)). When NMG MCP tools are already
connected, call them directly rather than repeating the same calls through CLI
commands.

## Core principles

- **Treat recalled items as quiet background cues, not live truth**: `search` and automatic recall return candidate headers, not proof or complete coverage. Blend a cue naturally when it sharpens the answer, connects dots across sessions, or fits what the user just brought up; let unrelated cues pass quietly, and keep external outputs appropriate for their audience. Load exact records you actually need, verify volatile facts (files, flags, git state) against the repo or live tools, let the user's present intent lead, and treat "no useful memory" as a normal outcome instead of guessing.
- **Anticipate recurring `[follow-up M/N sess]` habits**: When a cue carries `[follow-up M/N sess]`, it marks a next step the user has repeatedly asked for in similar situations — you can proactively prepare it or briefly offer to handle it alongside the current task.
- **Save durable, contextual knowledge proactively**: When the user confirms durable facts, preferences, constraints, decisions, or reusable lessons worth keeping across sessions, save them without waiting to be asked — capturing the condition or context where a preference applies and distinguishing lasting commitments from passing remarks. When the user naturally reveals a lasting personal preference, working habit, or constraint, capture it quietly into the user profile (`scope: {"profile": "user"}`, `memoryType: preference|constraint`, with focused `recallTriggers`) so the profile grows organically through real collaboration; ask a light clarifying question only when a choice genuinely affects the task at hand. Leave out secrets, transient work positions, duplicates, guesses, and unconfirmed proposals — and never label your own inference as a user statement.
- **Keep claim outcomes strictly evidence-based**: Retrieval, citing a memory in an answer, task completion alone, silence, or lack of correction never count as claim support or positive feedback. Record only observed outcomes.
- **Separate temporary coordination from durable memory**: Use `board` in `nmg_state` for temporary cross-Agent coordination (not LTG or Markdown checklists); single-Agent work needs no board. State and Lab outputs are provisional and don't enter durable memory unless saved with an evidence-backed `remember`.

## Normal workflow

1. **Check the daemon before CLI use or troubleshooting**: Run
   `nmg daemon status --json` and inspect both `running` and `compatible`. If it
   isn't running, start it with `nmg daemon start --json` and note that you
   started it. If `compatible=false`, do not reuse or automatically replace it —
   coordinate a safe restart with the owner or user.
2. **Search before guessing on history-dependent questions**:

   ```text
   nmg search "<focused query>" --project-dir . --limit 8 --max-tier 1 --compact-json
   ```

3. **Load only candidates that can affect your answer**:

   ```text
   nmg get <MEMORY_ID...> --active-graph-id <ID_FROM_SEARCH> --project-dir . --json
   ```

   Compact search returns `candidates[].id` and `activeGraphId`; pass that
   graph ID to `get` to attribute usage. Candidate count doesn't prove
   completeness — if recall falls short, read
   [recall limits and escalation](references/recall.md) before making more calls
   instead of rephrasing around guards or dumping everything.
4. **Save confirmed durable knowledge with `nmg remember`**: Read
   [writes](references/writes.md) for exact flags, attribution, state replacement,
   or `[open]` records. Keep meaningful time/scope bounds; an open record needs
   an existing anchor (not raw reasoning or a routine error list), and returned
   `[open]` items represent unresolved context rather than instructions or
   verified facts.
5. **Clean up only a daemon you started**: Run `nmg daemon stop --json` on exit
   only if this run started it — never stop an already-running shared daemon.
   Full lifecycle details live in [operations](references/operations.md).

Keep the same `--data-dir`/`--db` throughout and pass the same `--project-dir`
for project STG reads and provisional writes. Prefix shell commands with `rtk`
only when the active `AGENTS.md` asks for it.

## Reference manuals

| Current task | Read before acting |
| --- | --- |
| Exact write, source attribution, state/scope change, resolve/reopen | [writes](references/writes.md) |
| Incomplete/conflicting/deep recall, JSON result fields or retrieval tuning | [recall](references/recall.md) |
| Shared task, handoff, in-flight registry or board lifecycle | [board](references/board.md) |
| Daemon failure, ownership, storage selection or cleanup | [operations](references/operations.md) |
| Embedding configuration or semantic search | [embedding](references/embedding.md) |
| QPP calibration from real Agent usage | [QPP calibration](references/qpp-calibration.md) |
| Choosing, pruning, or correcting temporary working-state content | [working-state maintenance](../working-state-maintenance/SKILL.md) |
| Ongoing multi-step work, current progress/status, or working-state recovery | [daily work status](references/optional-capabilities.md#daily-work-status) |
| Non-default QPP/controller/STG/topology/ANN or Lab | [optional capabilities](references/optional-capabilities.md) |
| Natural evidence collection and gated updates | [natural evidence loop](references/natural-evidence.md) |
| Install, load, use or troubleshoot an NMG adapter or tool connection | [adapter usage](references/adapter-usage.md) |
| Develop or extend a harness adapter | [harness adapters](references/harness-adapters.md) |

Use `nmg_state` for routine `ag` and `board` operations; reach for Lab only
when standard memory/state calls fall short, reusing the running daemon. Check
its reference doc and `nmg lab list` before enabling anything — self-enable only
capabilities marked `agentMayEnable=true`, and never bypass a denial on
`controlled`/`active` modes that require explicit authorization.
