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
interface ModelCallShape {
  model: string | null;
  instructionsSha256: string | null;
  instructionsChars: number;
  schemaSha256: string | null;
  /** Which blocks ask for Anthropic prompt caching ("system", "user"); empty when none. */
  cache: string[];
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
  if (text === null) return null;
  const schema = body.response_format ?? body.output_schema ?? null;
  return {
    model: typeof body.model === 'string' ? body.model : null,
    instructionsSha256: await sha256Hex(text),
    instructionsChars: text.length,
    schemaSha256: schema ? await sha256Hex(JSON.stringify(schema)) : null,
    cache: cachedBlocks(body),
  };
}

const logPath = Deno.env.get('APPMAP_CALLS_LOG');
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
      url: request.url,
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
      append(record);
      return response;
    } catch (err) {
      append(record); // status 0: the request never got an answer
      throw err;
    }
  }) as typeof fetch;
}
