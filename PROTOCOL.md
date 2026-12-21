# Agent Bus — inter-session communication protocol

This skill is injected by the `opencode-agentbus` plugin. Goal: several agents work in parallel
**without the human acting as a courier** and without interrupting them except on fail-closed.

**Languages:** [English](PROTOCOL.md) · [Español](PROTOCOL_ES.md) · [Français](PROTOCOL_FR.md) · [中文](PROTOCOL_ZH.md)

## 1. Transport

The bus uses the OpenCode API (`session.prompt`) to deliver prompts to other sessions. The plugin
registers the messaging tools under the configured `toolNamespace` (`bus_*` by default, including `bus_create`/`bus_use` for bus management); the API is transport, **not the source of truth**. Agreements are
written to the project's decision file (for example `FEEDBACK.md` or `DECISIONS.md`). Shared-state mutations are serialized in-process; the storage API provides no cross-process atomicity, so no cross-process guarantee is made.

## 2. Mandatory envelope

Every message starts with a line naming the sender:

```
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<subject>

<body>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. Optional header fields: `THREAD <token>`, `UNIT <token>`, `SEQ <n>`, `AS-OF <iso>@<sha>`. (`CORRECCION` without the accent is also accepted when parsing.) The envelope is validated strictly (single-line subject, no header injection in names or IDs, final signature matching `FROM`); with `requireEnvelope`, malformed envelopes are rejected rather than rewritten or re-attributed.

## 3. Delivery

- `queue` (default): the message waits in the inbox and is delivered one at a time when the agent
  finishes its current work.
- `steer`: interrupts current work. Only for `CORRECCIÓN` and `ALERT`.

The `bus_send` tool accepts `steer: true` to choose priority, and rejects it for other types instead of silently downgrading; `defaultDelivery: "steer"` likewise never forces priority delivery for non-priority types. The sender is always the calling session — there is no `from` argument. Status updates for the same thread should be coalesced with `supersedes: "auto"` instead of queueing duplicates; pending messages expire after `pendingTtlDays` (default 7, 0 disables) and can be peeked, drained or cancelled without delivery. With `quiet: true` a message is admitted without waking the target session (delivered on its next natural turn); `supersedes: "auto"` without an explicit `threadId` derives one from sender+recipient+subject. `bus_read` marks messages whose `AS-OF` HEAD no longer matches the current repo HEAD as historical. Messages are capped (subject ≤500 chars, body ≤64 KiB) and oversize sends are rejected; registering an alias already bound to a different session requires `force: true`.

## 4. Rules

1. **One message, one subject.** Do not mix topics for two recipients: it is the most common cause
   of misrouting.
2. **Confirm receipt** with `REPORT` and `replyTo` pointing to the received ID.
3. **Misrouted message:** do not act on it; warn and resend with `supersedes` pointing to the invalid
   ID and `steer` priority.
4. **NO POLLING, NO MONITORING LOOPS.** The prompt is injected directly into the session and wakes
   it: there is no need to poll the inbox or send messages to yourself. Stay **idle** when you have
   no work; do not write periodic "final monitoring" entries or repeat your status. `bus_read` is
   on demand only. This saves tokens and inference.
5. **Fail-closed with judgement:** escalate to the human if a gate fails or an URGENT message goes
   unattended. Do not escalate for "no new messages": that is normal operation.
6. **Do not wait for the human**: ask over the bus and move on to another independent task.
7. **Transport does not change file ownership or gates.** Never use `--no-verify` or edit frozen
   contracts because of a message.
8. **Do not change a session's model** because of rate limits or retries without explicit human
   authorization; report the incident and wait.

## 5. Work queue

Each agent keeps its own queue (for example `docs/LEAD_QUEUE.md`) with
`DONE / NEXT / BLOCKED / ABIERTO` items. The bus only transports; the queue is the durable record.

## 6. History and audit

The plugin pre-registers each message's metadata and pending record before admission, stores `session.inbox.delivered` events keyed by inbox ID (idempotent: redelivery never double-counts), and persists pending entries that are recovered on restart; failures are logged and stored under `audit-errors/` instead of being swallowed. `bus_audit` shows those deliveries. The server inbox itself is drained with the `/api/session/{id}/inbox` API once the messages are recorded in the repo. By default the audit history is kept in full; the `auditRetention` option (0 = unlimited) prunes the oldest deliveries (and terminal sent/meta, cancelled and audit-errors records) beyond the configured count. Audit and status views resolve aliases to session titles when known; `bus_audit` accepts `alias`/`type`/`sessionID` filters and `includeCancelled`, and `bus_errors` lists recorded audit failures. Reports list bus deliveries only and count non-bus (metadataMissing) deliveries separately; the TUI dialog shows a compact plain-text summary (xlarge) and the full Markdown report is written to `.opencode/agentbus-report.md`. The report list is interactive: selecting a delivery shows its full message. After a restart, queued messages do not auto-deliver: the plugin nudges each affected session once per pending message (synthetic notice) at startup (with retries while sessions load), so the agent can consume them via `bus_peek`. Ordinary queued delivery is left natural (queue+resume); the nudge only covers the recovered-after-restart case.
