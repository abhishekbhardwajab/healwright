/**
 * The bugs healwright plants to see whether a test notices. Each one changes
 * the JSON a page gets back from its server, the way a real backend bug would.
 */

export type BugKind = 'error' | 'empty-list' | 'missing-item' | 'wrong-value';

/** Object keys down to a value; "[]" stands for every item of a list. */
export type JsonPath = string[];

export interface Bug {
  /** Same bug in two tests = same id. */
  id: string;
  /** "GET /api/orders/*" */
  endpoint: string;
  kind: BugKind;
  path: JsonPath;
}

export const EACH = '[]';
const MAX_DEPTH = 8;
const MAX_FIELDS = 300;

/** "items[].price" */
export function pathLabel(p: JsonPath): string {
  return p.reduce((s, k) => (k === EACH ? `${s}[]` : s ? `${s}.${k}` : k), '');
}

export function bugLabel(b: Pick<Bug, 'kind' | 'path'>): string {
  const at = pathLabel(b.path);
  switch (b.kind) {
    case 'error': return 'answers with a server error (500)';
    case 'empty-list': return at ? `returns no ${at}` : 'returns an empty list';
    case 'missing-item': return at ? `leaves out the first of ${at}` : 'leaves out the first item';
    case 'wrong-value': return `returns a wrong ${at || 'value'}`;
  }
}

const VARIABLE_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|(?=.*\d)[\w-]{20,})$/i;

/** One name for all calls to the same endpoint: ids in the path become "*", the query is dropped. */
export function endpointOf(method: string, url: string, postData?: string | null): string {
  const u = new URL(url);
  const path = u.pathname.split('/').map((s) => (VARIABLE_SEGMENT.test(s) ? '*' : s)).join('/');
  // GraphQL sends everything to one address: the operation is the endpoint.
  let op = '';
  if (postData && /graphql|gql/i.test(u.pathname)) { try { const n = JSON.parse(postData)?.operationName; if (typeof n === 'string') op = ` ${n.slice(0, 80)}`; } catch { /* not JSON */ } }
  return `${method} ${u.origin}${path}${op}`;
}

/** Identifiers, tokens and addresses: changing them breaks the plumbing, not something a user reads. */
const PLUMBING = /(^|[_-])(id|ids|uuid|guid|token|key|hash|etag|csrf|nonce|cursor|slug|url|uri|href|src)$|(Id|Ids|ID|Uuid|Guid|Token|Key|Hash|Cursor|Slug|Url|URL|Uri|Href|Src)$/;
const TIMESTAMP = /(^|_)(ts|time|timestamp|date|at)$|(Time|Timestamp|Date|At)$/;

const rotate = (s: string) => s.replace(/[a-zA-Z0-9]/g, (c) => (c === 'z' ? 'a' : c === 'Z' ? 'A' : c === '9' ? '0' : String.fromCharCode(c.charCodeAt(0) + 1)));

/** A plausible wrong value of the same type, or undefined when there is none worth trying. */
export function wrongValue(v: unknown, key = ''): unknown {
  if (typeof v === 'boolean') return !v;
  if (PLUMBING.test(key)) return undefined;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return undefined;
    if (v > 1e9 && TIMESTAMP.test(key)) return v - 40 * 86_400 * (v > 1e11 ? 1000 : 1);
    const by = Math.abs(v) < 1000 ? 1 : Math.round(Math.abs(v) / 10);
    const decimals = /\.(\d+)$/.exec(String(v))?.[1].length ?? 0;
    return Number((v + by).toFixed(Math.min(decimals, 10)));
  }
  if (typeof v !== 'string' || !v.trim() || v.length > 2000) return undefined;
  if (/^([a-z][\w+.-]*:\/\/|\/|data:|#)/i.test(v)) return undefined;
  const date = /^(\d{4})(-\d{2}-\d{2}.*)$/.exec(v);
  if (date) return `${Number(date[1]) - 1}${date[2].replace(/^-02-29/, '-02-28')}`;
  const r = rotate(v);
  if (r !== v) return r;
  const back = [...v].reverse().join('');
  return back === v ? undefined : back;
}

export interface JsonShape {
  /** Lists by path, with the longest length seen. */
  lists: Array<{ path: JsonPath; length: number }>;
  /** Fields that can be given a wrong value, with sample values. */
  fields: Array<{ path: JsonPath; samples: unknown[] }>;
}

export function shapeOf(json: unknown): JsonShape {
  const lists = new Map<string, { path: JsonPath; length: number }>();
  const fields = new Map<string, { path: JsonPath; samples: unknown[] }>();
  const walk = (v: unknown, path: JsonPath) => {
    if (path.length > MAX_DEPTH) return;
    const id = JSON.stringify(path);
    if (Array.isArray(v)) {
      const l = lists.get(id);
      if (l) l.length = Math.max(l.length, v.length);
      else if (lists.size < MAX_FIELDS) lists.set(id, { path, length: v.length });
      for (const x of v.slice(0, 50)) walk(x, [...path, EACH]);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, [...path, k]);
    } else {
      if (wrongValue(v, lastKey(path)) === undefined) return;
      const f = fields.get(id);
      if (f) { if (f.samples.length < 20) f.samples.push(v); }
      else if (fields.size < MAX_FIELDS) fields.set(id, { path, samples: [v] });
    }
  };
  walk(json, []);
  return { lists: [...lists.values()].filter((l) => l.length), fields: [...fields.values()] };
}

const lastKey = (p: JsonPath) => [...p].reverse().find((k) => k !== EACH) ?? '';

/** The answer with the bug in it, or undefined when this answer has nothing to break. */
export function plant(json: unknown, bug: Pick<Bug, 'kind' | 'path'>): { json: unknown } | undefined {
  let changed = false;
  const at = (v: unknown, i: number): unknown => {
    if (i === bug.path.length) {
      if (bug.kind === 'wrong-value') {
        if (v !== null && typeof v === 'object') return v;
        const w = wrongValue(v, lastKey(bug.path));
        if (w === undefined) return v;
        changed = true;
        return w;
      }
      if (!Array.isArray(v) || !v.length) return v;
      changed = true;
      return bug.kind === 'empty-list' ? [] : v.slice(1);
    }
    const k = bug.path[i];
    if (k === EACH) return Array.isArray(v) ? v.map((x) => at(x, i + 1)) : v;
    if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.hasOwn(v, k)) return v;
    // fromEntries defines own keys, so a "__proto__" in the answer stays data.
    return Object.fromEntries(Object.entries(v).map(([n, x]) => [n, n === k ? at(x, i + 1) : x]));
  };
  const out = at(json, 0);
  return changed ? { json: out } : undefined;
}
