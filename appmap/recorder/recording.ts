import type {
  AppMap,
  ClassMapEntry,
  ClassEntry,
  Event,
  FunctionInfo,
  Metadata,
  PackageEntry,
  ParameterValue,
} from './types.ts';

/** Maximum captured length of any single value string, like
 * APPMAP_EVENT_VALUESIZE in the .NET agent. */
export const VALUE_SIZE_CAP = 1024;

export function formatValue(v: unknown): { class: string; value: string } {
  let cls: string;
  if (v === null) cls = 'null';
  else if (v === undefined) cls = 'undefined';
  else if (typeof v === 'object' || typeof v === 'function') {
    cls = (v as object).constructor?.name ?? typeof v;
  } else {
    cls = typeof v;
  }

  let str: string;
  try {
    if (typeof v === 'string') str = v;
    else if (typeof v === 'function') str = `[function ${(v as Function).name || 'anonymous'}]`;
    else str = JSON.stringify(v) ?? String(v);
  } catch {
    str = String(v);
  }
  if (str.length > VALUE_SIZE_CAP) str = str.slice(0, VALUE_SIZE_CAP) + '…';
  return { class: cls, value: str };
}

/** Handle returned by Recording.enter; consumed exactly once by exit.
 * Same contract as the Go recorder spike's CallToken: the injected
 * epilogue (here, a `finally` block) must call exit with it. */
export interface CallToken {
  callId: number;
  startMs: number;
}

export class Recording {
  readonly events: Event[] = [];
  readonly metadata: Metadata;

  private nextId = 1;
  private functions = new Map<string, FunctionInfo>();
  // Calls opened but not yet returned, callId -> threadId. Our copy hands
  // the caller a CallToken and trusts it to close the call, so a fetch in
  // flight when the process dies leaves a `call` with no `return`. This
  // registry is what lets toAppMap balance the list (docs/design/11).
  private openCalls = new Map<number, number>();

  constructor(metadata: Metadata) {
    this.metadata = { ...metadata, trace_id: randomHex(16) };
  }

  /** One trace id per recording — the frontend half of the
   * traceparent join (docs/design/02). Reads live from
   * `metadata.trace_id` rather than a value frozen at construction:
   * the Deno driver overwrites `metadata.trace_id` after construction
   * to copy in the caller's inbound trace id, and every outbound
   * stamp fetchPatch.ts makes for the rest of this recording must
   * carry that value too, or a downstream call can never join back to
   * the original frontend interaction. */
  get traceId(): string {
    return this.metadata.trace_id!;
  }

  enter(fn: FunctionInfo, args?: { name?: string; value: unknown }[]): CallToken {
    const key = `${fn.path}:${fn.definedClass}.${fn.methodId}`;
    if (!this.functions.has(key)) this.functions.set(key, fn);

    const id = this.nextId++;
    const parameters: ParameterValue[] | undefined = args?.map((a) => ({
      name: a.name,
      ...formatValue(a.value),
    }));
    this.events.push({
      id,
      event: 'call',
      thread_id: 1,
      defined_class: fn.definedClass,
      method_id: fn.methodId,
      path: fn.path,
      lineno: fn.lineno,
      static: true,
      ...(parameters && parameters.length ? { parameters } : {}),
    });
    this.openCalls.set(id, 1);
    return { callId: id, startMs: performance.now() };
  }

  exit(token: CallToken, outcome: { returnValue?: unknown; exception?: unknown }): void {
    this.openCalls.delete(token.callId);
    const elapsed = (performance.now() - token.startMs) / 1000;
    if (outcome.exception !== undefined) {
      const e = outcome.exception;
      this.events.push({
        id: this.nextId++,
        event: 'return',
        thread_id: 1,
        parent_id: token.callId,
        elapsed,
        exceptions: [
          {
            class: e instanceof Error ? e.constructor.name : typeof e,
            message: e instanceof Error ? e.message : String(e),
          },
        ],
      });
    } else {
      this.events.push({
        id: this.nextId++,
        event: 'return',
        thread_id: 1,
        parent_id: token.callId,
        elapsed,
        ...(outcome.returnValue !== undefined
          ? { return_value: formatValue(outcome.returnValue) }
          : {}),
      });
    }
  }

  httpClientRequest(method: string, url: string, headers?: Record<string, string>): CallToken {
    const id = this.nextId++;
    this.events.push({
      id,
      event: 'call',
      thread_id: 1,
      http_client_request: {
        request_method: method,
        url,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
      },
    });
    this.openCalls.set(id, 1);
    return { callId: id, startMs: performance.now() };
  }

  httpClientResponse(token: CallToken, statusCode: number, headers?: Record<string, string>): void {
    this.openCalls.delete(token.callId);
    this.events.push({
      id: this.nextId++,
      event: 'return',
      thread_id: 1,
      parent_id: token.callId,
      elapsed: (performance.now() - token.startMs) / 1000,
      http_client_response: {
        status_code: statusCode,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
      },
    });
  }

  /** Server-side twin of httpClientRequest, for recorders running inside
   * a backend request handler (e.g. the Deno driver in deno/appmap.ts). */
  httpServerRequest(
    method: string,
    pathInfo: string,
    headers?: Record<string, string>,
    normalizedPathInfo?: string,
  ): CallToken {
    const id = this.nextId++;
    this.events.push({
      id,
      event: 'call',
      thread_id: 1,
      http_server_request: {
        request_method: method,
        path_info: pathInfo,
        ...(normalizedPathInfo ? { normalized_path_info: normalizedPathInfo } : {}),
        ...(headers && Object.keys(headers).length ? { headers } : {}),
      },
    });
    this.openCalls.set(id, 1);
    return { callId: id, startMs: performance.now() };
  }

  /**
   * Closes the server call. `elapsedSeconds` exists for one case: a handler
   * that answers immediately and then keeps working in the background
   * (EdgeRuntime.waitUntil). There the return event must be written LAST, so
   * the background calls nest inside the request that caused them — but the
   * time it reports has to be the real time the caller waited, not how long
   * the background work took. The driver measures the response, hands the
   * number here, and writes the event once the background settles.
   */
  httpServerResponse(token: CallToken, statusCode: number, elapsedSeconds?: number): void {
    this.openCalls.delete(token.callId);
    this.events.push({
      id: this.nextId++,
      event: 'return',
      thread_id: 1,
      parent_id: token.callId,
      elapsed: elapsedSeconds ?? (performance.now() - token.startMs) / 1000,
      http_server_response: { status_code: statusCode },
    });
  }

  /** Number of calls opened but not yet returned. Non-zero at
   * serialization time means the recording is being closed with work
   * still in flight (a hard teardown). */
  openCallCount(): number {
    return this.openCalls.size;
  }

  /** Serialize to AppMap v1.2. The classMap contains exactly the functions
   * that produced events, grouped package-per-directory like appmap-agent-js.
   *
   * Self-healing (docs/design/11): any call still open at this point
   * gets a synthesized `return` appended, so the event list is always
   * balanced. An unbalanced list — a `call` with no matching `return`,
   * which happens when a process is torn down mid-flight (a Supabase
   * edge function killed during EdgeRuntime.waitUntil background work) —
   * makes downstream tools that reconstruct the call stack throw
   * ("failed trying to compute event stack, call.id: N"). A balanced,
   * if incomplete, map is sanitizable; an unbalanced one is not
   * committable at all. Synthetic returns carry no elapsed/return_value
   * and are flagged collectively by metadata.truncated. */
  toAppMap(overrides?: Partial<Metadata>): AppMap {
    const events: Event[] = [...this.events];
    const open = [...this.openCalls];
    if (open.length > 0) {
      // Innermost-first so nested synthetic returns nest correctly.
      let syntheticId = this.nextId;
      for (const [callId, threadId] of open.reverse()) {
        events.push({
          id: syntheticId++,
          event: 'return',
          thread_id: threadId,
          parent_id: callId,
        });
      }
    }
    return {
      version: '1.2',
      metadata: {
        ...this.metadata,
        ...(open.length > 0 ? { truncated: true } : {}),
        ...overrides,
      },
      classMap: buildClassMap([...this.functions.values()]),
      events: assignThreads(events),
    };
  }
}


/**
 * Give concurrently-running calls separate thread ids.
 *
 * An AppMap is read as a call stack, and a stack is strictly last-in-first-out
 * PER THREAD. A recorder that stamps every event `thread_id: 1` is therefore
 * making a claim it cannot keep the moment the code under test does two things
 * at once: two awaited calls that overlap produce `call A, call B, return A,
 * return B`, and a reader walking that in order finds `return A` when A is not
 * on top. It gives up with "failed trying to compute event stack, call.id: N",
 * naming the first call whose return arrived out of turn. The map is written
 * and cannot be sanitized, so it cannot be committed. Any handler that runs
 * several lookups alongside each other (Promise.all) hits this.
 *
 * Interleaving is not a defect to repair: the calls really did overlap. What
 * is wrong is describing overlapping calls as one thread. So each call is put
 * on a thread where it nests properly — inside whatever is already open there,
 * or on a thread of its own. Nothing is dropped, reordered or invented; only
 * `thread_id` changes.
 *
 * Deterministic: threads are handed out in event order and the lowest usable
 * one always wins, so the same recording always yields the same ids and the
 * digest gate keeps its meaning.
 */
function assignThreads(events: Event[]): Event[] {
  // Where each call's return sits. A call with no return (a recording torn
  // off mid-flight) is treated as open to the end.
  const endOf = new Map<number, number>();
  events.forEach((e, index) => {
    if (e.event === 'return' && typeof e.parent_id === 'number') {
      endOf.set(e.parent_id, index);
    }
  });

  // Each thread is a stack of the end-positions of the calls open on it.
  const stacks: number[][] = [];
  const threadOfCall = new Map<number, number>();

  events.forEach((e, index) => {
    if (e.event === 'call') {
      const end = endOf.get(e.id) ?? events.length;
      // The lowest-numbered thread this call nests inside; a thread whose
      // calls have all closed is free to take it.
      let thread = stacks.findIndex((stack) => {
        if (stack.length === 0) return true;
        return end <= stack[stack.length - 1];
      });
      if (thread === -1) {
        stacks.push([]);
        thread = stacks.length - 1;
      }
      stacks[thread].push(end);
      threadOfCall.set(e.id, thread);
      return;
    }
    if (e.event === 'return' && typeof e.parent_id === 'number') {
      const thread = threadOfCall.get(e.parent_id);
      if (thread !== undefined) stacks[thread].pop();
    }
  });

  return events.map((e) => {
    const thread =
      e.event === 'call'
        ? threadOfCall.get(e.id)
        : typeof e.parent_id === 'number'
          ? threadOfCall.get(e.parent_id)
          : undefined;
    return thread === undefined ? e : { ...e, thread_id: thread + 1 };
  });
}

function buildClassMap(functions: FunctionInfo[]): ClassMapEntry[] {
  const roots: PackageEntry[] = [];

  const packageFor = (dirPath: string): PackageEntry => {
    const segments = dirPath === '' ? ['.'] : dirPath.split('/');
    let level: { children: ClassMapEntry[] } = { children: roots as ClassMapEntry[] };
    let pkg: PackageEntry | undefined;
    for (const segment of segments) {
      pkg = level.children.find(
        (c): c is PackageEntry => c.type === 'package' && c.name === segment,
      );
      if (!pkg) {
        pkg = { type: 'package', name: segment, children: [] };
        level.children.push(pkg);
      }
      level = pkg;
    }
    return pkg!;
  };

  for (const fn of functions) {
    const dir = fn.path.includes('/') ? fn.path.slice(0, fn.path.lastIndexOf('/')) : '';
    const pkg = packageFor(dir);
    let cls = pkg.children.find(
      (c): c is ClassEntry => c.type === 'class' && c.name === fn.definedClass,
    );
    if (!cls) {
      cls = { type: 'class', name: fn.definedClass, children: [] };
      pkg.children.push(cls);
    }
    if (!cls.children.some((c) => c.type === 'function' && c.name === fn.methodId)) {
      cls.children.push({
        type: 'function',
        name: fn.methodId,
        location: fn.lineno ? `${fn.path}:${fn.lineno}` : fn.path,
        static: true,
        ...(fn.labels?.length ? { labels: fn.labels } : {}),
      });
    }
  }
  return roots;
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}
