# Changelog

## [Unreleased]

### Breaking Changes

- Changed acquired session leases to implement `RuntimePort`; use `dispatch()`, `snapshot()`, and runtime updates instead of separate prompt, steering, abort, model, and thinking methods. Protocol presentation state is now exposed as `view` and `subscribeView()`.

## [0.84.2] - 2026-08-14

## [0.84.1] - 2026-08-07

## [0.84.0] - 2026-08-06

### Breaking Changes

- Replaced `SessionSummary` with durable `SessionMetadata` for `PiClient.listSessions()` and server snapshots; runtime state is available only from acquired session snapshots ([#7708](https://github.com/earendil-works/pi/pull/7708)).

### Added

- Added the experimental transport-neutral `PiClient` and multi-session `PiSessionHandle` APIs with structured `PiServerError` responses.
