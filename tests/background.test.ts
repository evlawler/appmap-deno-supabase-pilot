// Background work after the reply, and calls that overlap in time.
import { assert, assertEquals } from './assert.ts';
import { Recording } from '../appmap/recorder/recording.ts';
import { runEntry } from '../appmap/harness/run.ts';

const background = {
  name: 'background',
  file: new URL('./functions/background.ts', import.meta.url).pathname,
  request: { method: 'POST' },
  stub: [{ method: 'POST', path: '/rest/v1/jobs', status: 201 }],
};

// deno-lint-ignore no-explicit-any
function assertStacksNest(events: any[]): void {
  // What a reader of the recording does: one stack per thread, strictly last in, first out.
  const stacks = new Map<number, number[]>();
  for (const e of events) {
    const stack = stacks.get(e.thread_id) ?? [];
    stacks.set(e.thread_id, stack);
    if (e.event === 'call') stack.push(e.id);
    else assertEquals(stack.pop(), e.parent_id, `return for call ${e.parent_id} arrived out of turn on thread ${e.thread_id}`);
  }
  for (const [thread, stack] of stacks) assertEquals(stack.length, 0, `thread ${thread} ended with open calls`);
}

Deno.test('background work after a 202 is inside the recording, and its write is seen', async () => {
  const result = await runEntry({ ...background, expect: { status: 202, writes: [{ method: 'POST', path: '/rest/v1/jobs' }] } });
  assertEquals(result.problems, []);
  assertEquals(result.recording.metadata.background, { tasks: 1, failed: 0, timed_out: false, exceptions: [] });
  // deno-lint-ignore no-explicit-any
  const urls = result.recording.events.filter((e: any) => e.http_client_request).map((e: any) => e.http_client_request.request_method);
  assertEquals(urls, ['GET', 'POST']);
  assertStacksNest(result.recording.events);
  assert(result.baseline.includes('# background: tasks=1 failed=0'), result.baseline);
});

Deno.test('a crash in background work after the reply is recorded and fails the entry', async () => {
  const result = await runEntry({ ...background, env: { CRASH: '1' }, expect: { status: 202 } });
  assertEquals(result.status, 202); // the caller was told all is well
  assertEquals(result.recording.metadata.background, { tasks: 1, failed: 1, timed_out: false, exceptions: ['TypeError'] });
  assertEquals(result.problems, ['background work failed after the reply: 1 of 1 task(s) (TypeError)']);
  assert(result.baseline.includes('# did nothing'), result.baseline);
  assert(result.baseline.includes('# background: tasks=1 failed=1 (TypeError)'), result.baseline);
});

Deno.test('an entry may say that background failure is expected', async () => {
  const result = await runEntry({ ...background, env: { CRASH: '1' }, expect: { background_may_fail: true } });
  assertEquals(result.problems, []);
});

Deno.test('overlapping calls get separate threads, so every thread nests', () => {
  const recording = new Recording({ name: 't', client: { name: 'c', url: 'u' }, recorder: { name: 'r' } });
  const server = recording.httpServerRequest('GET', '/');
  const a = recording.httpClientRequest('GET', 'http://x.example/a');
  const b = recording.httpClientRequest('GET', 'http://x.example/b');
  recording.httpClientResponse(a, 200); // a returns while b is still open
  recording.httpClientResponse(b, 200);
  recording.httpServerResponse(server, 200);
  const events = recording.toAppMap().events;
  assertEquals(new Set(events.map((e) => e.thread_id)).size, 2);
  assertStacksNest(events);
});

Deno.test('a function that runs three lookups at once records a map whose threads all nest', async () => {
  const result = await runEntry({
    name: 'parallel',
    file: new URL('./functions/parallel.ts', import.meta.url).pathname,
    request: { method: 'POST' },
  });
  assertEquals(result.status, 200);
  // deno-lint-ignore no-explicit-any
  assertEquals(result.recording.events.filter((e: any) => e.http_client_request).length, 6);
  assertStacksNest(result.recording.events);
});

Deno.test('a call still open when the recording closes gets a return, and the map is marked truncated', () => {
  const recording = new Recording({ name: 't', client: { name: 'c', url: 'u' }, recorder: { name: 'r' } });
  recording.httpServerRequest('GET', '/');
  recording.httpClientRequest('GET', 'http://x.example/a');
  const map = recording.toAppMap();
  assertEquals(map.metadata.truncated, true);
  assertStacksNest(map.events);
});
