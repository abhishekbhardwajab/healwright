/**
 * Connects columns of test data to the steps that type, choose or check
 * something: a step whose value is "${email}" gets the email of each row.
 * No Node imports: the studio uses it.
 */
import type { Action, ElementTarget } from '../model/actions.js';

export interface DataField {
  actionId: string;
  /** Position in the test, from 0. */
  index: number;
  kind: 'type' | 'choose' | 'check';
  /** The box on the page, as a person knows it: "Email". */
  label: string;
  value: string;
  /** Recorded as a password: the value itself is not in the test. */
  secret?: boolean;
}

const readable = (t: ElementTarget | undefined): string => {
  const a = t?.attributes ?? {};
  return (t?.accessibleName || t?.selectors.find((s) => s.strategy === 'label')?.value || a.placeholder || a.name || a.id || t?.selectors[0]?.value || t?.tagName.toLowerCase() || 'field').trim();
};

/** The steps of a test that can take a value from a row. */
export function dataFields(actions: Action[]): DataField[] {
  return actions.flatMap((a, index): DataField[] => {
    const f = { actionId: a.id, index };
    if (a.type === 'fill') return [{ ...f, kind: 'type', label: readable(a.target), value: a.value, ...(a.secretVariable ? { secret: true } : {}) }];
    if (a.type === 'select' && a.values.length === 1) return [{ ...f, kind: 'choose', label: readable(a.target), value: a.values[0] }];
    if (a.type === 'assert' && typeof a.assertion.expected === 'string') return [{ ...f, kind: 'check', label: a.target ? readable(a.target) : a.assertion.kind === 'title' ? 'Page title' : 'Page address', value: a.assertion.expected }];
    return [];
  });
}

/** The column a value stands for, when it is exactly one: "${email}" is email, "Hi ${email}" is not. */
export function columnOf(value: string, columns: string[]): string | undefined {
  const m = /^\$\{([\w.-]+)\}$/.exec(value);
  return m && columns.includes(m[1]) ? m[1] : undefined;
}

/** The step with another value: "${column}", or a fixed one. */
export function withValue(a: Action, value: string): Action {
  if (a.type === 'fill') { const { secretVariable: _s, ...rest } = a; return { ...rest, value }; }
  if (a.type === 'select') { const { labels: _l, ...rest } = a; return { ...rest, values: [value] }; }
  if (a.type === 'assert') return { ...a, assertion: { ...a.assertion, expected: value } };
  return a;
}

const words = (s: string) => s.replace(/([a-z\d])([A-Z])/g, '$1 $2').normalize('NFD').toLowerCase().replace(/[^a-z\d]+/g, ' ').trim();
const SAME: Record<string, string> = { mail: 'email', 'e mail': 'email', 'email address': 'email', user: 'username', 'user name': 'username', login: 'username', pass: 'password', pwd: 'password', phone: 'phone number', telephone: 'phone number', mobile: 'phone number', 'given name': 'first name', surname: 'last name', 'family name': 'last name', zip: 'zip code', postcode: 'zip code', 'postal code': 'zip code' };
const key = (s: string) => { const w = words(s); return (SAME[w] ?? w).replace(/ /g, ''); };

/** Columns that carry the name of a box the test types into or chooses from: { stepId: column }. Checks are left to the person. */
export function matchByName(fields: DataField[], columns: string[]): Record<string, string> {
  const byKey = new Map(columns.map((c) => [key(c.split('.').pop()!), c]));
  for (const c of columns) byKey.set(key(c), c);
  const out: Record<string, string> = {};
  for (const f of fields) {
    const c = f.kind === 'check' || columnOf(f.value, columns) ? undefined : byKey.get(key(f.label));
    if (c) out[f.actionId] = c;
  }
  return out;
}
