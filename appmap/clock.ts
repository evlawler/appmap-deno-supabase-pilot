// CLOCK: a fixed start time for a recording run.
//
// A function that asks "what time is it" takes a different path on a
// different day. A fixture with a fixed date then passes today and fails
// tomorrow, with no code change. Setting APPMAP_NOW pins the time the
// function sees.
//
//   APPMAP_NOW=2026-01-15T09:00:00Z     the time the run starts at
//   APPMAP_CLOCK=advance                (default) time moves on from there as real time passes
//   APPMAP_CLOCK=frozen                 time stands still, except for simulated delays
//
// What is covered: Date.now(), new Date(), Date() called as a function, and
// performance.now(). Date.parse, Date.UTC and new Date(value) work as usual.
//
// What is not covered: timers. setTimeout(fn, 5000) still waits five real
// seconds. Temporal is not patched. Under `frozen`, a loop that waits for
// Date.now() to pass a deadline never ends, so prefer `advance` unless the
// function's output depends on the exact millisecond.
//
// Simulated delays: `advance(ms)` jumps the clock forward without waiting.
// The fixture preload uses it for a rule's `delay_ms`, so a slow vendor
// costs no real time in a test, and the function still sees the time pass.
//
// With APPMAP_NOW unset this file changes nothing.

export interface ClockControl {
  /** The time the function sees, in milliseconds since the epoch. */
  now(): number;
  /** Milliseconds the function has seen pass since the clock was installed. */
  elapsed(): number;
  /** Jump forward. Resolves once every listener has finished. */
  advance(ms: number): Promise<void>;
  /** Called after each jump. A listener may return a promise to hold the jump's caller. */
  onAdvance(listener: () => void | Promise<void>): void;
  /** Put the real Date and performance.now back. */
  restore(): void;
}

const KEY = Symbol.for('appmap.clock');

/** The installed clock, if any. Other preloads look it up at call time, so load order does not matter. */
export function installedClock(): ClockControl | undefined {
  // deno-lint-ignore no-explicit-any
  return (globalThis as any)[KEY];
}

export function installClock(startMs: number, mode: 'advance' | 'frozen' = 'advance'): ClockControl {
  const RealDate = Date;
  const realPerformanceNow = performance.now.bind(performance);
  const realStart = RealDate.now();
  const perfStart = realPerformanceNow();
  let jumped = 0;
  const listeners: Array<() => void | Promise<void>> = [];

  const realPassed = () => (mode === 'frozen' ? 0 : RealDate.now() - realStart);
  const now = () => startMs + realPassed() + jumped;

  // A plain function, not a class: `Date()` without `new` must keep working
  // and return a string, which a class constructor cannot do.
  function FixedDate(this: unknown, ...args: unknown[]) {
    if (!new.target) return new RealDate(now()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target);
  }
  FixedDate.prototype = RealDate.prototype;
  FixedDate.now = now;
  FixedDate.parse = RealDate.parse;
  FixedDate.UTC = RealDate.UTC;

  globalThis.Date = FixedDate as unknown as DateConstructor;
  performance.now = () => (mode === 'frozen' ? perfStart : realPerformanceNow()) + jumped;

  const control: ClockControl = {
    now,
    elapsed: () => now() - startMs,
    async advance(ms: number) {
      if (ms > 0) jumped += ms;
      for (const listener of listeners) await listener();
    },
    onAdvance(listener) { listeners.push(listener); },
    restore() {
      globalThis.Date = RealDate;
      performance.now = realPerformanceNow;
      // deno-lint-ignore no-explicit-any
      delete (globalThis as any)[KEY];
    },
  };
  // deno-lint-ignore no-explicit-any
  (globalThis as any)[KEY] = control;
  return control;
}

declare const Deno: { env: { get(key: string): string | undefined } } | undefined;

// GOLD_TRACE_NOW is the older name for APPMAP_NOW and still works.
const fixedNow = typeof Deno !== 'undefined'
  ? Deno.env.get('APPMAP_NOW') ?? Deno.env.get('GOLD_TRACE_NOW')
  : undefined;
if (fixedNow && !Number.isNaN(Date.parse(fixedNow)) && !installedClock()) {
  const mode = typeof Deno !== 'undefined' && Deno.env.get('APPMAP_CLOCK') === 'frozen' ? 'frozen' : 'advance';
  installClock(Date.parse(fixedNow), mode);
}
