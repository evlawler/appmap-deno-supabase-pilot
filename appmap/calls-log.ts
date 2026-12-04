// CALLS LOG — a preload that writes down every outbound request a function
// makes while it runs under the gold-trace harness: the backend reads and
// writes (every database call is an HTTP call to PostgREST), the auth and
// storage calls, and the vendor calls the fixture preload answers.
//
// Why: a gold trace that shows function calls but no queries and no
// endpoints cannot show the failure it exists to catch (code that reads
// correctly and behaves differently at the seam). The AppMap keeps the
// endpoints, but as a binary baseline nobody reads in a pull request, and
// without the query. A harness turns this log into a plain-text data-calls
// baseline, one line per call, that is committed and compared as text.
//
// Order: this preload must be installed AFTER fixture-fetch.ts (so it is the
// outer wrapper and sees the vendor requests the fixture answers) and before
// the recorder's own preload (which wraps it in turn). bin/appmap-deno.ts
// installs APPMAP_EXTRA_PRELOADS in the order given.
//
// What is written, one JSON line per request: method, URL, the few request
// headers that change a PostgREST call's meaning (accept, prefer,
// content-type), the top-level KEYS of a JSON body (never a value), the row
// count of an array body, and the response status. No body text, no header
// values beyond those three, no query values: the normaliser drops filter
// values before anything is committed.

// A model call also records WHICH instructions it sent, because a changed
// prompt is a behaviour change even when no code moved. The instruction text is the system message (or the `system` field); only its
// SHA-256 and its length are written, never the text. A changed prompt file changes
// the hash and so fails the baseline even when no code moved. The schema the
// reply must match is hashed the same way, and the model name is kept because
// a model change is a behaviour change.
//
// SHAPES (opt in with APPMAP_CALLS_SHAPES=1). Two more facts per call, both
// counts, never a value:
//   - replyRows: how many rows a JSON reply carried. "This read returned 0
//     rows" then sits in the baseline and fails when it changes.
//   - modelCall.input: which labelled blocks a model call's input carried,
//     with each block's item count and character count, zero included.
//     "The writer was sent 0 items of material" becomes a recorded fact.
// APPMAP_MODEL_BLOCK_LABELS (comma separated) is the strict setting: only
// those labels are reported, and a listed label that is missing is reported
// as absent. See shapes.ts.
import { modelInputShape, rowsIn, type ModelInputShape } from './shapes.ts';
import { supabaseRedactor } from './recorder/redact.ts';

interface ModelCallShape {
  model: string | null;
  instructionsSha256: string | null;
  instructionsChars: number;
  schemaSha256: string | null;
  /** Which blocks ask for Anthropic prompt caching ("system", "user"); empty when none. */
  cache: string[];
  /** Only with APPMAP_CALLS_SHAPES: the input's blocks and counts. */
  input?: ModelInputShape;
}

interface CallRecord {
  seq: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyKeys: string[] | null;
  bodyRows: number | null;
  status: number;
  modelCall?: ModelCallShape;
  /** Only with APPMAP_CALLS_SHAPES: rows in a JSON reply, null when not known. */
  replyRows?: number | null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The instruction text a chat-completion or Anthropic-style body carries, or null. */
function instructionText(parsed: Record<string, unknown>): string | null {
  const parts: string[] = [];
  if (Array.isArray(parsed.messages)) {
    for (const m of parsed.messages as Array<{ role?: string; content?: unknown }>) {
      if (m?.role !== 'system') continue;
      if (typeof m.content === 'string') parts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const c of m.content as Array<{ text?: unknown }>) if (typeof c?.text === 'string') parts.push(c.text);
      }
    }
  }
  if (typeof parsed.system === 'string') parts.push(parsed.system);
  else if (Array.isArray(parsed.system)) {
    for (const c of parsed.system as Array<{ text?: unknown }>) if (typeof c?.text === 'string') parts.push(c.text);
  }
  return parts.length ? parts.join('\n---\n') : null;
}

/** Blocks carrying cache_control: a prompt-caching change is a behaviour change. */
function cachedBlocks(body: Record<string, unknown>): string[] {
  const marked = (v: unknown) => Array.isArray(v) && v.some((c) => !!c && typeof c === 'object' && 'cache_control' in (c as Record<string, unknown>));
  const out: string[] = [];
  if (marked(body.system)) out.push('system');
  if (Array.isArray(body.messages) && (body.messages as Array<{ content?: unknown }>).some((m) => marked(m?.content))) out.push('user');
  return out;
}

async function modelCallShape(parsed: unknown): Promise<ModelCallShape | null> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  const text = instructionText(body);
  const input = shapesOn ? modelInputShape(body, blockLabels) : null;
  // Without shapes, a model call is known by its instructions, as before.
  // With shapes, any body with a `messages` list is one, instructions or not.
  if (text === null && input === null) return null;
  const schema = body.response_format ?? body.output_schema ?? null;
  return {
    model: typeof body.model === 'string' ? body.model : null,
    instructionsSha256: text === null ? null : await sha256Hex(text),
    instructionsChars: text === null ? 0 : text.length,
    schemaSha256: schema ? await sha256Hex(JSON.stringify(schema)) : null,
    cache: cachedBlocks(body),
    ...(input ? { input } : {}),
  };
}

const logPath = Deno.env.get('APPMAP_CALLS_LOG');
// APPMAP_REDACT_URLS=1: query values are replaced by "?" before the URL is written here.
const redact = Deno.env.get('APPMAP_REDACT_URLS') === '1' ? supabaseRedactor(Deno.env.get('SUPABASE_URL')) : null;
const shapesOn = Deno.env.get('APPMAP_CALLS_SHAPES') === '1';
const blockLabels = (Deno.env.get('APPMAP_MODEL_BLOCK_LABELS') ?? '').split(',').map((l) => l.trim()).filter(Boolean);

/** Rows in a JSON reply, read from a copy so the function's own read is untouched. */
async function replyRows(response: Response): Promise<number | null> {
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('json') || !response.body) return null;
  try {
    const text = await response.clone().text();
    if (!text.trim()) return 0;
    return rowsIn(JSON.parse(text));
  } catch {
    return null;
  }
}
const CAPTURED = ['accept', 'prefer', 'content-type'];
let seq = 0;

function pick(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of CAPTURED) {
    const value = headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

async function bodyShape(request: Request): Promise<{ keys: string[] | null; rows: number | null; modelCall: ModelCallShape | null }> {
  if (!request.body) return { keys: null, rows: null, modelCall: null };
  const type = request.headers.get('content-type') ?? '';
  if (!type.includes('json')) return { keys: ['<non-json body>'], rows: null, modelCall: null };
  try {
    const parsed = JSON.parse(await request.clone().text());
    if (Array.isArray(parsed)) {
      const first = parsed.find((row) => row && typeof row === 'object') ?? {};
      return { keys: Object.keys(first).sort(), rows: parsed.length, modelCall: null };
    }
    if (parsed && typeof parsed === 'object') {
      return { keys: Object.keys(parsed).sort(), rows: null, modelCall: await modelCallShape(parsed) };
    }
    return { keys: [], rows: null, modelCall: null };
  } catch {
    return { keys: ['<unparsed body>'], rows: null, modelCall: null };
  }
}

function append(record: CallRecord): void {
  if (!logPath) return;
  try {
    Deno.writeTextFileSync(logPath, JSON.stringify(record) + '\n', { append: true });
  } catch {
    // The log is an aid to the harness; a failed write never changes the function's behaviour.
  }
}

if (logPath) {
  const underlying = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const record: CallRecord = {
      seq: ++seq,
      method: request.method,
      url: redact ? redact(request.url) : request.url,
      headers: pick(request.headers),
      bodyKeys: null,
      bodyRows: null,
      status: 0,
    };
    const shape = await bodyShape(request);
    record.bodyKeys = shape.keys;
    record.bodyRows = shape.rows;
    if (shape.modelCall) record.modelCall = shape.modelCall;
    try {
      const response = await underlying(request);
      record.status = response.status;
      if (shapesOn) record.replyRows = await replyRows(response);
      append(record);
      return response;
    } catch (err) {
      append(record); // status 0: the request never got an answer
      throw err;
    }
  }) as typeof fetch;
}
