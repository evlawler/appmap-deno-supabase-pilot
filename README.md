# appmap-deno-supabase-pilot

An AppMap recorder for Deno and Supabase edge functions, with the pieces a
project needs to keep a behavior baseline of them: what each function reads,
writes and sends to outside services, recorded on every change and compared
with the last agreed recording.

It began as a pilot on one function of a real app. It has no business logic
from that app. This is the generic tooling.

## What is here

| Path | What it is |
|---|---|
| `appmap/appmap.ts` | `withAppMap(handler)`: records one AppMap per request that carries a W3C `traceparent` header. |
| `appmap/preload.ts` | Zero-touch recording: run a function with `deno run --preload appmap/preload.ts` and its own `Deno.serve` call is recorded, with no source change. |
| `appmap/bin/appmap-deno.ts` | A runner that also instruments the entry file's functions in memory, then runs it with the preload. Needs Node and `@babel/core`. |
| `appmap/recorder/` | The recorder core: events, threads, AppMap v1.2 output, URL redaction. |
| `appmap/clock.ts` | A fixed clock for a run. |
| `appmap/fixture-fetch.ts` | Answers named outside hosts from a file, with an optional delay per host. |
| `appmap/calls-log.ts` | Writes one line per outbound request: the calls log. |
| `appmap/shapes.ts` | Row counts and model input shapes for the calls log. |
| `appmap/harness/calls-text.ts` | Turns the calls log into a readable text baseline, one line per call. |
| `appmap/harness/expect.ts` | Checks an entry's expectations on the reply and on the writes. |
| `appmap/harness/run.ts` | Runs one function file against a local backend stub and returns everything above. |
| `appmap/std-serve-shim.ts` | Lets functions that still use the old std `serve()` be recorded. |
| `tests/` | Deno tests, each on a made-up function. No real service, no network. |
| `examples/` | The first pilot output: one real function wired by hand. |

## What a recording shows

A run produces two things.

**The AppMap** (`*.appmap.json`): the request, the reply, every outbound HTTP
call, and background work done after the reply.

**The calls text**: one line per outbound call, made to be read in a pull
request. With every option on, it looks like this:

```
read   notes [id,text] where subject = ? -> 200 rows=0
vendor POST model.example/v1/chat/completions {messages, model} prompt=unknown instructions=sha256:991676fb0308 model=example-model-1 input=[user x1 49ch] blocks=[subject 1 items 6ch, material 0 items 0ch] -> 200
insert drafts {draft, subject} -> 201
# outcome: reads=1 writes=1 rpc=0 model=1 vendor=1
# reply: 200 {success} success=true
# time limit: 150000 ms, finished in time
```

(This is the real output of `tests/functions/writer.ts` run with no notes.)

Read the first two lines together. The read returned no rows, and the model
was sent a `material` block with nothing in it. The function still answered
200. Before these options, that run and a healthy one produced the same text.

**No value is ever written.** Filter values become `?`. Bodies are reduced to
their key names. A model's input is reduced to labels, item counts and
character counts. Instructions are reduced to a hash. A reply value is printed
only for a key the entry names, and only when it is a fixed code such as
`true`, a number, or a short word like `queued`. A test puts secret-looking
text in a row, a key, a model reply and a filter, and checks that none of it
reaches any output.

## The options

Every option is off until a project turns it on. With none set, recordings and
calls text are what they were before.

| Setting | What it does |
|---|---|
| `APPMAP_CALLS_SHAPES=1` | Adds to the calls log the number of rows each JSON reply carried (`rows=N`) and, for each model call, the labelled blocks of its input with item and character counts, zero included. |
| `APPMAP_MODEL_BLOCK_LABELS=material,profile` | The strict list of block labels. Only these are reported. Any other block is counted as `unlisted`. A listed label with no block is reported as `absent`. Also turns on finding blocks by heading lines such as `MATERIAL:` or `## Material`. |
| `APPMAP_REDACT_URLS=1` | Replaces query values by `?` before a URL is written to the recording or the calls log. The request itself is sent unchanged. |
| `APPMAP_NOW=2026-01-15T09:00:00Z` | The time the function sees at the start of the run. `GOLD_TRACE_NOW` is the older name and still works. |
| `APPMAP_CLOCK=advance` or `frozen` | `advance` (default): time moves on from `APPMAP_NOW`. `frozen`: it stands still, except for simulated delays. |
| `delay_ms` on a fixture rule | How long that outside host takes to answer. With `APPMAP_NOW` set the delay jumps the clock and costs no real time. Without it, or with `real_delay: true` on the rule, it is a real wait. |
| `APPMAP_WALL_LIMIT_MS=150000` | A simulated platform time limit. A function still working at the limit is stopped there. The recording is written as it stands and marked `time_limit.exceeded`. |
| `APPMAP_BACKGROUND_SETTLE_MS=15000` | How long the recorder waits for background work before it closes the recording. |
| `outcome: true` in `callsText` | Appends the outcome counts and, when no write reached the backend, the `did nothing` line. |

How a model input's blocks are found: a user message that is a JSON object is
read by its top-level keys. Otherwise top-level `<label>...</label>` elements
are blocks. A block's items are its list lines, or its child elements, or its
paragraphs, in that order of preference. A label is reported only when it is
shaped like an identifier.

What an entry can check (`appmap/harness/expect.ts`):

| Key | Meaning |
|---|---|
| `status` | The HTTP status of the reply. |
| `body_has: { success: true }` | Top-level keys of the JSON reply that must equal these fixed values. |
| `body_keys: [id]` | Top-level keys the reply must carry. |
| `body_must_contain`, `body_must_not_contain` | Text the reply must or must not carry. |
| `writes`, `no_writes` | Requests that must, or must never, reach the backend. |
| `did_something: true` | At least one insert, update, upsert or delete must reach the backend. `false`: none may. |
| `background_may_fail: true` | Background work that throws does not fail the entry. By default it does. |
| `within_time_limit: false` | The entry expects the function to be stopped at the time limit. By default being stopped fails the entry. |

## How a project adopts this

1. Copy `appmap/` into the project (for example to `tools/appmap-deno/`). It
   has no dependencies. Only `bin/appmap-deno.ts` needs Node and `@babel/core`.
2. For each behavior worth guarding, write an entry: the function file, one
   request, the backend replies it needs, and a fixture for each outside host.
3. Run it. From Deno, call `runEntry` in `appmap/harness/run.ts`. From another
   driver, start the function with these preloads, in this order:
   `fixture-fetch.ts`, `calls-log.ts`, `preload.ts`. Send one request with a
   `traceparent` header.
4. Commit `result.baseline` as the entry's text baseline. On later runs,
   compare. A changed line is a behavior change: explain it, then accept it.
5. Fail the run when `result.problems` is not empty.
6. Turn options on one at a time. Each one changes the baseline text once.
   Accept that change in its own pull request so it is not mixed with a
   behavior change.

A minimal entry:

```ts
import { runEntry } from './appmap/harness/run.ts';

const result = await runEntry({
  name: 'writer-empty-material',
  file: 'functions/writer/index.ts',
  request: { headers: { 'content-type': 'application/json' }, body: '{"subject":"x"}' },
  stub: [{ method: 'GET', path: '/rest/v1/notes', body: '[]' }],
  fixtures: [{ match: 'https://model.example/', body: '{"choices":[{"message":{"content":"ok"}}]}', delay_ms: 20000 }],
  shapes: true,
  now: '2026-01-15T09:00:00Z',
  time_limit_ms: 150000,
  expect: { status: 200, body_has: { success: true }, did_something: true },
});
if (result.problems.length) throw new Error(result.problems.join('\n'));
```

## What the recorder can and cannot reach

It can record:

- Any function started with `Deno.serve`, or with the old std `serve()`
  through the shim, run under plain `deno run`.
- Every outbound `fetch` that function makes, including background work
  handed to `EdgeRuntime.waitUntil`.
- A scheduled job, if the job is a function that a scheduler calls over HTTP.
  Send it the request the scheduler would send.

It cannot record:

- Production. Supabase Edge Runtime has no preload hook, so live functions run
  without the recorder. The same code is recorded under `deno run`.
- Code that is not reached through `Deno.serve`: a script, a `deno serve`
  default export, a database trigger, a job that runs inside the database.
- Tasks that run on Node (for example a background job service). They need a
  Node recorder. Their calls into a function can still carry the trace id.
- Calls that do not go through `fetch`: a raw socket, a database driver.
- More than one request at a time. A request that arrives while another is
  being recorded runs unrecorded.
- Timers. `setTimeout` waits in real time even under the fixed clock, and a
  client-side timeout is not triggered by a simulated delay.
- The second (`info`) argument of a `Deno.serve` handler is not passed on.

### Design, not built: a chain of functions as one behavior

Today each function is recorded on its own. A hand-off from one function to
the next is two recordings that nothing ties together, so "step one handed off
and step two did the work" cannot be one baseline.

Most of what is needed already exists. The recorder stamps every outbound
call with a `traceparent` header that carries the recording's trace id, and a
function that receives a `traceparent` copies its trace id into its own
recording. So the id already travels down a chain.

What is missing, in order:

1. The harness starts every function in the chain, each on its own port, and
   makes the backend stub pass `/functions/v1/<name>` to the right one. The
   stamped header then arrives by itself.
2. Each function writes its recording to the same directory. The harness
   waits until the number of open recordings is zero, then groups the files
   by `metadata.trace_id` and orders them by `parent_span_id`.
3. The baseline is the calls text of each link in order, under a
   `## <function>` heading, with one outcome block for the whole chain. "Did
   nothing" is then judged for the chain, not for a link.
4. A hand-off through a queue or a table, where no HTTP call is made, carries
   no header. For those the entry names the hand-off: "when a row is written
   to this table, send this request to that function with the same trace id".
5. A Node task in the middle of a chain is a gap in the recording. The chain
   still joins if the task passes the `traceparent` header on.

## Tests

```sh
deno test -A --no-check tests/
```

`--no-check` because `appmap/recorder/interactionRecording.ts` is browser code
and uses DOM types that Deno does not load. The Deno files type-check on their
own.

## The first pilot: wiring by hand

### Why this wiring is manual, not zero-touch

This is the pilot as it was actually run and verified: `Deno.serve(handler)`
rewritten by hand to `Deno.serve(withAppMap(handler, {...}))`, with a
hand-added import. That's real overhead on application code.

A cleaner version exists: [`getappmap/appmap-react`](https://github.com/getappmap/appmap-react)
has a zero-touch Deno runner (`appmap-deno`, using `deno run --preload`)
that gets the same recording with no source changes at all — the
entry file stays completely untouched. That runner is now here too, as
`appmap/preload.ts` and `appmap/bin/appmap-deno.ts`. The hand-wired
example is kept because it is what was first verified.

**One caveat that matters if you adopt either version for Supabase
specifically:** Supabase Edge Runtime is a custom Rust server
embedding Deno core, not the `deno` CLI — it has no `--preload` or
equivalent hook. The zero-touch runner in `appmap-react` only reaches
plain `deno run` / self-hosted Deno. For Supabase, the manual wiring
here (or its equivalent) is still the only way in.

## Verifying it

```bash
deno run -A --node-modules-dir=none --unstable-sloppy-imports \
  examples/waitlist-submit.instrumented.ts
```

`--node-modules-dir=none` is a local-CLI-only requirement — it's
needed because a root `package.json` elsewhere in a real checkout
makes Deno expect a local `node_modules/` for the `npm:supabase-js`
import; Supabase's actual edge runtime doesn't have this problem.
Needs `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` set (fake values
are fine for the honeypot and GET config-endpoint branches, which
never touch the database).

A stamped request through the honeypot branch:

```bash
curl 'http://localhost:8000/' \
  -X POST -H 'Content-Type: application/json' \
  -H 'traceparent: 00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01' \
  -d '{"first_name":"Bot","email":"bot@example.com","website":"http://spam.example"}'

ls tmp/appmap/requests/   # one file, showing handleWaitlistRequest -> getClientIp -> json
```
