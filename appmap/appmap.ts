// Deno session driver: per-request AppMap recording for Deno.serve /
// Supabase edge functions — the Deno twin of the PetClinicGo middleware
// (docs/design/02). One AppMap per traceparent-carrying request, with
// the incoming trace-id and span-id copied into metadata so appmap-link
// can join it to the frontend interaction map. While the recording is
// open, the function's own outbound fetches are stamped and recorded
// too, so an edge function shows up as a middle tier in the stitch.
//
// Background work handed to EdgeRuntime.waitUntil (a handler that returns
// 202 immediately and does its work in the background) is captured
// too: the recording stays open until those tasks settle, without
// delaying the response. See docs/design/11.
//
// Usage (after transforming the function source with
// recorder/bin/transform-file.ts, runtime module pointed at this file):
//
//   import { withAppMap } from './appmap.ts';
//   Deno.serve(withAppMap(handleRequest, { app: 'my-function' }));
//
// Run with: deno run -A --unstable-sloppy-imports <entry>
// (sloppy imports because the recorder core uses extensionless
// relative imports). Output: APPMAP_DIR (default tmp/appmap/requests),
// or POSTed to APPMAP_COLLECTOR if set.
//
// Exercised by the Deno tests under tests/.

import {
  Recording,
  startRecording,
  stopRecording,
  activeRecording,
  autoInstrument,
  setUrlRedactor,
  supabaseRedactor,
} from './recorder/index.ts';
import { installedClock } from './clock.ts';

// Re-export so this file can serve as the transform's `runtimeModule`.
export { autoInstrument };

declare const Deno: {
  env: { get(key: string): string | undefined };
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeTextFile(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  exit(code?: number): never;
};

// Supabase Edge Runtime (and Deno Deploy) expose a global EdgeRuntime
// with waitUntil(promise), used to keep the isolate alive for background
// work after the response is sent. See patchWaitUntil / withAppMap below
// and docs/design/11.
declare const EdgeRuntime:
  | { waitUntil?: (promise: Promise<unknown>) => void }
  | undefined;

// APPMAP_REDACT_URLS=1: query values are replaced by "?" before a URL is
// written to the recording. Off by default, so existing recordings keep
// their text.
if (Deno.env.get('APPMAP_REDACT_URLS') === '1') {
  setUrlRedactor(supabaseRedactor(Deno.env.get('SUPABASE_URL')));
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

type Handler = (req: Request) => Response | Promise<Response>;

export interface WithAppMapOptions {
  app?: string;
  /** Output directory; default APPMAP_DIR or tmp/appmap/requests. */
  dir?: string;
  /**
   * A simulated time limit in milliseconds; default APPMAP_WALL_LIMIT_MS, or
   * none. See "The simulated time limit" below.
   */
  wallLimitMs?: number;
}

// Promises the current recording is waiting on before it closes — the
// background tasks the handler handed to EdgeRuntime.waitUntil (docs/design/11).
// Module-level because EdgeRuntime.waitUntil is a shared global and the
// one-at-a-time recording invariant (doc 01) guarantees only one
// recording is collecting at a time. `undefined` outside a recording, so
// the patch never touches waitUntil calls we aren't recording.
let pendingWaitUntil: Promise<unknown>[] | undefined;
// Class names of what the current recording's background tasks threw.
let backgroundFailures: string[] | undefined;
let waitUntilPatched = false;

// Hold a background promise for the recorder. A rejection is swallowed in
// this copy only, so it cannot take the process down mid-recording, and it
// is counted: a task that crashes after the reply is a fact the recording
// must carry (the caller already has its 202 and will never hear of it).
function held(promise: Promise<unknown>): Promise<void> {
  const failures = backgroundFailures;
  return Promise.resolve(promise).then(
    () => {},
    (err) => {
      failures?.push(err instanceof Error ? err.constructor.name : typeof err);
    },
  );
}

// Make `EdgeRuntime.waitUntil` register background work with the recorder.
//
// Two jobs, and the second one is the reason a recording of a long
// background job once stopped a third of the way through.
//
// 1. WHERE IT EXISTS (Supabase Edge Runtime, Deno Deploy), wrap it, so every
//    background promise the handler registers is also awaited by the recorder
//    before it closes and ships. Without this the recording closes the instant
//    the handler returns its (often 202) response, and the scrape/synthesis
//    background work running under waitUntil — which is the whole point of
//    waitUntil — is never captured.
//
// 2. WHERE IT DOES NOT EXIST (plain `deno run`, which is how these traces are
//    recorded), PROVIDE it. Handlers written for Edge Runtime check for the
//    global and fall back to plain fire-and-forget when it is missing:
//
//      const runtime = (globalThis as any).EdgeRuntime;
//      if (runtime?.waitUntil) runtime.waitUntil(runJob());
//      else runJob();                        // <- nothing to await
//
//    On that fallback path there is no handle on the work, so the recorder
//    cannot know when it finished and closes at the response — producing a
//    recording that is real as far as it goes and stops mid-pipeline, marked
//    `metadata.truncated`. Supplying the global puts the handler on the same
//    branch it takes in production, which is the branch we are trying to
//    record. The recorder is not changing what the code does; it is removing
//    a difference between the test environment and the real one.
//
// The shim keeps the promise referenced (and its rejections swallowed) so a
// background failure cannot take the process down mid-recording.
function patchWaitUntil(): void {
  if (waitUntilPatched) return;
  // deno-lint-ignore no-explicit-any
  const g = globalThis as any;
  const er = typeof EdgeRuntime !== 'undefined' ? EdgeRuntime : g.EdgeRuntime;

  if (!er || typeof er.waitUntil !== 'function') {
    // No Edge Runtime here: supply one that does only what the recorder
    // needs. Anything already on the global is left as it is.
    g.EdgeRuntime = {
      ...(er ?? {}),
      waitUntil: (promise: Promise<unknown>): void => {
        if (pendingWaitUntil) pendingWaitUntil.push(held(promise));
        else Promise.resolve(promise).catch(() => {});
      },
    };
    waitUntilPatched = true;
    return;
  }

  const original = er.waitUntil.bind(er);
  er.waitUntil = (promise: Promise<unknown>): void => {
    // Swallow rejections in our copy only (so allSettled can't be
    // skewed); the original still sees the unaltered promise.
    if (pendingWaitUntil) pendingWaitUntil.push(held(promise));
    original(promise);
  };
  waitUntilPatched = true;
}

export function withAppMap(handler: Handler, options: WithAppMapOptions = {}): Handler {
  const dir = options.dir ?? Deno.env.get('APPMAP_DIR') ?? 'tmp/appmap/requests';
  const collector = Deno.env.get('APPMAP_COLLECTOR');
  const limitMs = options.wallLimitMs ?? (Number(Deno.env.get('APPMAP_WALL_LIMIT_MS')) || 0);
  let seq = 0;

  return async (req: Request): Promise<Response> => {
    const match = TRACEPARENT.exec(req.headers.get('traceparent') ?? '');
    // Record only stamped requests (recording-driven semantics), and only
    // one at a time — the ambient-session invariant from doc 01. A
    // request arriving while another is being recorded runs unrecorded.
    // (With waitUntil capture, "being recorded" now extends through the
    // background window; a request arriving during it is skipped, doc 11.)
    if (!match || activeRecording()) return handler(req);

    patchWaitUntil();
    const url = new URL(req.url);
    const recording = startRecording(
      new Recording({
        name: `${req.method} ${url.pathname}`,
        app: options.app,
        language: { name: 'typescript', engine: 'deno' },
        client: {
          name: '@funwithappmap/react-recorder',
          url: 'https://github.com/getappmap/appmap-react',
        },
        recorder: { name: 'funwithappmap-deno', type: 'requests' },
      }),
    );
    // A backend request map carries the caller's ids, not its own.
    recording.metadata.trace_id = match[1];
    recording.metadata.parent_span_id = match[2];

    const token = recording.httpServerRequest(req.method, url.pathname, {
      traceparent: match[0],
    });
    // Collect waitUntil promises the handler registers during its (sync
    // path to the) response.
    const deferred: Promise<unknown>[] = [];
    const failures: string[] = [];
    pendingWaitUntil = deferred;
    backgroundFailures = failures;

    // THE SIMULATED TIME LIMIT. A platform stops a function at its wall-clock
    // limit, and a function stopped there records nothing. With a limit set,
    // the recorder plays the platform: if the function is still working when
    // the limit passes (reply not sent, or background work not settled), the
    // recording is closed as it stands, marked `time_limit.exceeded`, and
    // the process exits, so nothing the function would have done later
    // happens. An entry can then say "this finishes or hands off before N".
    //
    // Time is the time the function sees. With the fixed clock installed, a
    // fixture's `delay_ms` jumps that clock, so a 60 second vendor costs no
    // real time and still counts. Without it, real time is used.
    let finished = false;
    let replied = false;
    let limitTimer: number | undefined;
    const startedAt = Date.now();

    const finalize = (): void => {
      if (finished) return;
      finished = true;
      if (limitTimer !== undefined) clearTimeout(limitTimer);
      pendingWaitUntil = undefined;
      backgroundFailures = undefined;
      if (limitMs) recording.metadata.time_limit = { limit_ms: limitMs, exceeded: false, reply_sent: replied };
      stopRecording();
      void ship(recording, dir, collector, ++seq);
    };

    // Returns a promise that never resolves once the limit has passed, so
    // whatever was waiting on the clock does not carry on while we exit.
    const checkLimit = (): void | Promise<void> => {
      if (finished || !limitMs) return;
      const seen = Date.now() - startedAt;
      if (seen < limitMs) {
        if (limitTimer !== undefined) clearTimeout(limitTimer);
        limitTimer = setTimeout(checkLimit, limitMs - seen + 1) as unknown as number;
        return;
      }
      finished = true;
      pendingWaitUntil = undefined;
      backgroundFailures = undefined;
      recording.metadata.time_limit = { limit_ms: limitMs, exceeded: true, reply_sent: replied };
      stopRecording();
      return ship(recording, dir, collector, ++seq).then(() => Deno.exit(0));
    };
    if (limitMs) {
      installedClock()?.onAdvance(checkLimit);
      checkLimit();
    }

    let status = 500;
    try {
      const response = await handler(req);
      status = response.status;
      replied = true;
      // The caller's wait is over HERE, so this is the time the response
      // event must report. The event itself is written later — see below.
      const responseElapsed = (performance.now() - token.startMs) / 1000;
      pendingWaitUntil = undefined; // handler done registering

      // Why the return event is written last rather than now. A recording is
      // read as a call stack, and a stack is rebuilt from the ORDER of the
      // events, not only from parent_id. Closing the server call at the
      // response leaves every background call/return sitting after its own
      // parent has already returned, and the reader gives up: "failed trying
      // to compute event stack, call.id: N". The map is produced and cannot
      // be sanitized, so it cannot be committed.
      //
      // Writing it last nests the background work inside the request that
      // caused it, which is also the truth: waitUntil work IS that request's
      // work. The response is still returned to the caller immediately —
      // nothing below is awaited before `return response`.
      const closeServerCall = (): void => {
        recording.httpServerResponse(token, status, responseElapsed);
      };

      if (deferred.length > 0) {
        // Do NOT block the response on the background work — that is why
        // the handler used waitUntil. Keep the recording open and finalize
        // once the background settles, or once it has had long enough.
        void settled(deferred).then((timedOut) => {
          if (finished) return; // stopped at the time limit
          recording.metadata.background = {
            tasks: deferred.length,
            failed: failures.length,
            timed_out: timedOut,
            exceptions: [...new Set(failures)].sort(),
          };
          closeServerCall();
          finalize();
        });
      } else {
        closeServerCall();
        finalize();
      }
      return response;
    } catch (err) {
      recording.httpServerResponse(token, status);
      finalize();
      throw err;
    }
  };
}

/**
 * How long to wait for waitUntil background work before giving up on it.
 *
 * This number is not free-standing: a harness that drives these recordings
 * waits a fixed time for the recording file to appear and then kills the
 * function. So the recorder must give up FIRST.
 * If it waits longer, the harness times out with "no AppMap written" and
 * there is no recording at all; giving up sooner writes whatever was
 * captured, and the calls still open at that moment make the map
 * `metadata.truncated`, which is what that flag is for. A truncated map that
 * can be read and committed beats no map.
 *
 * Raise this only together with the harness's wait.
 */
const BACKGROUND_SETTLE_MS = Number(Deno.env.get('APPMAP_BACKGROUND_SETTLE_MS')) || 15_000;

/**
 * Promise.allSettled with a ceiling. Resolves either way; never rejects.
 * Resolves true when the ceiling was reached with work still outstanding.
 */
function settled(promises: Promise<unknown>[]): Promise<boolean> {
  let timer: number | undefined;
  const ceiling = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), BACKGROUND_SETTLE_MS) as unknown as number;
  });
  return Promise.race([
    Promise.allSettled(promises).then(() => false),
    ceiling,
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function ship(
  recording: Recording,
  dir: string,
  collector: string | undefined,
  seq: number,
): Promise<void> {
  const appmap = recording.toAppMap();
  const body = JSON.stringify(appmap, null, 2);
  try {
    if (collector) {
      await fetch(collector, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      return;
    }
    const name = String(appmap.metadata.name)
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    await Deno.mkdir(dir, { recursive: true });
    // Publish only a complete recording: the harness watches for .appmap.json.
    // A visible file while writeTextFile is still flushing can be copied truncated.
    const destination = `${dir}/${name}_${appmap.metadata.parent_span_id}_${String(seq).padStart(3, '0')}.appmap.json`;
    const pending = `${destination}.pending`;
    await Deno.writeTextFile(pending, body);
    await Deno.rename(pending, destination);
  } catch (err) {
    console.warn('appmap: failed to ship recording:', err);
  }
}
