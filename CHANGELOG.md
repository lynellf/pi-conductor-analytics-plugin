# Changelog

All notable changes to this project are documented in this file.

## [0.3.0] - 2026-08-29

### Added

- Added bounded `role_turn` telemetry: records from the pi-conductor `conductor:record` bridge are forwarded as opaque persisted analytics records, with only the `type` field validated at admission and record order preserved within a run (issue #8).
- Added a 500-record bounded queue with oldest-drop overflow handling and diagnostic callbacks, 25-record/1s batched delivery with exponential-backoff retries, and at-least-once semantics via delivery-aware watermarks, keeping network I/O off the conductor event path (issue #8).
- Documented role-turn telemetry support and high-volume stream tuning in the README (issue #8).

### Fixed

- Prevented uncaught exceptions from stale session context in delayed analytics notifications: the 30s no-records timer, backfill resolve/reject callbacks, and shutdown notifications now capture a monotonic session epoch at scheduling time and skip or swallow `ctx.ui.notify` calls once the session has been superseded or reloaded, and orphaned warning timers are cleared on factory re-invocation (issue #9).

## [0.2.0] - 2026-07-30

### Added

- Added a Pi-independent `AnalyticsReporter` API and `createAnalyticsReporter()` factory for library integrations, including configurable source labels and lifecycle control.
- Added non-blocking, batched HTTP delivery with bounded queueing, deterministic retries, request cancellation, diagnostics, and delivery statistics.
- Added JSONL backfill with atomic watermark sidecars and at-least-once delivery semantics.
- Added file-mutation telemetry contracts for `tool_execution_end` and `tool` records.

### Changed

- Watermarks now advance only over contiguous successfully delivered records and are updated only after delivery is acknowledged.
- Retry defaults now use a 100 ms base delay, 2 s maximum delay, and no jitter.
- Flush and shutdown now respect a single overall deadline; invalid non-positive deadlines are rejected.

### Fixed

- Applied retry delays before retry attempts and skip retries for non-retryable HTTP responses.
- Made bounded-queue overflow visible through immediate and rate-limited diagnostics.
