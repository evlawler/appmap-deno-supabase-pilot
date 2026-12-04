// FIXTURE FETCH — a preload that answers named hosts from a file.
//
// Gold traces of an edge function must be deterministic and must never call a
// paid vendor. This preload replaces globalThis.fetch before the function's
// own code loads: any request whose URL starts with a rule's `match` gets the
// canned status, headers and body from the rule; everything else (the local
// backend stub the harness runs) passes through to the real fetch.
//
// The file is named by APPMAP_FIXTURES and looks like:
//   { "rules": [ { "match": "https://api.vendor.example/", "status": 422,
//                  "headers": { "content-type": "application/json" },
//                  "body": "{\"detail\":\"...\"}" } ] }
//
// Bodies are synthetic. Nothing here is ever a real client's material.

interface Rule {
  match: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

const fixturePath = Deno.env.get('APPMAP_FIXTURES');
const rules: Rule[] = fixturePath
  ? (JSON.parse(Deno.readTextFileSync(fixturePath)) as { rules?: Rule[] }).rules ?? []
  : [];

const realFetch = globalThis.fetch;

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const rule = rules.find((r) => url.startsWith(r.match));
  if (!rule) return realFetch(input, init);
  return Promise.resolve(
    new Response(rule.body ?? '', {
      status: rule.status ?? 200,
      headers: rule.headers ?? { 'content-type': 'application/json' },
    }),
  );
}) as typeof fetch;
