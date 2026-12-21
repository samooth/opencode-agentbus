# opencode-agentbus

A **portable** agent-to-agent messaging protocol for OpenCode V2 sessions. It came out of a real
workflow where several agents work in parallel and talk through the API instead of using
the human as a courier. No polling, no monitoring loops: an injected prompt wakes the target session.

**Languages:** [English](README.md) · [Español](README_ES.md) · [Français](README_FR.md) · [中文](README_ZH.md)

**Author:** Tomás Díaz <tomas@bsv.direct> · License: MIT

## Install in any project

Option A — published package (recommended):

```bash
npm install opencode-agentbus
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-agentbus"]
}
```

Option B — local plugin (copy or clone this repo into the project):

```text
your-project/.opencode/plugins/agentbus/   # this repo, with src/index.ts and PROTOCOL.md
```

Option C — from `opencode.jsonc` with a path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-agentbus"]
}
```

Options:

```jsonc
{
  "plugins": [{
    "package": "opencode-agentbus",
    "options": {
      "aliases": {
        "lead": "ses_...",
        "beam": "ses_...",
        "particle": "ses_..."
      },
      "defaultDelivery": "queue",
      "requireEnvelope": false,
      "injectInstructions": true,
      "registerSkill": true,
      "registerCommands": true,
      "audit": true,
      "auditRetention": 0,
      "rulesLocale": "es",
      "toolNamespace": "bus"
    }
  }]
}
```

If you do not pass `aliases`, register them at runtime with `bus_alias`. To obtain session IDs:
`opencode api get /api/session`. The sender is always the calling session: there is no `from` argument, caller-less sends fail closed, and the deprecated `self` option is ignored. `aliases` only applies while the active named bus has no stored members yet. Tool names follow `toolNamespace` (`bus_send`, … by default). `auditRetention` defaults to `0` (keep everything); a positive value prunes the oldest audit entries beyond that count across the delivered, sent (terminal only), cancelled, meta and audit-errors records. `requireEnvelope: true` rejects prompts that are not valid bus envelopes instead of wrapping them.

## Tools

| Tool | Use |
|---|---|
| `bus_send` | Send a message with an envelope (sender = calling session; `steer: true` only for `CORRECCIÓN`/`ALERT`, rejected otherwise) |
| `bus_read` | Read the full text of bus messages already delivered to a session (alias must exist; `limit` 1–100, default 8) |
| `bus_inbox` | List messages in the plugin's persisted pending registry, not yet delivered (on demand, no polling) |
| `bus_peek` | Show bodies of pending (not yet delivered) messages |
| `bus_drain` | Withdraw pending messages without delivering them |
| `bus_cancel` | Withdraw one pending message by ID or thread |
| `bus_directory` | List aliases and sessions in the project |
| `bus_alias` | Register alias → session ID (persistent) |
| `bus_disconnect` | Disconnect an alias from the active bus (or from `bus` if provided); fails if the alias is absent |
| `bus_status` | Healthcheck: active, aliases, counters, pending, audit errors and configuration |
| `bus_audit` | Show deliveries captured by the plugin, with session titles (filters: `alias`, `type`, `sessionID`; optional `includeCancelled`) |
| `bus_errors` | Show recorded plugin audit errors (most recent first) |
| `bus_connect` | Connect a session to a named shared bus with alias and role |
| `bus_use` | Select the active bus for this project (fails without changes if the bus does not exist) |
| `bus_buses` | List named buses and their members |
| `bus_create` | Create an empty named bus (does not activate it) |
| `bus_setup` | Register an alias from a `sessionID` (or a cached index), alias and role |

The plugin also registers the `agent-bus` skill (`autoinvoke: false`, load it with `@agent-bus`)
and **one** injection of the rules into each session's context. The only slash commands are
`/bus-connect`, `/bus-setup` and `/bus-report`. Do not duplicate the protocol in project skills:
the plugin owns transport, and the project's decision file owns the agreements.

## Interface for the human

**Sender:** resolved from the calling session's alias (or its `sessionID` if it has no alias); it is never silently attributed to the configured `self`. Each audit entry records `from`, `to`, `type`, `subject`, `id` and timestamp.

The TUI part (`./tui`) provides two modal slash commands: they open dialogs, never write data into
the conversation and consume no inference.

- **`/bus-setup`** — numbered list of root sessions; the person picks a session, alias and role
  (`lead`, `dev` or `reviewer`). The same modal can view current aliases, inspect the members of any bus, create a new bus,
  show the full report and disconnect an alias. Members living in other projects, worktrees
  or subagent sessions are resolved by ID, so they are identified too. Subagent sessions are excluded, already-connected ones are marked and the
  order is stable.
- **`/bus-report`** — full state: active bus, aliases/roles, counters and recent deliveries (compact plain-text dialog summary with dates; select a delivery to read its full message; full report written to `.opencode/agentbus-report.md`).
  `audit` is the deliveries-only subset of this report.

`/bus-connect <bus> <alias> <role>` connects the calling session to a named shared bus.

For external tools, the plugin exposes an RPC with `overview`, `setAlias`, `disconnect`, `audit`
and `report`:

```bash
opencode api post '/api/rpc/agentbus/report?location[directory]=/path/to/project' \
  --data '{"input":{"format":"md"}}'
```

Roles are information for humans and clients; transport is still the protocol envelope and does
not change file ownership or gates.

## Named shared buses

A bus is identified by name (for example `my-team`) and can have members from several projects.
Each member connects with an alias and a role:

```text
/bus-connect my-team lead lead
```

The tools `bus.create`, `bus.connect`, `bus.use`, `bus.buses` and `bus.disconnect` (with `bus`) manage membership. The **active bus** is stored
per project; bus members are stored globally, so another project can call `bus.use("my-team")` and
talk to the same aliases. Counters and audit stay separated per project. Legacy per-project entries written under the old key format are still read as a fallback and merged into audits; new writes use a hashed key derived from the full canonical project directory, so directories differing only in punctuation no longer collide. Membership is per bus: the same session can belong to several buses under different aliases, and moving a session means registering it in the new bus and disconnecting it from the old one with `bus.disconnect` + `bus`. `/bus-setup` shows the active bus in its title, lets you switch the active bus, and asks for the target bus when adding a session.

## Message

```text
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<subject>

<body>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. Optional header fields: `THREAD <token>`, `UNIT <token>`, `SEQ <n>`, `AS-OF <iso>@<sha>`.

## Golden rules

1. One message, one subject.
2. Confirm with `REPORT` + `replyTo`.
3. Misrouted message → `CORRECCIÓN` with `supersedes` and `steer`.
4. **NO POLLING**: do not scan the inbox or write periodic status entries. Stay idle until a prompt
   arrives; use `bus_read` only on demand.
5. Escalate only on failed gates or unattended URGENT messages, never on normal silence.
6. The API is transport; the project's decision file is the source of truth.
7. Do not change a session's model because of rate limits without the human's authorization.

The full protocol is in [PROTOCOL.md](PROTOCOL.md).

## Development

```bash
npm install
npm run typecheck
npm test
```

Requires `@opencode/plugin` 2.4.6. The pending server inbox is not exposed in the plugin SDK: `bus_read` returns the full text of delivered bus messages from the transcript (default last 8, `limit` clamped to 1–100), and `bus_inbox` lists the plugin's own persisted pending registry (recovered on restart), not the server inbox; to drain the server inbox use the HTTP API `DELETE /api/session/{id}/inbox/{inboxID}`. With `requireEnvelope: true`, prompts that are not valid bus envelopes are rejected instead of being wrapped, and a locally composed envelope must carry the composing session as `FROM`. Shared-state mutations are serialized in-process; the storage API offers no cross-process atomicity, so no cross-process guarantee is made.


## Troubleshooting

- **The TUI part does not load (`Cannot find package 'solid-js'`)** — install the peer dependencies
  explicitly: `npm install solid-js @opentui/core @opentui/solid`. npm normally installs them
  automatically; this only happens with `legacy-peer-deps=true` or npm < 7.
- **`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` on a plain `node` import** — entrypoints are
  TypeScript by design, as in OpenCode's plugin contract. Load the plugin from OpenCode (Bun/tsx),
  not directly with `node`.
- **`RPC is unavailable: agentbus` right after server startup** — plugins load asynchronously.
  Wait a moment and retry.
- **`rpc.unavailable: agentbus` in the TUI** — the RPC is registered per location. Add the plugin to `~/.config/opencode/opencode.jsonc` (applies to every project) or to the project's `opencode.json(c)` — `cli.json` only loads the TUI part — and restart. An HTTP call without `location[directory]` also returns `rpc.unavailable`; that is expected.

The lockfile uses `overrides` to pin `glob`, `minimatch`, `cross-spawn` and `tar` to patched versions while transitive ranges in the tree still request vulnerable ones. `npm audit` reports 0 vulnerabilities.
Overrides apply to this repo; npm consumers resolve their own dependency tree.
