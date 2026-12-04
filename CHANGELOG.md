# Changelog

## Unreleased: behavior coverage

Every new option is off by default. With none set, recordings and calls text
are unchanged.

### Added

- **Rows returned.** With `APPMAP_CALLS_SHAPES=1` the calls log records how
  many rows each JSON reply carried. The calls text shows `rows=N` on reads.
- **Model input shape.** With the same flag, each model call records the
  labelled blocks of its input with item and character counts, zero included.
  `APPMAP_MODEL_BLOCK_LABELS` is the strict list of labels to report.
- **URL redaction.** `APPMAP_REDACT_URLS=1` replaces query values by `?`
  before a URL is written to the recording or the calls log.
- **Fixed clock.** `APPMAP_NOW` and `APPMAP_CLOCK` (`advance` or `frozen`), in
  the new `clock.ts`. Covers `Date.now()`, `new Date()`, `Date()` and
  `performance.now()`.
- **Reply body checks.** An entry can require reply keys (`body_keys`) and
  fixed values (`body_has`), and that a write happened (`did_something`).
- **Outcome lines.** The calls text can end with the counts, a `did nothing`
  marker when no write reached the backend, and a reply line.
- **Background failures.** A recording's metadata carries `background`: tasks,
  failures, whether the recorder stopped waiting, and exception class names.
- **Simulated time limit.** `APPMAP_WALL_LIMIT_MS` stops a function that is
  still working at the limit and marks the recording `time_limit.exceeded`.
- **Fixture delay.** A fixture rule may carry `delay_ms`. Under the fixed
  clock it costs no real time.
- `harness/run.ts`, `harness/calls-text.ts`, `harness/expect.ts`, and tests
  on made-up functions.

### Changed

- The fixed clock moved out of `preload.ts` into `clock.ts`. `GOLD_TRACE_NOW`
  still works. A plain `Date()` call no longer throws under the fixed clock.
- A background task that throws is no longer silent: it is counted in the
  recording's metadata.

### Brought in from the copy in real use

- Background work under `EdgeRuntime.waitUntil` stays inside the recording.
- Overlapping calls get separate thread ids, so a recording of parallel work
  can be sanitized.
- Calls still open when a recording closes get a return, and the recording is
  marked `truncated`.
- The zero-touch runner, the fixture preload, the calls log, the std `serve`
  shim.

## August 2026

- Recorder core and one function wired by hand.
