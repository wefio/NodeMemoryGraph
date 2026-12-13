# NMG for Antigravity

[中文](README.zh-CN.md)

This plugin bundles NMG memory/state MCP tools, always-on memory discipline
rules, the `nmg-memory` skill, and native lifecycle hooks for Antigravity
(`SessionStart`, `PreInvocation`, `PostToolUse`, `Stop`). Node.js 24+ must be on
`PATH` and a compatible local NMG daemon must already be running. The bundled
client has no runtime dependency on this checkout or `node_modules`.

## Build and install

From the repository root:

```text
npm run antigravity:build -- --output ./releases/antigravity
```

Copy or stage `./releases/antigravity/plugin/` into `~/.gemini/config/plugins/nmg/`
(or package a `.tgz` with `npm run antigravity:package -- --output ./releases/antigravity`).
Antigravity discovers `plugin.json`, root `hooks.json`, `mcp_config.json`,
`rules/AGENTS.md`, and `skills/nmg-memory/SKILL.md` automatically.

## Lifecycle behavior

- `SessionStart`: injects carried `ag` working state if present.
- `PreInvocation`: gates on `invocationNum === 0` (so follow-up tool rounds inside
  the same turn are not re-injected), reads `ag` state, runs automatic recall
  with `prepareContextSurface`, and optionally injects board notices and commit
  nudges.
- `PostToolUse`: observes built-in tool executions and errors (`toolCall` +
  `error`), deduplicated by `toolCall.id`.
- `Stop`: records answer attribution on normal completion (`NO_TOOL_CALL`) using
  a bounded tail read of `transcriptPath`, cancels turn traces on
  `USER_CANCELED`/`ERROR`, and can issue one `decision: "continue"` notice when
  coordination has pending board items (`continuationActive !== true`).

## Coexistence with Magpie

If you use Magpie as your gateway/Library control plane:

- Keep NMG enabled in Magpie Library for harnesses that lack native NMG hooks,
  and uncheck Antigravity for NMG MCP in Magpie Library if you want Antigravity
  to use this plugin's bundled `mcp_config.json` without duplicate `nmg_*` tools.
- When routing Antigravity traffic through Magpie with `plugins/magpie` loaded,
  configure `nativeCapabilities` so gateway hooks do not duplicate native
  lifecycle recall.
