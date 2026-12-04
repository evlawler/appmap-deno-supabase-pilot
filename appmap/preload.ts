// Zero-touch entry point (docs/design/06): run with
// `deno run --preload preload.ts <entry>` (bin/appmap-deno.ts does this
// for you) and the entry file's own, completely unmodified
// `Deno.serve(handler)` call gets recorded — no import, no manual
// withAppMap(...) wrap in application code.
//
// Mechanism: Deno's `--preload` flag runs this file before the main
// module, so by the time the entry file's top-level `Deno.serve(...)`
// call executes, `Deno.serve` is already this patched version.
//
// Deno.serve has three real call shapes (confirmed against `deno
// types`, not guessed): a bare handler, an options object plus a
// handler, and an options object with the handler embedded as
// `.handler`. All three are handled below; anything else (notably the
// separate `export default { fetch } satisfies Deno.ServeDefaultExport`
// convention used by the `deno serve` subcommand, which never calls
// `Deno.serve()` at all) passes through unrecorded rather than guessing.

import { withAppMap } from './appmap.ts';

// A fixed clock for traces whose path depends on the time (for example a
// job that runs only in one hour of the day). GOLD_TRACE_NOW is an ISO time; the
// clock starts there and moves forward normally.
const fixedNow = Deno.env.get('GOLD_TRACE_NOW');
if (fixedNow && !Number.isNaN(Date.parse(fixedNow))) {
  const RealDate = Date;
  const offset = RealDate.parse(fixedNow) - RealDate.now();
  class TraceDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string]));
    }
    static now() { return RealDate.now() + offset; }
  }
  globalThis.Date = TraceDate as DateConstructor;
}

type AnyHandler = (...args: unknown[]) => Response | Promise<Response>;

const appName = Deno.env.get('APPMAP_APP');
const original = Deno.serve;

function wrap(handler: AnyHandler): AnyHandler {
  // withAppMap's Handler type is (req: Request) => Response|Promise —
  // real Deno.serve handlers may also take a second `info` (remote
  // address) argument, which withAppMap does not forward. This is an
  // existing limitation of withAppMap itself (see deno/appmap.ts),
  // not something the preload path introduces.
  return withAppMap(handler as (req: Request) => Response | Promise<Response>, {
    app: appName,
  }) as AnyHandler;
}

Deno.serve = ((...args: unknown[]) => {
  const [first, second] = args;

  if (typeof first === 'function') {
    return (original as AnyHandler)(wrap(first as AnyHandler), ...args.slice(1));
  }

  if (first && typeof first === 'object') {
    const options = first as Record<string, unknown>;
    if (typeof second === 'function') {
      return (original as AnyHandler)(options, wrap(second as AnyHandler), ...args.slice(2));
    }
    if (typeof options.handler === 'function') {
      return (original as AnyHandler)({ ...options, handler: wrap(options.handler as AnyHandler) });
    }
  }

  return (original as AnyHandler)(...args);
}) as typeof Deno.serve;
