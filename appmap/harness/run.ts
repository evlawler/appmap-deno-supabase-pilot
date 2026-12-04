// RUN ONE ENTRY: start a local backend stub, run one function file under the
// recorder, send it one stamped request, and hand back what happened: the
// reply, the recording, the calls log and every request the stub received.
//
// This is the small, generic core of a gold-trace driver. A project's own
// driver adds its manifest, its baselines and its compare step around it.
// The tests under tests/ use it with made-up functions.
//
// No transform is run here: the entry file is recorded through the preload
// alone, so the recording holds the request, the reply and every outbound
// call. Use bin/appmap-deno.ts when the function's own calls are wanted too.
//
// Nothing here prints a body. Bodies the stub receives stay in memory for the
// checks and are handed back to the caller, never logged.

import { type CallRecord, callsText, parseCallsLog } from './calls-text.ts';
import { checkReply, checkWrites, type Expect, replyLine, type SeenRequest } from './expect.ts';

export type { Expect, SeenRequest };

export interface StubRule {
  method?: string;
  /** Path prefix, for example /rest/v1/orders. */
  path: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Only match when the decoded query string contains this text. */
  query_contains?: string;
}

export interface FixtureRule {
  /** URL prefix of an outside host. */
  match: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** How long this host takes to answer. Jumps the fixed clock when `now` is set, else a real wait. */
  delay_ms?: number;
  /** Wait for real even when `now` is set. */
  real_delay?: boolean;
}

export interface Entry {
  name: string;
  /** The function's entry file. */
  file: string;
  request: { method?: string; path?: string; headers?: Record<string, string>; body?: string };
  /** Canned replies of the backend stub. Anything else gets an empty JSON reply. */
  stub?: StubRule[];
  /** Canned replies of outside hosts. */
  fixtures?: FixtureRule[];
  env?: Record<string, string>;
  /** Record rows returned and model input shapes in the calls log. */
  shapes?: boolean;
  /** The strict list of model input block labels to report. */
  model_block_labels?: string[];
  /** The time the function sees at the start of the run, as an ISO time. */
  now?: string;
  /** `advance` (default): time moves on from `now`. `frozen`: it stands still. */
  clock?: 'advance' | 'frozen';
  /** Replace query values by "?" in the recording and the calls log. */
  redact_urls?: boolean;
  /**
   * A simulated time limit, in milliseconds as the function sees them. A
   * function still working at the limit is stopped there and the entry fails,
   * unless `expect.within_time_limit` is false.
   */
  time_limit_ms?: number;
  /** How long the recorder waits for background work before closing. Default 15 s. */
  background_settle_ms?: number;
  /** What must be true of the run. */
  expect?: Expect;
}

export interface RunResult {
  /** HTTP status of the reply, or 0 when the function never answered. */
  status: number;
  text: string;
  // deno-lint-ignore no-explicit-any
  recording: any;
  calls: CallRecord[];
  seen: SeenRequest[];
  backendOrigin: string;
  /** The function's own output, for debugging a failing entry. */
  output: string;
  /** What the entry expected and did not get. Empty when all is well. */
  problems: string[];
  /**
   * The text to commit as this entry's baseline: one line per call, then the
   * reply line and the outcome lines. Counts, keys and fixed codes only.
   */
  baseline: string;
}

export interface RunOptions {
  functionPort?: number;
  stubPort?: number;
  /** How long to wait for the recording file. Default 30 s. */
  recordingTimeoutMs?: number;
}

const here = new URL('.', import.meta.url);
const preloadOf = (name: string) => new URL(`../${name}`, here).pathname;

// PostgREST answers a single-row read (Accept: application/vnd.pgrst.object)
// with one object and every other read with a list. A rule's canned JSON is
// reshaped to match, so one rule serves both kinds of query.
function shapeLikePostgrest(body: string, accept: string | null): string {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return body; }
  if (parsed === null || typeof parsed !== 'object') return body;
  const wantsOne = String(accept ?? '').includes('vnd.pgrst.object');
  if (wantsOne && Array.isArray(parsed)) return JSON.stringify(parsed[0] ?? {});
  if (!wantsOne && !Array.isArray(parsed)) return JSON.stringify([parsed]);
  return body;
}

function startStub(rules: StubRule[], seen: SeenRequest[], port: number): Deno.HttpServer {
  return Deno.serve({ port, hostname: '127.0.0.1', onListen: () => {} }, async (req) => {
    const url = new URL(req.url);
    const raw = await req.text();
    let body: unknown = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    let query = url.search;
    try { query = decodeURIComponent(url.search); } catch { /* keep it encoded */ }
    seen.push({ method: req.method, path: url.pathname, query, body });
    const rule = rules.find((r) => (!r.method || r.method === req.method) && url.pathname.startsWith(r.path)
      && (!r.query_contains || query.includes(r.query_contains)));
    const accept = req.headers.get('accept');
    const isTable = url.pathname.startsWith('/rest/v1/') && !url.pathname.startsWith('/rest/v1/rpc/');
    const text = rule
      ? (isTable ? shapeLikePostgrest(rule.body ?? '', accept) : rule.body ?? '')
      : (accept?.includes('vnd.pgrst.object') ? '{}' : '[]');
    const status = rule?.status ?? 200;
    return new Response(status === 204 ? null : text, {
      status,
      headers: { 'content-type': 'application/json', ...(rule?.headers ?? {}) },
    });
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      const conn = await Deno.connect({ port, hostname: '127.0.0.1' });
      conn.close();
      return;
    } catch {
      if (performance.now() > deadline) throw new Error(`port ${port} never opened`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function waitForRecording(dir: string, timeoutMs: number): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    for await (const item of Deno.readDir(dir)) {
      if (item.name.endsWith('.appmap.json')) return `${dir}/${item.name}`;
    }
    if (performance.now() > deadline) throw new Error('no recording was written');
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * What the recording's metadata says about background work and the time
 * limit: lines for the baseline, and problems for the entry.
 */
// deno-lint-ignore no-explicit-any
export function runFacts(metadata: any, expect: Expect): { lines: string[]; problems: string[] } {
  const lines: string[] = [];
  const problems: string[] = [];
  const bg = metadata.background;
  if (bg) {
    const threw = bg.exceptions?.length ? ` (${bg.exceptions.join(', ')})` : '';
    lines.push(`# background: tasks=${bg.tasks} failed=${bg.failed}${threw}${bg.timed_out ? ' not settled' : ''}`);
    if (bg.failed > 0 && !expect.background_may_fail) {
      problems.push(`background work failed after the reply: ${bg.failed} of ${bg.tasks} task(s)${threw}`);
    }
    if (bg.timed_out) problems.push('background work had not settled when the recorder stopped waiting');
  }
  const limit = metadata.time_limit;
  if (limit) {
    const wantWithin = expect.within_time_limit !== false;
    lines.push(`# time limit: ${limit.limit_ms} ms, ${limit.exceeded ? `still working at the limit (reply ${limit.reply_sent ? 'sent' : 'not sent'})` : 'finished in time'}`);
    if (limit.exceeded && wantWithin) {
      problems.push(`the function was still working at the ${limit.limit_ms} ms time limit and was stopped (reply ${limit.reply_sent ? 'sent' : 'not sent'})`);
    }
    if (!limit.exceeded && !wantWithin) problems.push(`the function was expected to run past the ${limit.limit_ms} ms time limit, and finished in time`);
  }
  return { lines, problems };
}

/** The environment and the preloads an entry asks for. Kept apart so each option is one line. */
function environmentOf(entry: Entry, tmp: string, backendOrigin: string): Record<string, string> {
  const env: Record<string, string> = {
    ...(entry.env ?? {}),
    SUPABASE_URL: backendOrigin,
    SUPABASE_ANON_KEY: 'fixture-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-key',
    APPMAP_DIR: `${tmp}/requests`,
    APPMAP_CALLS_LOG: `${tmp}/calls.jsonl`,
    APPMAP_FIXTURES: `${tmp}/fixtures.json`,
  };
  if (entry.shapes) env.APPMAP_CALLS_SHAPES = '1';
  if (entry.now) env.APPMAP_NOW = entry.now;
  if (entry.clock) env.APPMAP_CLOCK = entry.clock;
  if (entry.time_limit_ms) env.APPMAP_WALL_LIMIT_MS = String(entry.time_limit_ms);
  if (entry.background_settle_ms) env.APPMAP_BACKGROUND_SETTLE_MS = String(entry.background_settle_ms);
  if (entry.redact_urls) env.APPMAP_REDACT_URLS = '1';
  if (entry.model_block_labels?.length) env.APPMAP_MODEL_BLOCK_LABELS = entry.model_block_labels.join(',');
  return env;
}

export async function runEntry(entry: Entry, options: RunOptions = {}): Promise<RunResult> {
  const functionPort = options.functionPort ?? 8000;
  const stubPort = options.stubPort ?? 54329;
  const backendOrigin = `http://127.0.0.1:${stubPort}`;
  const tmp = await Deno.makeTempDir({ prefix: 'appmap-entry-' });
  await Deno.mkdir(`${tmp}/requests`, { recursive: true });
  await Deno.writeTextFile(`${tmp}/fixtures.json`, JSON.stringify({ rules: entry.fixtures ?? [] }));

  const seen: SeenRequest[] = [];
  const stub = startStub(entry.stub ?? [], seen, stubPort);
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      // In this order: the fixture answers outside hosts, the calls log wraps
      // it (so it sees those answers too), and the recorder wraps both.
      '--preload', preloadOf('fixture-fetch.ts'),
      '--preload', preloadOf('calls-log.ts'),
      '--preload', preloadOf('preload.ts'),
      '-A', '--no-check', '--quiet',
      entry.file,
    ],
    env: { ...environmentOf(entry, tmp, backendOrigin), DENO_SERVE_ADDRESS: `tcp:127.0.0.1:${functionPort}`, APPMAP_APP: entry.name },
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  const outputOf = (async () => {
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return out + err;
  })();

  try {
    await waitForPort(functionPort, 60_000);
    let status = 0;
    let text = '';
    try {
      const response = await fetch(`http://127.0.0.1:${functionPort}${entry.request.path ?? '/'}`, {
        method: entry.request.method ?? 'POST',
        headers: { ...(entry.request.headers ?? {}), traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01' },
        body: entry.request.body,
      });
      status = response.status;
      text = await response.text();
    } catch {
      // The function went away before it answered. Status stays 0.
    }
    // The recording closes only once background work has settled, so by the
    // time the file exists the stub has seen everything the function did.
    const file = await waitForRecording(`${tmp}/requests`, options.recordingTimeoutMs ?? 30_000);
    const recording = JSON.parse(await Deno.readTextFile(file));
    let calls: CallRecord[] = [];
    try { calls = parseCallsLog(await Deno.readTextFile(`${tmp}/calls.jsonl`)); } catch { /* no outbound call was made */ }
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    await child.status;
    const expect = entry.expect ?? {};
    const facts = runFacts(recording.metadata ?? {}, expect);
    const problems = [...checkReply(status, text, expect), ...checkWrites(expect, seen), ...facts.problems];
    const baseline = callsText(calls, { backendOrigin, outcome: true })
      + [replyLine(status, text, expect), ...facts.lines].join('\n') + '\n';
    return { status, text, recording, calls, seen, backendOrigin, output: await outputOf, problems, baseline };
  } finally {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    await child.status;
    await stub.shutdown();
    await Deno.remove(tmp, { recursive: true });
  }
}
