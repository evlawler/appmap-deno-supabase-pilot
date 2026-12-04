// CALLS TEXT: turn the calls log (calls-log.ts writes it, one JSON line per
// request) into the plain-text baseline a project commits and reviews.
//
// One line per request, in call order, readable in a pull-request diff:
//
//   read   orders [id, status] where id = ? (one) -> 200 rows=1
//   update orders {status} where id = ? -> 204
//   insert audit_log {order_id, stage} x2 -> 201
//   rpc    has_role {_role, _user_id} -> 200
//   auth   GET user -> 200
//   storage sign uploads/* -> 200
//   vendor POST api.vendor.example/v1/chat/completions {messages, model} prompt=writer@1 instructions=sha256:... model=... input=[user x1 5321ch] blocks=[material 0 items 0ch] -> 200
//   # outcome: reads=1 writes=2 rpc=1 model=1 vendor=1
//
// Values never appear: every filter value becomes "?", bodies are reduced to
// their sorted top-level keys, vendor query strings are dropped, and a model
// call's input is reduced to labels and counts. Pure functions, no I/O.
//
// "Backend" below means a Supabase-style backend: PostgREST under /rest/v1,
// auth under /auth/v1, storage under /storage/v1. `backendOrigin` says which
// origin that is in the run (the local stub's). Every other origin is a vendor.

import type { ModelInputShape } from '../shapes.ts';

export interface CallRecord {
  seq: number;
  method: string;
  url: string;
  headers?: Record<string, string>;
  bodyKeys: string[] | null;
  bodyRows: number | null;
  status: number;
  replyRows?: number | null;
  modelCall?: {
    model: string | null;
    instructionsSha256: string | null;
    instructionsChars: number;
    schemaSha256: string | null;
    cache: string[];
    input?: ModelInputShape;
  };
}

export interface CallsTextOptions {
  /** Origin of the backend (the local stub), for example http://127.0.0.1:54329. */
  backendOrigin: string;
  /** Sort the lines, for functions whose calls interleave from run to run. */
  sort?: boolean;
  /** sha256 of an instruction text -> the name to print for it (a prompt or skill name). */
  namesByHash?: Map<string, string>;
  /** The word printed before that name. Default `prompt`. */
  nameKey?: string;
  /**
   * Append the outcome lines: the counts, and a "did nothing" marker when no
   * write reached the backend. Off by default so existing baselines keep their text.
   */
  outcome?: boolean;
}

const PG_OPERATORS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch', 'in', 'is', 'isdistinct',
  'fts', 'plfts', 'phfts', 'wfts', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj', 'not',
]);
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);

/** `eq.123` -> `= ?`; `is.null` keeps its word; `not.is.null` -> `is not null`; `in.(a,b)` -> `in (?)`. */
export function describeFilter(column: string, raw: string): string {
  const value = String(raw ?? '');
  const parts = value.split('.');
  let negated = false;
  if (parts[0] === 'not') { negated = true; parts.shift(); }
  const op = parts.shift() ?? '';
  const rest = parts.join('.');
  const not = negated ? 'not ' : '';
  switch (op) {
    case 'eq': return `${column} ${negated ? '!=' : '='} ?`;
    case 'neq': return `${column} ${negated ? '=' : '!='} ?`;
    case 'is': return /^(null|true|false|unknown)$/i.test(rest) ? `${column} is ${not}${rest.toLowerCase()}` : `${column} is ${not}?`;
    case 'in': return `${column} ${not}in (?)`;
    case 'gt': return `${column} ${not}> ?`;
    case 'gte': return `${column} ${not}>= ?`;
    case 'lt': return `${column} ${not}< ?`;
    case 'lte': return `${column} ${not}<= ?`;
    case 'like': case 'ilike': case 'match': case 'imatch':
    case 'fts': case 'plfts': case 'phfts': case 'wfts':
    case 'cs': case 'cd': case 'ov': case 'sl': case 'sr': case 'nxr': case 'nxl': case 'adj':
      return `${column} ${not}${op} ?`;
    default:
      return PG_OPERATORS.has(op) ? `${column} ${not}${op} ?` : `${column} = ?`;
  }
}

/** `(a.eq.1,b.is.null)` -> `(a = ?, b is null)`: the structure of an or/and filter, no values. */
function describeLogic(raw: string): string {
  const inner = String(raw ?? '').replace(/^\(/, '').replace(/\)$/, '');
  const terms = splitTopLevel(inner).map((term) => {
    const m = term.match(/^(and|or|not\.(?:and|or))(\(.*\))$/);
    if (m) return `${m[1]}${describeLogic(m[2])}`;
    const dot = term.indexOf('.');
    if (dot < 0) return term;
    return describeFilter(term.slice(0, dot), term.slice(dot + 1));
  });
  return `(${terms.join(', ')})`;
}

function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((t) => t.trim()).filter(Boolean);
}

/** The PostgREST query string, described without its values. */
export function describeQuery(search: string) {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const where: string[] = [];
  let select: string | null = null, order: string | null = null, limit: string | null = null, offset: string | null = null, onConflict: string | null = null;
  for (const [key, value] of params) {
    if (key === 'select') select = value.replace(/\s+/g, '');
    else if (key === 'order') order = value;
    else if (key === 'limit') limit = value;
    else if (key === 'offset') offset = value;
    else if (key === 'on_conflict') onConflict = value;
    else if (key === 'or' || key === 'and') where.push(`${key}${describeLogic(value)}`);
    else if (key.startsWith('not.')) where.push(describeFilter(key.slice(4), `not.${value}`));
    else if (!RESERVED.has(key)) where.push(describeFilter(key, value));
  }
  return { select, where, order, limit, offset, onConflict };
}

function keysText(keys: string[] | null | undefined, rows: number | null | undefined): string {
  if (!keys) return '';
  const list = keys.length ? keys.join(', ') : '';
  return rows != null ? ` {${list}} x${rows}` : ` {${list}}`;
}


/** ` rows=N` when the log recorded how many rows the reply carried. */
function rowsText(record: CallRecord): string {
  return typeof record.replyRows === 'number' ? ` rows=${record.replyRows}` : '';
}

/** One call record -> one line. */
export function describeCall(record: CallRecord, options: CallsTextOptions): string {
  const url = new URL(record.url);
  const status = ` -> ${record.status}`;
  const headers = record.headers ?? {};
  if (url.origin === options.backendOrigin) {
    const p = url.pathname;
    if (p.startsWith('/auth/v1/')) return `auth   ${record.method} ${p.slice('/auth/v1/'.length)}${status}`;
    if (p.startsWith('/storage/v1/object/')) {
      const [op, bucket] = p.slice('/storage/v1/object/'.length).split('/');
      return `storage ${op}${bucket ? ` ${bucket}/*` : ''}${status}`;
    }
    if (p.startsWith('/rest/v1/rpc/')) return `rpc    ${p.slice('/rest/v1/rpc/'.length)}${keysText(record.bodyKeys, null)}${status}${rowsText(record)}`;
    if (p.startsWith('/rest/v1/')) {
      const table = p.slice('/rest/v1/'.length).replace(/\/$/, '');
      const q = describeQuery(url.search);
      const where = q.where.length ? ` where ${q.where.join(', ')}` : '';
      const tail = [q.order ? `order ${q.order}` : '', q.limit ? `limit ${q.limit}` : '', q.offset ? `offset ${q.offset}` : '']
        .filter(Boolean).map((t) => ` ${t}`).join('');
      const one = String(headers.accept ?? '').includes('vnd.pgrst.object') ? ' (one)' : '';
      if (record.method === 'GET' || record.method === 'HEAD') {
        return `read   ${table}${q.select ? ` [${q.select}]` : ''}${where}${tail}${one}${status}${rowsText(record)}`;
      }
      // A write's reply carries rows only when the caller asked for them back
      // (Prefer: return=representation). Then "updated 0 rows" is visible.
      const wrote = String(headers.prefer ?? '').includes('return=representation') ? rowsText(record) : '';
      if (record.method === 'POST') {
        const upsert = /resolution=merge-duplicates|resolution=ignore-duplicates/.test(String(headers.prefer ?? '')) || q.onConflict;
        const verb = upsert ? 'upsert' : 'insert';
        const conflict = q.onConflict ? ` on ${q.onConflict}` : '';
        return `${verb} ${table}${keysText(record.bodyKeys, record.bodyRows)}${conflict}${where}${status}${wrote}`;
      }
      if (record.method === 'PATCH') return `update ${table}${keysText(record.bodyKeys, record.bodyRows)}${where}${status}${wrote}`;
      if (record.method === 'DELETE') return `delete ${table}${where}${status}${wrote}`;
      return `${record.method.toLowerCase()} ${table}${where}${status}`;
    }
    return `backend ${record.method} ${p}${status}`;
  }
  // A vendor: host and path only, never the query string (keys or tokens ride there).
  const base = `vendor ${record.method} ${url.host}${url.pathname}${keysText(record.bodyKeys, record.bodyRows)}`;
  return `${base}${modelCallText(record.modelCall, options.namesByHash, options.nameKey)}${status}`;
}

/** ` input=[user x1 5321ch] blocks=[material 0 items 0ch, notes absent] unlisted=2` */
export function modelInputText(input: ModelInputShape | undefined): string {
  if (!input) return '';
  const roles = Object.entries(input.roles).map(([role, t]) => `${role} x${t.messages} ${t.chars}ch`).join(', ');
  const blocks = input.blocks.map((b) => (b.absent ? `${b.label} absent` : `${b.label} ${b.items} items ${b.chars}ch`)).join(', ');
  return ` input=[${roles}]${input.blocks.length ? ` blocks=[${blocks}]` : ''}${input.unlisted ? ` unlisted=${input.unlisted}` : ''}`;
}

/**
 * A model call names the prompt whose instructions it sent. The log carries
 * only the SHA-256 of the instruction text; `namesByHash` turns it into a
 * name. No match prints `prompt=unknown`, so a pull request can see
 * instructions that came from somewhere other than a known prompt file.
 */
export function modelCallText(modelCall: CallRecord['modelCall'], namesByHash: Map<string, string> = new Map(), nameKey = 'prompt'): string {
  if (!modelCall) return '';
  if (!modelCall.instructionsSha256 && !modelCall.input) return '';
  const short = (hex: string) => `sha256:${String(hex).slice(0, 12)}`;
  const parts: string[] = [];
  if (modelCall.instructionsSha256) {
    parts.push(` ${nameKey}=${namesByHash.get(modelCall.instructionsSha256) ?? 'unknown'}`);
    parts.push(` instructions=${short(modelCall.instructionsSha256)}`);
  }
  if (modelCall.schemaSha256) parts.push(` schema=${short(modelCall.schemaSha256)}`);
  if (modelCall.model) parts.push(` model=${modelCall.model}`);
  if (Array.isArray(modelCall.cache) && modelCall.cache.length) parts.push(` cache=${modelCall.cache.join(',')}`);
  parts.push(modelInputText(modelCall.input));
  return parts.join('');
}

/** Counts for the run log and the outcome lines. */
export function callsSummary(records: CallRecord[], { backendOrigin }: { backendOrigin: string }) {
  let reads = 0, writes = 0, rpc = 0, vendor = 0, model = 0, other = 0;
  for (const r of records) {
    const url = new URL(r.url);
    if (url.origin !== backendOrigin) { vendor += 1; if (r.modelCall) model += 1; continue; }
    if (url.pathname.startsWith('/rest/v1/rpc/')) { rpc += 1; continue; }
    if (!url.pathname.startsWith('/rest/v1/')) { other += 1; continue; }
    if (r.method === 'GET' || r.method === 'HEAD') reads += 1; else writes += 1;
  }
  return { reads, writes, rpc, vendor, model, other };
}

/**
 * The outcome lines. The second line is the "did nothing" marker: the run
 * made no insert, update, upsert or delete. A database function (rpc) may
 * write, and the log cannot tell, so the rpc count is printed beside it.
 */
export function outcomeLines(records: CallRecord[], { backendOrigin }: { backendOrigin: string }): string[] {
  const s = callsSummary(records, { backendOrigin });
  const lines = [`# outcome: reads=${s.reads} writes=${s.writes} rpc=${s.rpc} model=${s.model} vendor=${s.vendor}`];
  if (s.writes === 0) lines.push(`# did nothing: no insert, update, upsert or delete reached the backend${s.rpc ? ` (rpc calls: ${s.rpc})` : ''}`);
  return lines;
}

/** The whole baseline text. */
export function callsText(records: CallRecord[], options: CallsTextOptions): string {
  const lines = [...records]
    .sort((a, b) => a.seq - b.seq)
    .map((r) => describeCall(r, options));
  if (options.sort) lines.sort();
  if (options.outcome) lines.push(...outcomeLines(records, options));
  return lines.join('\n') + (lines.length ? '\n' : '');
}

/** Parse the JSONL log; a bad line is skipped, never guessed at. */
export function parseCallsLog(text: string): CallRecord[] {
  const out: CallRecord[] = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skipped */ }
  }
  return out;
}
