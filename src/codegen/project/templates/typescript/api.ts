import type { TestData } from './test-data';
import type { Ui } from './ui';

/** Calls the app's API from a scenario, signed in as the browser is (the cookies are shared both ways). */
export class Api {
  private answer!: { status: number; headers: Headers; body: string; tookMs: number };

  constructor(private readonly ui: Ui, private readonly data: TestData) {}

  /** headers: "Name: value". bodyType: json, form, text, or empty to guess. */
  async send(method: string, address: string, headers: string[], bodyType: string, body: string, withCookies: boolean): Promise<void> {
    const url = this.ui.fullAddress(address);
    const sent = new Headers();
    for (const h of headers) sent.append(h.slice(0, h.indexOf(':')).trim(), h.slice(h.indexOf(':') + 1).trim());
    const sendsBody = body !== '' && method !== 'GET' && method !== 'HEAD';
    if (sendsBody && !sent.has('content-type')) {
      const json = bodyType === 'json' || (bodyType === '' && /^\s*[[{]/.test(body));
      sent.set('content-type', json ? 'application/json' : bodyType === 'form' ? 'application/x-www-form-urlencoded' : 'text/plain');
    }
    const cookies = withCookies ? await this.ui.cookiesFor(url) : '';
    if (cookies) sent.set('cookie', cookies);
    const start = Date.now();
    const signal = AbortSignal.timeout(60_000);
    let response: Response;
    try {
      response = await fetch(url, { method, headers: sent, body: sendsBody ? (bodyType === 'form' ? encodeForm(body) : body) : undefined, signal });
      this.answer = { status: response.status, headers: response.headers, body: await response.text(), tookMs: Date.now() - start };
    } catch (e) {
      throw new Error(`${method} ${url} failed: ${(e as Error).message}`, { cause: e });
    }
    if (withCookies) await this.ui.addCookies(url, response.headers.getSetCookie());
  }

  async checkOk(): Promise<void> {
    if (this.answer.status >= 400) throw new Error(`The API answered ${this.answer.status}: ${shorten(this.answer.body)}`);
  }

  /** kind: status, header, json, body or time. path: the header's name, or data.items[0].id. */
  async check(kind: string, path: string, op: string, expected: string): Promise<void> {
    const actual = this.read(kind, path);
    const want = parse(expected);
    const there = actual !== undefined && actual !== null;
    const same = (v: unknown) => v !== undefined && (equal(v, want) || text(v) === expected);
    const contains = () => actual !== undefined && (Array.isArray(actual) ? actual.some(same) : text(actual).includes(expected));
    const ok = {
      exists: () => there,
      notExists: () => !there,
      equals: () => same(actual),
      notEquals: () => !same(actual),
      contains,
      notContains: () => !contains(),
      matches: () => actual !== undefined && new RegExp(expected).test(text(actual)),
      lessThan: () => there && Number(actual) < Number(expected),
      greaterThan: () => there && Number(actual) > Number(expected),
      length: () => there && (Array.isArray(actual) ? actual.length : text(actual).length) === Number(expected),
    }[op];
    if (!ok) throw new Error(`Unknown check ${op}`);
    if (!ok()) throw new Error(`API answer: ${[kind, path, op, expected].filter(Boolean).join(' ')} failed; it was ${actual === undefined ? 'missing' : shorten(text(actual))}`);
  }

  /** Keeps a value of the answer: ${name} in later steps. */
  async save(name: string, from: string, path: string): Promise<void> {
    const v = this.read(from, path);
    if (v === undefined) throw new Error(`The API answer has no ${from} ${path} to save as ${name}`);
    this.data.set(name, text(v));
  }

  private read(kind: string, path: string): unknown {
    switch (kind) {
      case 'status': return this.answer.status;
      case 'time': return this.answer.tookMs;
      case 'body': return this.answer.body;
      case 'header': return this.answer.headers.get(path) ?? undefined;
      default: return this.json(path);
    }
  }

  private json(path: string): unknown {
    let at: unknown;
    try {
      at = JSON.parse(this.answer.body);
    } catch {
      return undefined;
    }
    for (const m of path.trim().replace(/^\$\.?/, '').matchAll(/\[(\d+)\]|\[\s*['"]([^'"]*)['"]\s*\]|([^.[\]]+)/g)) {
      if (at === undefined || at === null) return undefined;
      const key = m[1] ?? m[2] ?? m[3];
      at = Array.isArray(at) && key === 'length' ? at.length : typeof at === 'object' && Object.hasOwn(at, key) ? (at as Record<string, unknown>)[key] : undefined;
    }
    return at;
  }
}

function encodeForm(body: string): string {
  const encode = (s: string) => (/%[0-9a-f]{2}/i.test(s) ? s : encodeURIComponent(s.replace(/\+/g, ' ')));
  return body.split('&').map((pair) => {
    const [name, value = ''] = pair.split(/=(.*)/s);
    return `${encode(name)}=${encode(value)}`;
  }).join('&');
}

function parse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Equal values; the order of an object's keys does not matter. */
function equal(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
  const [x, y] = [Object.entries(a), b as Record<string, unknown>];
  return Array.isArray(a) === Array.isArray(b) && x.length === Object.keys(b).length && x.every(([k, v]) => equal(v, y[k]));
}

const text = (v: unknown) => (v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));
const shorten = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}...` : s);
