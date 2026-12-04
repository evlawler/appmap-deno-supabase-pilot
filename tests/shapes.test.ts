// Rows returned and model input shape: counts in the baseline, values nowhere.
import { assert, assertEquals } from './assert.ts';
import { modelInputShape, rowsIn } from '../appmap/shapes.ts';
import { redactUrl } from '../appmap/recorder/redact.ts';
import { callsText } from '../appmap/harness/calls-text.ts';
import { type Entry, runEntry } from '../appmap/harness/run.ts';

const SECRET_NOTE = 'SECRET-NOTE-TEXT-7f3a9c';
const SECRET_KEY = 'sk-SECRET-KEY-51e2d0';
const SECRET_SUBJECT = 'SECRET-SUBJECT-88aa';
const SECRET_DRAFT = 'SECRET-DRAFT-TEXT-c0ffee';

const modelReply = JSON.stringify({ choices: [{ message: { content: SECRET_DRAFT } }] });

function writerEntry(notes: unknown[]): Entry {
  return {
    name: 'writer',
    file: new URL('./functions/writer.ts', import.meta.url).pathname,
    request: { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: SECRET_SUBJECT }) },
    stub: [
      { method: 'GET', path: '/rest/v1/notes', body: JSON.stringify(notes) },
      { method: 'POST', path: '/rest/v1/drafts', status: 201, body: '' },
    ],
    fixtures: [{ match: 'https://model.example/', body: modelReply }],
    env: { MODEL_KEY: SECRET_KEY },
    shapes: true,
  };
}

Deno.test('modelInputShape counts blocks, zero included, and reports no text', () => {
  const shape = modelInputShape({
    messages: [
      { role: 'system', content: 'instructions' },
      { role: 'user', content: '<material>\n- one\n- two\n</material>\n<profile></profile>' },
    ],
  })!;
  assertEquals(shape.blocks, [
    { label: 'material', items: 2, chars: 11 },
    { label: 'profile', items: 0, chars: 0 },
  ]);
  assertEquals(shape.roles.user.messages, 1);
});

Deno.test('modelInputShape reads a JSON user message by its keys', () => {
  const shape = modelInputShape({
    messages: [{ role: 'user', content: JSON.stringify({ material: [], pending_items: ['a', 'b', 'c'], title: '' }) }],
  })!;
  assertEquals(shape.blocks.map((b) => [b.label, b.items]), [['material', 0], ['pending_items', 3], ['title', 0]]);
});

Deno.test('the strict label list reports only listed labels and marks a missing one absent', () => {
  const shape = modelInputShape({
    messages: [{ role: 'user', content: '<private-tag>x</private-tag>\nMATERIAL:\nfirst\n\nsecond' }],
  }, ['material', 'profile'])!;
  assertEquals(shape.blocks, [
    { label: 'material', items: 2, chars: 'first\n\nsecond'.length },
    { label: 'profile', items: 0, chars: 0, absent: true },
  ]);
  assertEquals(shape.unlisted, 1);
});

Deno.test('a label that is not shaped like an identifier is never reported', () => {
  const shape = modelInputShape({ messages: [{ role: 'user', content: JSON.stringify({ 'a secret sentence as a key': 1 }) }] })!;
  assertEquals(shape.blocks, []);
  assertEquals(shape.unlisted, 1);
});

Deno.test('rowsIn', () => {
  assertEquals(rowsIn([]), 0);
  assertEquals(rowsIn([{}, {}]), 2);
  assertEquals(rowsIn({ id: 1 }), 1);
  assertEquals(rowsIn({}), 0);
  assertEquals(rowsIn('text'), null);
});

Deno.test('a run with two notes records rows=2 and a material block of 2 items', async () => {
  const result = await runEntry(writerEntry([{ id: 1, text: SECRET_NOTE }, { id: 2, text: `${SECRET_NOTE}-b` }]));
  assertEquals(result.status, 200);
  const text = callsText(result.calls, { backendOrigin: result.backendOrigin });
  assert(text.includes('read   notes [id,text] where subject = ? -> 200 rows=2'), text);
  assert(/blocks=\[subject 1 items \d+ch, material 2 items \d+ch\]/.test(text), text);
});

Deno.test('a run with no notes records rows=0 and a material block of 0 items', async () => {
  const result = await runEntry(writerEntry([]));
  const text = callsText(result.calls, { backendOrigin: result.backendOrigin });
  assert(text.includes('rows=0'), text);
  assert(text.includes('material 0 items 0ch'), text);
});

Deno.test('with shapes off, the calls text is what it was before', async () => {
  const entry = { ...writerEntry([{ id: 1, text: SECRET_NOTE }]), shapes: false };
  const result = await runEntry(entry);
  const text = callsText(result.calls, { backendOrigin: result.backendOrigin });
  assert(!text.includes('rows='), text);
  assert(!text.includes('input='), text);
  assert(!text.includes('blocks='), text);
});

Deno.test('no secret-looking value reaches the calls log, the calls text or the recording', async () => {
  const result = await runEntry(writerEntry([{ id: 1, text: SECRET_NOTE }]));
  const everything = [
    JSON.stringify(result.calls),
    callsText(result.calls, { backendOrigin: result.backendOrigin, outcome: true }),
    JSON.stringify(result.recording),
    result.output,
  ].join('\n');
  // The request body, a row, the model's reply, and a vendor key.
  for (const secret of [SECRET_NOTE, SECRET_KEY, SECRET_DRAFT]) {
    assert(!everything.includes(secret), `a value leaked: ${secret.slice(0, 12)}...`);
  }
  // A filter value rides in the URL. The calls text must drop it.
  assert(!callsText(result.calls, { backendOrigin: result.backendOrigin }).includes(SECRET_SUBJECT));
});

Deno.test('with URL redaction on, a filter value is in no output at all, and the calls text is the same', async () => {
  const plain = await runEntry(writerEntry([{ id: 1, text: SECRET_NOTE }]));
  const result = await runEntry({ ...writerEntry([{ id: 1, text: SECRET_NOTE }]), redact_urls: true });
  const everything = [JSON.stringify(result.calls), JSON.stringify(result.recording), result.output].join('\n');
  for (const secret of [SECRET_NOTE, SECRET_KEY, SECRET_DRAFT, SECRET_SUBJECT]) {
    assert(!everything.includes(secret), `a value leaked: ${secret.slice(0, 12)}...`);
  }
  // The request itself was sent unchanged: the stub saw the real filter.
  assert(result.seen.some((r) => r.query.includes(SECRET_SUBJECT)));
  assertEquals(
    callsText(result.calls, { backendOrigin: result.backendOrigin }),
    callsText(plain.calls, { backendOrigin: plain.backendOrigin }),
  );
});

Deno.test('redactUrl keeps the shape of a PostgREST query and drops its values', () => {
  const url = 'http://b.example/rest/v1/t?select=id,name&email=eq.a@b.example&deleted_at=is.null&id=in.(1,2)&or=(a.eq.5,b.is.null)&order=id.desc';
  const out = decodeURIComponent(redactUrl(url, { postgrest: true }));
  assertEquals(out, 'http://b.example/rest/v1/t?select=id,name&email=eq.?&deleted_at=is.null&id=in.(?)&or=(a.eq.?,b.is.null)&order=id.desc');
  assertEquals(redactUrl('https://v.example/x?key=abc&q=hello'), 'https://v.example/x?key=?&q=?');
});
