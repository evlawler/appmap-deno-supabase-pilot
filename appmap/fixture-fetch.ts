// FIXTURE FETCH — a preload that answers named hosts from a file.
//
// Gold traces of an edge function must be deterministic and must never call a
// paid vendor. This preload replaces globalThis.fetch before the function's
// own code loads: any request whose URL starts with a rule's `match` gets the
// canned status, headers and body from the rule; everything else (the local
// backend stub the harness runs) passes through to the real fetch.
//
// The file is named by APPMAP_FIXTURES and looks like:
//   { "rules": [ { "match": "https://api.vendor.example/", "status": 422,
//                  "headers": { "content-type": "application/json" },
//                  "body": "{\"detail\":\"...\"}" } ] }
//
//
// A rule may carry `delay_ms`: how long that host takes to answer. With the
// fixed clock installed (APPMAP_NOW), the delay jumps the clock and costs no
// real time, so a 60 second vendor can be tested in milliseconds and the
// function still sees 60 seconds pass. Without the clock, or with
// `real_delay: true` on the rule, the delay is a real wait. Use a real wait
// to test a client-side timeout: timers are not virtual.
//
// Bodies are synthetic. Nothing here is ever a real client's material.

import { installedClock } from './clock.ts';

interface Rule {
  match: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** How long this host takes to answer, in milliseconds. */
  delay_ms?: number;
  /** Wait for real, even when the fixed clock is installed. */
  real_delay?: boolean;
}

async function delay(rule: Rule, signal?: AbortSignal | null): Promise<void> {
  const ms = Number(rule.delay_ms) || 0;
  if (ms <= 0) return;
  const clock = installedClock();
  if (clock && !rule.real_delay) return clock.advance(ms);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

const fixturePath = Deno.env.get('APPMAP_FIXTURES');
const rules: Rule[] = fixturePath
  ? (JSON.parse(Deno.readTextFileSync(fixturePath)) as { rules?: Rule[] }).rules ?? []
  : [];

const realFetch = globalThis.fetch;

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const rule = rules.find((r) => url.startsWith(r.match));
  if (!rule) return realFetch(input, init);
  const reply = () =>
    new Response(rule.body ?? '', {
      status: rule.status ?? 200,
      headers: rule.headers ?? { 'content-type': 'application/json' },
    });
  if (!rule.delay_ms) return Promise.resolve(reply());
  const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
  return delay(rule, signal).then(reply);
}) as typeof fetch;
