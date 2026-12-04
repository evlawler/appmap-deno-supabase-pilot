// Clock control: the function sees the time the entry sets.
import { assert, assertEquals } from './assert.ts';
import { installClock, installedClock } from '../appmap/clock.ts';
import { runEntry } from '../appmap/harness/run.ts';

const today = {
  name: 'today',
  file: new URL('./functions/today.ts', import.meta.url).pathname,
  request: { method: 'GET' },
};

Deno.test('without a fixed clock the date-dependent path follows the real date', async () => {
  const result = await runEntry(today);
  assertEquals(JSON.parse(result.text).year, new Date().getUTCFullYear());
});

Deno.test('APPMAP_NOW pins the date the function sees', async () => {
  const result = await runEntry({ ...today, now: '2031-03-04T05:06:07Z' });
  const body = JSON.parse(result.text);
  assertEquals(body.state, 'open');
  assert(body.nowIso.startsWith('2031-03-04T05:06'), body.nowIso);
  assertEquals([body.asText, body.isDate, body.parsed], [true, true, 946771200000]);
});

Deno.test('frozen: the time is exactly the start time', async () => {
  const result = await runEntry({ ...today, now: '2031-03-04T05:06:07Z', clock: 'frozen' });
  assertEquals(JSON.parse(result.text).nowIso, '2031-03-04T05:06:07.000Z');
});

Deno.test('installClock: Date, Date(), performance.now and a jump', async () => {
  const RealDate = Date;
  const start = RealDate.UTC(2031, 0, 1);
  const clock = installClock(start, 'frozen');
  try {
    assert(installedClock() === clock);
    assertEquals(Date.now(), start);
    assertEquals(new Date().getTime(), start);
    assertEquals(typeof (Date as unknown as () => string)(), 'string');
    assert(new Date() instanceof RealDate && new Date() instanceof Date);
    assertEquals(new Date(5).getTime(), 5);
    const before = performance.now();
    let heard = 0;
    clock.onAdvance(() => { heard += 1; });
    await clock.advance(90_000);
    assertEquals(Date.now(), start + 90_000);
    assertEquals(Math.round(performance.now() - before), 90_000);
    assertEquals([clock.elapsed(), heard], [90_000, 1]);
  } finally {
    clock.restore();
  }
  assert(Date === RealDate && installedClock() === undefined);
});
