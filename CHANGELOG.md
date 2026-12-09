# Changelog

All notable changes to opencode-agentbus are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
versioning follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Development toolchain adopts `solid-js` 2.x (`^2.0.4`, forced across the tree via
  `overrides` because `@opentui/solid` 0.9.x still declares peer `^1.9.12`).
  `npm ci` stays green thanks to the override; the published peer range
  (`solid-js >=1.9.0`) is unchanged, so host-provided Solid versions keep working.
  Runtime compatibility of the TUI dialogs under Solid 2 relies on manual dialog
  checks (there are no automated TUI tests).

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
