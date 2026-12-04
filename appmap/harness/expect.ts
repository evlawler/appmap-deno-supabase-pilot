// EXPECTATIONS: what an entry says must be true of a run, checked in plain code.
//
// The point of these checks is truthfulness of the outcome. A function can
// answer HTTP 200 with a body that says `success: false`. A step can report
// "ok" having written nothing. Neither shows in a status code, so an entry
// can now say what the reply body must carry and that a write must happen.
//
// Problems are returned as plain sentences. A sentence names keys and fixed
// codes (true, false, a number, a short code such as "queued"). It never
// quotes other text from a reply or a request body.

export type Scalar = string | number | boolean | null;

export interface WriteRule {
  method?: string;
  /** Path prefix, for example /rest/v1/orders. */
  path: string;
  query_contains?: string;
  /** Every named key must equal the given value, on the body or on any row of a list body. */
  body_has?: Record<string, Scalar>;
}

export interface Expect {
  /** HTTP status of the reply. */
  status?: number;
  /** Top-level keys of the JSON reply that must equal these fixed values, for example { success: true }. */
  body_has?: Record<string, Scalar>;
  /** Top-level keys the JSON reply must carry, whatever their value. */
  body_keys?: string[];
  body_must_contain?: string[];
  body_must_not_contain?: string[];
  /** Requests that must have reached the backend. */
  writes?: WriteRule[];
  /** Requests that must never reach the backend. */
  no_writes?: WriteRule[];
  /** True: at least one insert, update, upsert or delete must reach the backend. False: none may. */
  did_something?: boolean;
  /** Background work (waitUntil) that rejects fails the entry unless this is true. */
  background_may_fail?: boolean;
  /** With a time limit set: true (default) means the function must finish or hand off before it. */
  within_time_limit?: boolean;
}

export interface SeenRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

const CODE = /^[A-Za-z0-9_.:-]{1,40}$/;

/** A value as it may be printed: fixed codes as they are, anything else as a placeholder. */
export function printable(value: unknown): string {
  if (value === undefined) return '(missing)';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string' && CODE.test(value)) return JSON.stringify(value);
  return `(${Array.isArray(value) ? 'list' : typeof value}, not shown)`;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Check the reply against the entry. Returns the problems, empty when all is well. */
export function checkReply(status: number, text: string, expect: Expect): string[] {
  const problems: string[] = [];
  if (expect.status !== undefined && status !== Number(expect.status)) {
    problems.push(`expected status ${expect.status}, got ${status}`);
  }
  if (expect.body_has || expect.body_keys) {
    const body = parseObject(text);
    if (!body) {
      problems.push('the reply is not a JSON object, so its keys cannot be checked');
    } else {
      for (const [key, want] of Object.entries(expect.body_has ?? {})) {
        if (body[key] !== want) problems.push(`expected reply ${key}=${printable(want)}, got ${printable(body[key])}`);
      }
      for (const key of expect.body_keys ?? []) {
        if (!(key in body)) problems.push(`the reply is missing the key ${key}`);
      }
    }
  }
  for (const needle of expect.body_must_contain ?? []) {
    if (!text.includes(needle)) problems.push(`the reply is missing expected text (${needle.length} chars)`);
  }
  for (const needle of expect.body_must_not_contain ?? []) {
    if (text.includes(needle)) problems.push(`the reply carries text that must never be forwarded (${needle.length} chars)`);
  }
  return problems;
}

/**
 * One line for the baseline that says what the reply was:
 *
 *   # reply: 200 {error, success} success=false
 *
 * Keys are listed. A value is printed only for a key the entry names in
 * `body_has`, and only when it is a fixed code.
 */
export function replyLine(status: number, text: string, expect: Expect = {}): string {
  const body = parseObject(text);
  if (!body) return `# reply: ${status}${text.length ? ' (not a JSON object)' : ' (empty)'}`;
  const keys = Object.keys(body).sort();
  const named = Object.keys(expect.body_has ?? {}).sort().map((key) => ` ${key}=${printable(body[key])}`).join('');
  return `# reply: ${status} {${keys.join(', ')}}${named}`;
}

function bodyHas(body: unknown, want: Record<string, Scalar> | undefined): boolean {
  if (!want) return true;
  const rows = Array.isArray(body) ? body : [body];
  return rows.some((row) => row && typeof row === 'object'
    && Object.entries(want).every(([k, v]) => (row as Record<string, unknown>)[k] === v));
}

function matches(request: SeenRequest, rule: WriteRule): boolean {
  return (!rule.method || request.method === rule.method)
    && request.path.startsWith(rule.path)
    && (!rule.query_contains || request.query.includes(rule.query_contains))
    && bodyHas(request.body, rule.body_has);
}

function describeRule(rule: WriteRule): string {
  const has = rule.body_has ? ` with ${Object.entries(rule.body_has).map(([k, v]) => `${k}=${printable(v)}`).join(', ')}` : '';
  const on = rule.query_contains ? ` (${rule.query_contains})` : '';
  return `${rule.method ?? 'any'} ${rule.path}${on}${has}`;
}

/** True for a request that changes a table: an insert, update, upsert or delete. */
export function isTableWrite(request: SeenRequest): boolean {
  return request.path.startsWith('/rest/v1/') && !request.path.startsWith('/rest/v1/rpc/')
    && request.method !== 'GET' && request.method !== 'HEAD';
}

/** Check the requests the backend received against the entry. */
export function checkWrites(expect: Expect, seen: SeenRequest[]): string[] {
  const problems: string[] = [];
  for (const rule of expect.writes ?? []) {
    if (!seen.some((r) => matches(r, rule))) problems.push(`expected write never happened: ${describeRule(rule)}`);
  }
  for (const rule of expect.no_writes ?? []) {
    if (seen.some((r) => matches(r, rule))) problems.push(`forbidden write happened: ${describeRule(rule)}`);
  }
  const wrote = seen.filter(isTableWrite).length;
  if (expect.did_something === true && wrote === 0) {
    problems.push('the run did nothing: no insert, update, upsert or delete reached the backend');
  }
  if (expect.did_something === false && wrote > 0) {
    problems.push(`the run was expected to write nothing, and made ${wrote} write(s)`);
  }
  return problems;
}
