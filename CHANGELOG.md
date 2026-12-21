# Changelog

All notable changes to opencode-agentbus are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
versioning follows [Semantic Versioning](https://semver.org/).

## [0.5.0] - 2026-12-21

### Changed

- Ordinary queued delivery is left natural: the per-turn idle nudge was removed
  (it defeated `quiet`); the stranded-pending nudge now runs only at startup.

### Fixed

- TUI RPC calls fall back to `process.cwd()` when the TUI context has no
  location, avoiding `rpc.unavailable: agentbus`; the error dialog now explains
  the per-location registration when it still happens.

### Added

- Bus members living in other projects, worktrees or subagent sessions resolve
  their session title by ID (`session.get`) and are shown everywhere (overview,
  status, reports, audit); `/bus-setup` gains a "view members of a bus" dialog
  listing alias, role, title and sessionID.
- Create a bus directly from the `/bus-setup` bus picker (new RPC `createBus`): the
  bus is created empty and activated.
- TUI polish: the `/bus-setup` menu is grouped by category (GESTIÓN / CONSULTA /
  SALIR), the bus picker shows the active bus first with member titles, and the
  report list groups the summary separately from deliveries with their IDs as
  footers; the alias view is a searchable list grouped by role (role · title,
  sessionID in the footer) that opens a detail card.

## [0.4.1] - 2026-12-11

### Added

- Stranded-pending nudge: after a restart (or when a session goes idle),
  sessions with undelivered bus messages receive one synthetic notice per
  message (`nudged/` records prevent repeats) pointing them to `bus_peek`,
  since recovered queued items do not auto-deliver. Ordinary queued delivery
  stays natural (queue+resume wakes idle sessions); there is deliberately no
  per-turn idle nudge.

## [0.4.0] - 2026-12-11

### Added

- Envelope optional fields `THREAD`, `UNIT`, `SEQ` and `AS-OF` (timestamp@HEAD)
  for thread coalescing and idempotent status messages; `bus_send` accepts
  `threadId`/`unitId`/`seq` (auto-assigned per unit) and `supersedes: "auto"`,
  which withdraws undelivered same-thread predecessors locally.
- `bus_peek`, `bus_drain` and `bus_cancel` tools to inspect bodies of pending
  messages and withdraw them without delivery; pending TTL (`pendingTtlDays`,
  default 7) expires stale pendings.
- Read receipts per message and per-alias state in `bus_status` (pending,
  last sent/delivered/read); `bus_read` deduplicates by unit keeping the
  highest seq.
- `quiet: true` on `bus_send` admits the message without waking the target
  session (`resume: false`); `supersedes: "auto"` derives the thread from
  sender+recipient+subject when `threadId` is omitted.
- Pending state is reconciled from storage on every load, so inbox/peek/drain/
  cancel agree across plugin instances (no phantom pendings).
- `bus_read` flags messages whose `AS-OF` HEAD no longer matches the current
  repo HEAD as historical.
- Message size caps: subjects over 500 chars and bodies over 64 KiB are rejected;
  `bus_read` output is capped (32k chars, truncation marker, receipts only for
  what was actually shown).
- Alias reassignment to a different session requires `force: true`
  (`alias_conflict` error otherwise) across tools, RPC and `/bus-setup`
  (with a confirmation dialog).
- `rulesLocale: "en"` option for English injected rules (default Spanish).

### Fixed

- `bus_read` and message retrieval now read flat `text` user messages (the real
  SDK shape) in addition to `parts[]`; previously delivered envelopes could be
  missed entirely live.

## [0.3.0] - 2026-12-09

### Changed (breaking)

- `bus_send` no longer accepts a `from` argument: the sender is always resolved from
  the calling session (its alias, or its sessionID). Sends without a real calling
  session fail closed instead of being attributed to a configured identity.
- The deprecated `self` option is ignored, and the RPC `overview` output no longer
  contains a `self` field.
- `requireEnvelope: true` now rejects prompts that are not valid bus envelopes
  instead of wrapping them with a fabricated envelope; locally composed envelopes
  must carry the composing session as `FROM`.
- Envelope parsing is strict: malformed envelopes (bad header, invalid date/type,
  mismatched signature, header injection) are rejected by `bus_read` and by the
  prompt hook instead of being accepted on a prefix match.
- `steer: true` is rejected for message types other than `CORRECCIÓN`/`ALERT`
  instead of being silently applied, and `defaultDelivery: "steer"` no longer forces
  priority delivery for those types.
- RPC validation failures (`setAlias`, `disconnect`, `use`) now return structured
  errors with `type`/`message`/`data.code` instead of a generic internal RPC error.
- Per-project storage keys are now derived from a hash of the canonical project
  directory; legacy keys are still read as a fallback and merged into scans.

### Added

- Development toolchain on `solid-js` 2.x (`^2.0.4`, forced across the tree via
  `overrides` because `@opentui/solid` 0.9.x still declares peer `^1.9.12`);
  `npm ci` stays green thanks to the override and the published peer range
  (`solid-js >=1.9.0`) is unchanged, so host-provided Solid versions keep working.
- Bus management: `bus_create` tool, RPC `use` method, optional `bus` target on RPC
  `setAlias`, and a `buses` list (with members) in RPC `overview`.
- `/bus-setup` shows the active bus, can switch the active bus, and asks for the
  target bus when adding a session (including creating a new one); alias input is
  validated in the dialog with re-prompt instead of failing at the final RPC call.
- `auditRetention` option (default `0` = unlimited): when positive, prunes the oldest
  records across delivered, sent (terminal only), cancelled, meta and audit-errors.
- `bus_status` and reports surface the audit-errors count and latest error.
- CI workflow (typecheck, tests, `npm audit`) and Dependabot configuration for weekly
  npm/GitHub Actions updates; security updates enabled on the repository.
- `scripts/e2e.md` runbook for live-server verification of delivery identity.

### Fixed

- Sender spoofing through the `from` argument and attribution to `lead` by default.
- Alias resolution returning inherited prototype values (`constructor`, `toString`, …);
  aliases, bus names, roles and sessionIDs are now validated everywhere they register.
- Lost updates under concurrency for counters and named-bus membership (in-process
  serialization plus on-demand refresh of persisted membership).
- `bus_use` wiping project state when activating an unknown bus; `bus_disconnect`
  reporting success for aliases that did not exist.
- `bus_read` falling back to the calling session for unknown `who`, returning only
  headers, and `slice(-0)` returning everything for `limit: 0`.
- Audit races: metadata/pending are now pre-registered before admission, delivery
  recording is idempotent by inboxID, pending entries persist and are recovered on
  restart, audit failures are logged and stored instead of swallowed, and audit
  pagination no longer truncates silently. Duplicate legacy/new records are deduped
  by inboxID.
- `session.list` results past the first 100 sessions were hidden; listing now
  follows the cursor to the end.
- Report `schemaHash: "agentbus-0.1.0"` replaced by `schemaVersion` with the real
  plugin version.
- Plugin cleanup now awaits RPC registration disposal.
- Dependency vulnerabilities via `overrides` pinning patched `tar`, `minimatch`,
  `cross-spawn` and `glob`; `npm audit` reports 0 vulnerabilities.

## [0.2.0]

Last pre-hardening release: sender resolved from the calling session when no
argument is given, full audit trail of deliveries.
