# Declaration-driven adapter capability assembly

[中文](adapter-capability-assembly.zh-CN.md) · [Terms](adapter-capability-assembly.terms.yaml)

**Status:** current
**Authority:** [Harness integration](harness-integration.md)

## Purpose and scope

This assembly lets a thin adapter acquire shared NMG behavior by providing
executable host bindings and selecting capabilities. It addresses omitted tool
registration, repeated lifecycle wiring and incomplete adapter inventories.
The executable initial slice below runs inside existing plugin entry points.
It adds no scheduler or plugin loader. The broader composition design and names
remain open to adjustment.

## Executable assembly

Each public entry has a [JSON capability manifest](../../../src/integration/adapter-manifests).
[`adapter-capability-catalog.ts`](../../../src/integration/adapter-capability-catalog.ts)
validates each manifest against the shared JSON Schema. The schema's capability
IDs match the executable registry. Each entry consumes its manifest through
[`assembleAdapterCapabilities`](../../../src/integration/adapter-capability-assembly.ts)
and supplies executable native bindings. This catalog describes assembly coverage;
the [host matrix](../harness-capability-matrix.md) retains overall host coverage.

The shared modules install the memory tools (`search`, `get`, `remember`),
state and Lab tools, recall preparation, owner-state projection, tool-result
observation, diagnostic attribution, board delivery and passive completion nudges.
Each entry selects only its implemented bindings. Kimi currently assembles its
shared nudge; its older board poller is still native code. MCP assembles explicit tools. The Codex package binds the shared tool server per
native request and assembles its context, state, observation and prompt-time board
hooks. Its [package guide](../../../plugins/codex/README.md) owns installation and
session-generation behavior. Magpie remains a separate target.

The assembler validates every required binding before registration. Missing
tools, missing lifecycle bindings and duplicate capabilities fail setup. Disabled
modules are explicit and execute no binding. Installers can return native cleanup callbacks
or promises; asynchronous hosts await `ready`. Failure releases accepted
registrations, including callbacks accepted after disposal. `dispose()` releases
registrations once, and `describe()` reports pending, assembled, disabled, failed
or disposed states. These are assembly states, not live-hook or enabled-state
certificates. Endpoint methods, session ownership and writer fences are still
checked by the existing operation paths.

`state.ag` and `state.board` compose one `nmg_state` tool. The
[`state-tool.ts`](../../../src/integration/state-tool.ts) definition owns the
input schema, operation validation, bound RPC arguments, writer fence capture,
board read effects and rendering. The native registration receives the shared
definition once. The host supplies session identity, transport, and the board
identity and read effects it supports. Disabling coordination omits the board
space and its operations from the registered tool.
`lab` uses the same native registration with the shared
[`lab-tool.ts`](../../../src/integration/lab-tool.ts) schema, validation and
invocation. Its fallback arguments belong to the shared definition.
[`get-tool.ts`](../../../src/integration/get-tool.ts) owns exact lookup, disclosure
folding, rendering, and CLI fallback arguments. Hosts supply project scope and
native attribution or observation bindings. The [shared Search tool](../../../src/integration/search-tool.ts)
owns explicit retrieval inputs, disclosure, diagnostics, and candidate rendering.
Hosts bind their recall-flow and controller options and observe the output when needed.
The [shared Remember tool](../../../src/integration/remember-tool.ts) validates
and routes saves, memory lifecycle actions, feedback, and claim outcomes.
Pi binds exact excerpts from native session history. DSH and MCP can record
independent task outcomes, and OpenCode omits the claim outcome action.
The shared tool supplies fallback command arguments when the command can carry
the requested provenance. Hosts select and execute the transport.
The optional reasoning scratchpad and daemon health tool also use the shared
registration. Pi keeps the scratchpad opt-in, and DSH supplies its native
daemon address for health output.

Tool registration intersects native bindings with the connected daemon's
`hello.methods`. The search schema also uses `hello.searchParameters` when
the endpoint supplies it. The `nmg_remember` action enum is derived from the
same method list. Synchronous hosts can read the catalog published in the local
daemon lease. Earlier daemons and offline startup use the host declaration
when endpoint discovery is unavailable. Requests still pass the daemon's
validation and session checks.

Use `nmg status --json` and read `rpcRejections` to find rejected calls that
reached the daemon. Counts are grouped by RPC method, protocol error code and
known parameter name, with the latest timestamp. The daemon stores these
aggregates in `<database>.rpc-rejections.sqlite` across restarts. The file
contains no request values, payloads, session IDs or error messages. Unknown
method names share one counter. Client-side schema validation happens before
the daemon and contributes no RPC count.

Native admission, cancellation, deadlines, generation fences, committed-answer
boundaries and enqueue receipts remain in their adapters. Pi/OpenCode/DSH call
the same assembled observation implementation after normalizing native events.
DSH retains its per-session queue and endpoint liveness checks. Preparation does
not write a delivery receipt or authorize a memory claim.

The entry-point contract test discovers conventional public plugin entries,
resolves the Pi manifest wrapper and checks DSH/MCP entries against the catalog.
It also verifies that each descriptor is consumed by its entry point. Controlled
host and MCP regression tests exercise actual tools and context behavior.
Pi, OpenCode, Codex MCP, Claude MCP and DSH run the same
[`agentActivity` contract](../../../tests/helpers/agent-activity-contract.ts)
through their registered state tools. Each harness supplies its invocation.
They also run the same [Search](../../../tests/helpers/search-tool-contract.ts),
[Get](../../../tests/helpers/get-tool-contract.ts), and
[Remember](../../../tests/helpers/remember-tool-contract.ts) contracts.
The retained
[native recheck](../../experiments/runtime/native-plugin-capabilities-2026-11-12.md#capability-assembly-recheck-2026-11-13)
exercises installed DSH services and a private OpenCode HTTP host with a loopback
model, including deferred tool transformation and compaction recovery. It does
not cover full DSH Agent execution, production providers or live idle wake.

The shared layer provides tool/action contracts, Agent Surface rendering,
`SessionRecallFlow`, `RecallBudget`, context preparation and endpoint/session
binding. Hosts translate native registration and lifecycle signals.
`HarnessConnection` negotiates service methods and capabilities. Context
injection requires a native host binding.

## Three responsibilities

| Owner | Declaration and executable responsibility |
| --- | --- |
| Shared NMG capability | One implementation, its required ports, service operations, lifecycle semantics, output/budget rules and contract checks |
| Thin host adapter | Versioned bindings to native tool registration, admitted turns, context delivery, final tool results, completion and wake interfaces that it actually implements |
| Bound session | Resolve available capabilities from the bindings and endpoint, then apply configured enablement and select one effect owner per operation |

For example, adding a shared feature should make it available to every adapter
whose existing bindings satisfy its requirements. Those adapters should not need
another copy of the feature's orchestration. Host-specific missing ports still
need implementation; a boolean declaration cannot create a native hook.

Declaration or configuration changes can activate installed implementations.
New shared runtime code still requires loading a compatible version. Updating
daemon declarations alone does not update a bundled DSH plugin or an already
running OpenCode plugin.

| Example feature | Required binding shape | Remaining semantic distinction |
| --- | --- | --- |
| Explicit memory/state tools | Tool registration, authenticated endpoint and session binding | Tool availability does not provide automatic context carriage |
| Automatic recall | Appropriate admission signal, context insertion and bound scope | A gateway request is not necessarily a new user turn |
| Maintained-state carriage | Owner-state access and an admitted complete-body context path | Preparation and final delivery remain distinct |
| Tool observations and answer attribution | Bound final-result/committed-answer events | A pre-execution reminder is not a final tool result or claim witness |
| Board delivery | Local board access and supported host enqueue | Next-prompt delivery and idle wake are separate capabilities |

An illustrative binding can name `tools.register`, `turn.admit`,
`context.prepare`, `tool.result` and `execution.end`. NMG attaches the existing
shared flows to those ports and publishes the resolved tool/capability surface.
These names are examples, not a proposed API that adapters may call today.
Start with a small binding object and ordinary functions, rather than a general
workflow engine or another scheduler.

## Resolve behavior rather than trust a label

A capability description can distinguish declared support, completed assembly,
session enablement and validation evidence. Missing bindings, incompatible
versions, an unavailable endpoint or a host-disabled hook explain why a feature
is unavailable. A declared or assembled feature is not automatically a tested
or enabled feature.

Check the service's advertised methods and the host's actual installed bindings
together. Re-evaluate at a new session generation or reconnect. The descriptor
does not grant authentication, writer authority or hook trust. In particular,
Codex plugin support and a verified NMG Codex hook package are separate facts;
missing NMG delivery is not a host restriction.

Keep the existing union of providers. Native plugins, MCP, event hooks, CLI and
Magpie can contribute ports where a trusted mapping joins the same authorized
session/scope. Selecting a provider does not remove another plugin's complete
implementation. Failure to establish the mapping leaves a documented gap instead
of silently sharing AG IDs, repeating effects or converting request-time notices
into purported idle wake.

## Inventory, usage guidance and checks

The catalog supplies declarations and machine-readable assembly diagnostics.
Automatic generation of the overall capability matrix remains a target.
Generated capability summaries should link to maintained host setup instructions and
scoped validation evidence. Installation commands and host-specific caveats
remain at their current owners rather than being inferred from capability names.

Useful checks include missing required ports, incompatible service methods,
declared tools absent from the host catalog, no event activation, canceled/late
preparation, incorrect session generation and duplicate ownership across providers.
Real host activation remains a separate proof from descriptor/type validation.
An unregistered adapter must surface as an inventory error, not disappear from a
matrix because an author forgot a column.

The remaining work is cross-provider session composition, per-operation effect
ownership, automatic matrix generation and migration of legacy local policies
such as Kimi's board poller. Those are not implied by local assembly. Keep current
adapters usable and require scoped equivalence evidence before migrating further
behavior. The current
[usage guide](../../../skills/nmg-memory/references/adapter-usage.md) documents
the actual connections.
