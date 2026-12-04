// URL REDACTION: keep the shape of a URL's query string, drop its values.
//
// A filter value rides in the URL (`?email=eq.someone@example.com`), so a
// recording or a calls log that keeps the URL keeps the value. With
// redaction on, the value is replaced by "?" before anything is written.
// The filter's column and operator stay, because they are the query's shape.

const KEEP_WHOLE = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);
const OPERATORS =
  'eq|neq|gt|gte|lt|lte|like|ilike|match|imatch|in|is|isdistinct|fts|plfts|phfts|wfts|cs|cd|ov|sl|sr|nxr|nxl|adj';
const SIMPLE = new RegExp(`^((?:not\\.)?(?:${OPERATORS}))\\.(.*)$`);
const INSIDE_LOGIC = new RegExp(`\\.((?:not\\.)?(?:${OPERATORS}))\\.(?:"[^"]*"|\\([^)]*\\)|[^,()]*)`, 'g');
const WORDS = /^(null|true|false|unknown)$/i;

function redactFilter(operator: string, value: string): string {
  // `is.null` and `is.true` are part of the query's shape, not data.
  if (operator.endsWith('is') && WORDS.test(value)) return `${operator}.${value}`;
  if (operator.endsWith('in')) return `${operator}.(?)`;
  return `${operator}.?`;
}

/**
 * A URL with its query values replaced by "?".
 * `postgrest: true` keeps PostgREST's column list, ordering and operators.
 * Otherwise every value is replaced and only the parameter names stay.
 */
export function redactUrl(raw: string, { postgrest = false }: { postgrest?: boolean } = {}): string {
  let url: URL;
  try { url = new URL(raw); } catch { return raw; }
  if (!url.search) return raw;
  const parts: string[] = [];
  for (const [key, value] of url.searchParams) {
    let kept = '?';
    if (postgrest) {
      if (KEEP_WHOLE.has(key)) kept = value;
      else if (key === 'or' || key === 'and' || key === 'not.or' || key === 'not.and') {
        kept = value.replace(INSIDE_LOGIC, (whole, operator: string) => {
          const rest = whole.slice(operator.length + 2);
          return `.${redactFilter(operator, rest)}`;
        });
      } else {
        const m = SIMPLE.exec(value);
        kept = m ? redactFilter(m[1], m[2]) : '?';
      }
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(kept).replace(/%3F/g, '?')}`);
  }
  return `${url.origin}${url.pathname}?${parts.join('&')}`;
}

/** The redactor a Supabase function's recorder uses: PostgREST shape for the backend's /rest/v1, names only elsewhere. */
export function supabaseRedactor(backendUrl: string | undefined): (raw: string) => string {
  let origin = '';
  try { origin = backendUrl ? new URL(backendUrl).origin : ''; } catch { /* no backend known */ }
  return (raw: string) => {
    let postgrest = false;
    try {
      const url = new URL(raw);
      postgrest = !!origin && url.origin === origin && url.pathname.startsWith('/rest/v1/') && !url.pathname.startsWith('/rest/v1/rpc/');
    } catch { /* not a URL */ }
    return redactUrl(raw, { postgrest });
  };
}
