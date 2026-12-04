// Outcome truthfulness: a 200 that says success false, and a run that wrote nothing.
import { assert, assertEquals } from './assert.ts';
import { checkReply, checkWrites, printable, replyLine } from '../appmap/harness/expect.ts';
import { runEntry } from '../appmap/harness/run.ts';

const base = {
  name: 'quiet-failure',
  file: new URL('./functions/quiet-failure.ts', import.meta.url).pathname,
  request: { method: 'POST' },
  shapes: true,
};
const expect = { status: 200, body_has: { success: true }, did_something: true };

Deno.test('a 200 reply that says success false fails the entry, and so does writing nothing', async () => {
  const result = await runEntry({ ...base, stub: [{ method: 'GET', path: '/rest/v1/jobs', body: '[]' }], expect });
  assertEquals(result.status, 200);
  assertEquals(result.problems, [
    'expected reply success=true, got false',
    'the run did nothing: no insert, update, upsert or delete reached the backend',
  ]);
});

Deno.test('the baseline carries the reply shape, the named code and the did-nothing marker', async () => {
  const result = await runEntry({
    ...base,
    stub: [{ method: 'GET', path: '/rest/v1/jobs', body: '[]' }],
    expect: { body_has: { success: false, code: 'nothing_to_do' } },
  });
  assertEquals(result.problems, []);
  assertEquals(result.baseline, [
    'read   jobs [id] where state = ? -> 200 rows=0',
    '# outcome: reads=1 writes=0 rpc=0 model=0 vendor=0',
    '# did nothing: no insert, update, upsert or delete reached the backend',
    '# reply: 200 {code, detail, success} code="nothing_to_do" success=false',
    '',
  ].join('\n'));
  assert(!result.baseline.includes('PRIVATE-DETAIL-TEXT'));
});

Deno.test('the same function with a waiting job passes and has no did-nothing marker', async () => {
  const result = await runEntry({
    ...base,
    stub: [{ method: 'GET', path: '/rest/v1/jobs', body: '[{"id":7}]' }, { method: 'PATCH', path: '/rest/v1/jobs', status: 204 }],
    expect: { ...expect, writes: [{ method: 'PATCH', path: '/rest/v1/jobs', body_has: { state: 'done' } }] },
  });
  assertEquals(result.problems, []);
  assert(!result.baseline.includes('did nothing'), result.baseline);
  assert(result.baseline.includes('update jobs {state} where id = ? -> 204'), result.baseline);
});

Deno.test('checkReply: keys, fixed values, and a reply that is not JSON', () => {
  assertEquals(checkReply(200, '{"ok":true,"n":2}', { body_has: { ok: true, n: 2 }, body_keys: ['ok'] }), []);
  assertEquals(checkReply(200, '{"ok":true}', { body_keys: ['id'] }), ['the reply is missing the key id']);
  assertEquals(checkReply(200, 'oops', { body_has: { ok: true } }), ['the reply is not a JSON object, so its keys cannot be checked']);
});

Deno.test('a problem sentence never quotes free text from a reply', () => {
  const problems = checkReply(200, JSON.stringify({ status: 'A long private sentence from the reply.' }), { body_has: { status: 'queued' } });
  assertEquals(problems, ['expected reply status="queued", got (string, not shown)']);
  assertEquals(printable({ a: 1 }), '(object, not shown)');
  assertEquals(replyLine(500, 'plain text'), '# reply: 500 (not a JSON object)');
});

Deno.test('checkWrites: did_something false fails when a write happens', () => {
  const seen = [{ method: 'POST', path: '/rest/v1/t', query: '', body: { a: 1 } }];
  assertEquals(checkWrites({ did_something: false }, seen), ['the run was expected to write nothing, and made 1 write(s)']);
  assertEquals(checkWrites({ no_writes: [{ path: '/rest/v1/t' }] }, seen), ['forbidden write happened: any /rest/v1/t']);
});
