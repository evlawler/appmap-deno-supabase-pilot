// The simulated time limit, with a per-fixture delay standing in for a slow vendor.
import { assert, assertEquals } from './assert.ts';
import { type Entry, runEntry } from '../appmap/harness/run.ts';

const MINUTE = 60_000;

function slow(extra: Partial<Entry>): Entry {
  return {
    name: 'slow-vendor',
    file: new URL('./functions/slow-vendor.ts', import.meta.url).pathname,
    request: { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ steps: 4 }) },
    stub: [{ method: 'POST', path: '/rest/v1/', status: 201 }],
    fixtures: [{ match: 'https://slow.example/', body: 'ok', headers: { 'content-type': 'text/plain' }, delay_ms: MINUTE }],
    now: '2031-01-01T00:00:00Z',
    time_limit_ms: 150_000,
    ...extra,
  };
}

Deno.test('four one-minute calls against a 150 second limit: stopped, and the result is never saved', async () => {
  const began = performance.now();
  const result = await runEntry(slow({ expect: { writes: [{ method: 'POST', path: '/rest/v1/results' }] } }));
  assertEquals(result.status, 0); // the caller never got a reply
  assertEquals(result.recording.metadata.time_limit, { limit_ms: 150_000, exceeded: true, reply_sent: false });
  assertEquals(result.recording.metadata.truncated, true);
  assertEquals(result.seen.filter((r) => r.method === 'POST').length, 0);
  assertEquals(result.problems, [
    'expected write never happened: POST /rest/v1/results',
    'the function was still working at the 150000 ms time limit and was stopped (reply not sent)',
  ]);
  assert(result.baseline.includes('# time limit: 150000 ms, still working at the limit (reply not sent)'), result.baseline);
  // Three simulated minutes cost well under ten real seconds.
  assert(performance.now() - began < 10_000);
});

Deno.test('the same work with a 100 second budget hands off in time', async () => {
  const result = await runEntry(slow({
    env: { BUDGET_MS: '100000' },
    expect: {
      status: 202,
      body_has: { code: 'handed_off' },
      writes: [{ method: 'POST', path: '/rest/v1/handoffs', body_has: { next_step: 2, state: 'queued' } }],
      no_writes: [{ method: 'POST', path: '/rest/v1/results' }],
    },
  }));
  assertEquals(result.problems, []);
  assertEquals(result.recording.metadata.time_limit, { limit_ms: 150_000, exceeded: false, reply_sent: true });
  assert(result.baseline.includes('# time limit: 150000 ms, finished in time'), result.baseline);
});

Deno.test('without the fixed clock the delay and the limit are real time', async () => {
  const result = await runEntry(slow({
    now: undefined,
    time_limit_ms: 400,
    fixtures: [{ match: 'https://slow.example/', body: 'ok', delay_ms: 250 }],
  }));
  assertEquals(result.recording.metadata.time_limit.exceeded, true);
  assertEquals(result.seen.filter((r) => r.method === 'POST').length, 0);
});

Deno.test('with no limit set, the recording carries no time limit and the work finishes', async () => {
  const result = await runEntry(slow({ time_limit_ms: undefined, expect: { status: 200, did_something: true } }));
  assertEquals(result.problems, []);
  assertEquals(result.recording.metadata.time_limit, undefined);
});
