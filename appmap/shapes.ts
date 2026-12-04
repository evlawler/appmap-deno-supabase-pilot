// SHAPES: what a request or a reply carried, as counts. Never a value.
//
// Two questions a behavior baseline has to answer, that method, URL and body
// keys cannot:
//
//   1. How many rows did this read return?  A step that reads zero rows and
//      then reports success is a different behavior from one that read five.
//   2. What stored data reached the model?  A model call whose "material"
//      block is empty is a different behavior from one that carried twelve
//      items, even though both are the same POST to the same URL.
//
// Everything here is a pure function of the parsed body, so it is tested
// without a server. The output holds labels, counts and character counts.
// It never holds text from a body, a row or a prompt.

/** One labelled part of a model call's input. */
export interface BlockShape {
  label: string;
  /** How many items the block held: list lines, child elements, or paragraphs. */
  items: number;
  /** Characters of content inside the block, after trimming. */
  chars: number;
  /** True when the project said to expect this label and the input had no such block. */
  absent?: true;
}

export interface ModelInputShape {
  /** Per role (user, assistant, tool): how many messages and how many characters. */
  roles: Record<string, { messages: number; chars: number }>;
  /** The labelled blocks found in the non-system messages, in order of first appearance. */
  blocks: BlockShape[];
  /** Blocks found whose label is not reported (not on the expected list, or not label-shaped). */
  unlisted: number;
}

// A label is reported only when it looks like an identifier, the way a JSON
// key or a tag name does. Free text is never a label.
const LABEL = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const LIST_LINE = /^\s*(?:[-*•]|\d{1,3}[.)])\s+\S/;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Top-level `<name>...</name>` elements of a text, in order. Nested ones stay inside their parent. */
function topLevelElements(text: string): { label: string; inner: string }[] {
  const out: { label: string; inner: string }[] = [];
  const open = /<([A-Za-z_][A-Za-z0-9_.-]{0,39})>/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(text)) !== null) {
    const close = `</${match[1]}>`;
    const end = text.indexOf(close, open.lastIndex);
    if (end < 0) continue;
    out.push({ label: match[1], inner: text.slice(open.lastIndex, end) });
    open.lastIndex = end + close.length;
  }
  return out;
}

function countTextItems(inner: string): number {
  const trimmed = inner.trim();
  if (!trimmed) return 0;
  const listLines = trimmed.split('\n').filter((line) => LIST_LINE.test(line)).length;
  if (listLines > 0) return listLines;
  const children = topLevelElements(trimmed).length;
  if (children > 0) return children;
  return trimmed.split(/\n\s*\n/).filter((p) => p.trim()).length;
}

function jsonValueShape(value: unknown): { items: number; chars: number } {
  if (value === null || value === undefined) return { items: 0, chars: 0 };
  if (typeof value === 'string') return { items: countTextItems(value), chars: value.trim().length };
  if (Array.isArray(value)) return { items: value.length, chars: value.length ? JSON.stringify(value).length : 0 };
  if (typeof value === 'object') {
    const keys = Object.keys(value as object).length;
    return { items: keys, chars: keys ? JSON.stringify(value).length : 0 };
  }
  return { items: 1, chars: String(value).length };
}

/** Blocks named by a heading line (`## Material`, `MATERIAL:`), only for labels the project listed. */
function headingBlocks(text: string, labels: string[]): { label: string; inner: string }[] {
  if (!labels.length) return [];
  const wanted = new Map(labels.map((l) => [l.toLowerCase(), l]));
  const lines = text.split('\n');
  const out: { label: string; inner: string }[] = [];
  let current: { label: string; lines: string[] } | null = null;
  for (const line of lines) {
    const bare = line.replace(/^[#*\s]+/, '').replace(/[*\s:]+$/, '').toLowerCase();
    const label = wanted.get(bare);
    if (label) {
      if (current) out.push({ label: current.label, inner: current.lines.join('\n') });
      current = { label, lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) out.push({ label: current.label, inner: current.lines.join('\n') });
  return out;
}

/**
 * The shape of a model call's input, or null when the body is not a model call
 * (no `messages` array).
 *
 * Blocks are found three ways, in each non-system message:
 *   - a message whose whole text is a JSON object: each top-level key is a block;
 *   - top-level `<label>...</label>` elements;
 *   - heading lines, only for labels listed in `expectedLabels`.
 *
 * With `expectedLabels` given, only those labels are reported. Any other block
 * is counted in `unlisted`, and a listed label with no block is reported with
 * `absent: true`. This is the strict setting: nothing but the listed words can
 * appear in the output.
 */
export function modelInputShape(body: unknown, expectedLabels: string[] = []): ModelInputShape | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return null;

  const strict = expectedLabels.length > 0;
  const allowed = new Map(expectedLabels.map((l) => [l.toLowerCase(), l]));
  const roles: ModelInputShape['roles'] = {};
  const blocks = new Map<string, BlockShape>();
  let unlisted = 0;

  const add = (rawLabel: string, shape: { items: number; chars: number }): void => {
    const label = strict ? allowed.get(rawLabel.toLowerCase()) : LABEL.test(rawLabel) ? rawLabel : undefined;
    if (!label) { unlisted += 1; return; }
    const seen = blocks.get(label);
    if (seen) { seen.items += shape.items; seen.chars += shape.chars; }
    else blocks.set(label, { label, ...shape });
  };

  for (const message of messages as Array<{ role?: unknown; content?: unknown }>) {
    const role = typeof message?.role === 'string' && LABEL.test(message.role) ? message.role : 'other';
    if (role === 'system') continue; // the instructions: recorded as a hash elsewhere
    const text = textOf(message?.content);
    const tally = (roles[role] ??= { messages: 0, chars: 0 });
    tally.messages += 1;
    tally.chars += text.length;

    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed)) add(key, jsonValueShape(value));
          continue;
        }
      } catch { /* not JSON: read it as text below */ }
    }
    for (const el of topLevelElements(text)) add(el.label, { items: countTextItems(el.inner), chars: el.inner.trim().length });
    for (const h of headingBlocks(text, expectedLabels)) add(h.label, { items: countTextItems(h.inner), chars: h.inner.trim().length });
  }

  for (const label of expectedLabels) {
    if (!blocks.has(label)) blocks.set(label, { label, items: 0, chars: 0, absent: true });
  }
  return { roles, blocks: [...blocks.values()], unlisted };
}

/**
 * How many rows a JSON reply carried: the length of an array, 1 for an object
 * with keys, 0 for an empty object or null. Null (unknown) for anything else.
 */
export function rowsIn(parsed: unknown): number | null {
  if (Array.isArray(parsed)) return parsed.length;
  if (parsed === null) return 0;
  if (typeof parsed === 'object') return Object.keys(parsed as object).length ? 1 : 0;
  return null;
}
