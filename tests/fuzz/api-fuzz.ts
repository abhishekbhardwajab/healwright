/**
 * API fuzzer: sends malformed input to every studio route and reports
 * answers that show a crash (null/undefined dereference, "is not a function",
 * "is not iterable"…), server errors (5xx), hangs, and saved data that later
 * breaks reading endpoints for everyone (poisoned state).
 *
 * Routes are read from the server source, so new routes are fuzzed without
 * changing this file. Used by tests/fuzz-api.spec.ts and `npm run fuzz`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface Finding { route: string; payload: string; status: number; error: string; kind: 'crash' | '5xx' | 'hang' | 'poisoned' }

/** Messages that mean code dereferenced null/undefined or called something that is not there. */
export const CRASH = /Cannot read propert|Cannot set propert|Cannot destructure|is not a function|is not iterable|of undefined|of null|undefined is not|null is not|Cannot convert undefined|Cannot convert null|Cannot create property|Invalid time value|toLowerCase|toUpperCase|\.trim is not|\.map is not|\.filter is not|\.slice is not|Maximum call stack|reduce of empty|Unexpected token|JSON at position|Invalid array length|is not defined|Cannot use 'in' operator|object null prototype|\[object Object\]/i;

export function routesFromSource(root: string): Array<{ method: string; path: string }> {
  const out = new Map<string, { method: string; path: string }>();
  for (const dir of ['src/server', 'src/grid']) {
    for (const f of readdirSync(path.join(root, dir))) {
      if (!f.endsWith('.ts')) continue;
      const src = readFileSync(path.join(root, dir, f), 'utf8');
      for (const m of src.matchAll(/app\.(get|post|put|patch|delete)\('([^']+)'/g)) {
        if (m[2] === '*' || !m[2].startsWith('/api/')) continue;
        out.set(`${m[1]} ${m[2]}`, { method: m[1].toUpperCase(), path: m[2] });
      }
    }
  }
  return [...out.values()];
}

/** Field names the server reads from bodies, so payloads hit real code paths. */
export function bodyFieldsFromSource(root: string): string[] {
  const names = new Set<string>();
  for (const dir of ['src/server', 'src/grid', 'src/team', 'src/planner', 'src/envs', 'src/integrations']) {
    for (const f of readdirSync(path.join(root, dir))) {
      if (!f.endsWith('.ts')) continue;
      const src = readFileSync(path.join(root, dir, f), 'utf8');
      for (const m of src.matchAll(/\b(?:req\.body|body|b)\.(\w+)/g)) names.add(m[1]);
      for (const m of src.matchAll(/const \{([^}]+)\} = req\.body/g)) for (const n of m[1].split(',')) { const k = n.split(':')[0].trim().replace(/^\.\.\./, ''); if (/^\w+$/.test(k)) names.add(k); }
    }
  }
  for (const k of ['length', 'constructor', 'prototype', 'toString']) names.delete(k);
  return [...names].sort();
}

const evilValues: unknown[] = [null, [], {}, 0, -1, 1e308, '', ' ', 'x'.repeat(5000), true, [null], [{}], { a: null }, '__proto__', NaN];

/** Payloads for one route: shapes, each known field set to each odd value, and nested junk. */
export function payloads(fields: string[]): Array<{ label: string; body: unknown }> {
  const p: Array<{ label: string; body: unknown }> = [
    { label: 'no body', body: undefined },
    { label: 'null', body: null },
    { label: 'array', body: [] },
    { label: 'string', body: 'x' },
    { label: 'number', body: 42 },
    { label: 'empty object', body: {} },
  ];
  for (const [i, v] of evilValues.entries()) {
    p.push({ label: `all fields = ${JSON.stringify(v)?.slice(0, 20)}`, body: Object.fromEntries(fields.map((f) => [f, v])) });
    if (i < 6) p.push({ label: `all fields = [${JSON.stringify(v)}]`, body: Object.fromEntries(fields.map((f) => [f, [v]])) });
  }
  // Arrays of half-built items in the fields that hold lists.
  p.push({ label: 'lists of nulls/junk', body: Object.fromEntries(fields.map((f) => [f, [null, 1, 'x', {}, { type: 'click' }, { kind: null }]])) });
  p.push({ label: 'objects of nulls', body: Object.fromEntries(fields.map((f) => [f, { id: null, type: null, name: null, url: null, value: null, kind: null, target: null, metadata: null, selectors: null }])) });
  return p;
}

export interface FuzzOptions {
  base: string;
  /** Substitutions for :params, by name. Unknown params get a junk id. */
  ids: Record<string, string>;
  headers?: Record<string, string>;
  /** Endpoints that must keep answering 200 after every request (poisoned-state check). */
  probes: string[];
  /** Routes to leave out (ones that start browsers or call out). */
  skip?: RegExp;
  timeoutMs?: number;
  root: string;
  /** Called after each route with the findings so far (progress). */
  onRoute?: (route: string, n: number) => void;
}

export async function fuzz(o: FuzzOptions): Promise<{ findings: Finding[]; requests: number; routes: number }> {
  const findings: Finding[] = [];
  // Deletes last, so the fixtures stay for every other route.
  const routes = routesFromSource(o.root).filter((r) => !o.skip?.test(`${r.method} ${r.path}`)).sort((a, b) => Number(a.method === 'DELETE') - Number(b.method === 'DELETE'));
  const fields = bodyFieldsFromSource(o.root);
  const bodies = payloads(fields);
  let requests = 0;
  const send = async (method: string, url: string, body: unknown) => {
    requests++;
    const ac = AbortSignal.timeout(o.timeoutMs ?? 10_000);
    const init: RequestInit = { method, headers: { 'content-type': 'application/json', origin: o.base, ...(o.headers ?? {}) }, signal: ac };
    if (method !== 'GET' && method !== 'DELETE' && body !== undefined) init.body = JSON.stringify(body);
    const r = await fetch(url, init);
    const text = await r.text();
    let error = '';
    try { const j = JSON.parse(text); error = typeof j?.error === 'string' ? j.error : ''; } catch { error = r.status >= 400 ? text.slice(0, 200) : ''; }
    return { status: r.status, error };
  };
  for (const r of routes) {
    const fill = (pathTemplate: string, junk: boolean) => pathTemplate.replace(/:(\w+)/g, (_m, name: string) => (junk ? (name === 'index' ? '-1' : 'nope%00') : o.ids[name] ?? 'nope'));
    const variants = [fill(r.path, false), fill(r.path, true)];
    const list = r.method === 'GET' || r.method === 'DELETE' ? [{ label: 'query junk', body: undefined }] : bodies;
    for (const url of variants) {
      for (const b of list) {
        const q = r.method === 'GET' ? '?limit=-1&workspace=%00&status=x&since=abc&browser=x&q[]=1&workspaceId[]=a' : '';
        let res: { status: number; error: string };
        try { res = await send(r.method, o.base + url + q, b.body); }
        catch (e) { findings.push({ route: `${r.method} ${url}`, payload: b.label, status: 0, error: (e as Error).name === 'TimeoutError' ? 'no answer' : (e as Error).message, kind: 'hang' }); continue; }
        if (res.status >= 500 && res.status !== 503) findings.push({ route: `${r.method} ${r.path}`, payload: b.label, status: res.status, error: res.error, kind: '5xx' });
        else if (CRASH.test(res.error)) findings.push({ route: `${r.method} ${r.path}`, payload: b.label, status: res.status, error: res.error, kind: 'crash' });
      }
    }
    // Did anything we sent break reading for everyone?
    for (const probe of o.probes) {
      try {
        const res = await send('GET', o.base + probe, undefined);
        if (res.status !== 200 && !(r.method === 'DELETE' && res.status === 404)) findings.push({ route: `${r.method} ${r.path}`, payload: `then GET ${probe}`, status: res.status, error: res.error, kind: 'poisoned' });
      } catch (e) { findings.push({ route: `${r.method} ${r.path}`, payload: `then GET ${probe}`, status: 0, error: (e as Error).message, kind: 'hang' }); }
    }
    o.onRoute?.(`${r.method} ${r.path}`, findings.length);
  }
  return { findings, requests, routes: routes.length };
}

/** One line per distinct problem (route + message), most common first. */
export function summarize(findings: Finding[]): string[] {
  const m = new Map<string, { f: Finding; n: number }>();
  for (const f of findings) {
    const k = `${f.kind} ${f.route} ${f.error.replace(/\d+/g, 'N').slice(0, 120)}`;
    const e = m.get(k);
    if (e) e.n++; else m.set(k, { f, n: 1 });
  }
  return [...m.values()].sort((a, b) => b.n - a.n).map(({ f, n }) => `${f.kind.padEnd(8)} ${f.route}  [${f.payload}] x${n}: ${f.status} ${f.error.slice(0, 160)}`);
}
