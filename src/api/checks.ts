import type { ApiAssertion, ApiExtract } from '../model/actions.js';
import { apiAssertLabel } from '../model/actions.js';
import { safeRegExp, UnsafeRegexError } from '../net/safeRegex.js';

/**
 * Pure helpers for API steps: JSON paths, checks and extraction. No network
 * here, so the replay engine, the CLI and tests share exactly one meaning of
 * "status equals 200" or "json data.items[0].id exists".
 */

export interface ApiResponseView {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** Parsed body, or undefined when it is not JSON. */
  json?: unknown;
  isJson: boolean;
  durationMs: number;
}

const MISSING = Symbol('missing');

/**
 * Reads a value at a dotted path: `data.items[0].id`, `$.data`, `items.length`,
 * `['odd key']`. "" or "$" is the whole value. Returns MISSING when a part is absent.
 */
export function jsonPath(value: unknown, path: string | undefined): unknown {
  const p = (path ?? '').trim().replace(/^\$\.?/, '');
  if (!p) return value;
  const parts: Array<string | number> = [];
  const re = /\[(\d+)\]|\[\s*['"]([^'"]*)['"]\s*\]|([^.[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p))) parts.push(m[1] !== undefined ? Number(m[1]) : (m[2] ?? m[3]));
  let cur: unknown = value;
  for (const k of parts) {
    if (cur === null || cur === undefined) return MISSING;
    if (k === 'length' && (Array.isArray(cur) || typeof cur === 'string')) { cur = cur.length; continue; }
    if (typeof cur !== 'object' || !(k in (cur as object))) return MISSING;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
}
export const isMissing = (v: unknown) => v === MISSING;

/** Expected values are JSON when they parse ("3", "true", "null", "[1]"), otherwise text. */
function parseExpected(s: string | undefined): unknown {
  if (s === undefined) return undefined;
  try { return JSON.parse(s); } catch { return s; }
}

const text = (v: unknown) => (v === MISSING ? '(missing)' : typeof v === 'string' ? v : JSON.stringify(v));

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object), kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export function actualFor(c: ApiAssertion, r: ApiResponseView): unknown {
  switch (c.kind) {
    case 'status': return r.status;
    case 'time': return r.durationMs;
    case 'body': return r.body;
    case 'header': { const v = r.headers[(c.path ?? '').toLowerCase()]; return v === undefined ? MISSING : v; }
    case 'json': return r.isJson ? jsonPath(r.json, c.path) : MISSING;
  }
}

/** Evaluates one check. `expected` has variables filled in already. */
export function evaluate(c: ApiAssertion, r: ApiResponseView, expected = c.expected): { ok: boolean; actual: string; label: string } {
  const actual = actualFor(c, r);
  const label = apiAssertLabel({ ...c, expected });
  const exp = parseExpected(expected);
  let ok: boolean;
  switch (c.op) {
    case 'exists': ok = actual !== MISSING && actual !== null; break;
    case 'notExists': ok = actual === MISSING || actual === null; break;
    case 'equals': ok = actual !== MISSING && (deepEqual(actual, exp) || text(actual) === expected); break;
    case 'notEquals': ok = !(actual !== MISSING && (deepEqual(actual, exp) || text(actual) === expected)); break;
    case 'contains': ok = actual !== MISSING && contains(actual, exp, expected ?? ''); break;
    case 'notContains': ok = actual === MISSING || !contains(actual, exp, expected ?? ''); break;
    case 'matches': {
      let re: RegExp;
      try { re = safeRegExp(expected ?? ''); } catch (e) { return { ok: false, actual: e instanceof UnsafeRegexError ? e.message : `invalid regular expression ${expected}`, label }; }
      ok = actual !== MISSING && re.test(text(actual));
      break;
    }
    case 'lessThan': ok = typeof actual === 'number' ? actual < Number(expected) : Number(text(actual)) < Number(expected); break;
    case 'greaterThan': ok = typeof actual === 'number' ? actual > Number(expected) : Number(text(actual)) > Number(expected); break;
    case 'length': ok = (Array.isArray(actual) || typeof actual === 'string') && actual.length === Number(expected); break;
    default: ok = false;
  }
  return { ok, actual: clip(text(actual), 300), label };
}

function contains(actual: unknown, exp: unknown, raw: string) {
  if (Array.isArray(actual)) return actual.some((x) => deepEqual(x, exp) || text(x) === raw);
  return text(actual).includes(raw);
}

/** The value to save for an extract rule, as text. Undefined when absent. */
export function extractValue(e: ApiExtract, r: ApiResponseView): string | undefined {
  const v = e.from === 'status' ? r.status : e.from === 'body' ? r.body : e.from === 'header' ? r.headers[(e.path ?? '').toLowerCase()] : r.isJson ? jsonPath(r.json, e.path) : MISSING;
  if (v === undefined || v === MISSING) return undefined;
  return typeof v === 'string' ? v : JSON.stringify(v);
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Valid variable name for extract rules (same syntax as ${name}). */
export const VARIABLE_NAME = /^[A-Za-z_][\w.]{0,63}$/;
