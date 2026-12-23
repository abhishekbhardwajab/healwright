import type { SnapshotElement } from '../ai/types.js';
import { elementKind } from '../ai/guard.js';
import type { WriterCase, WriterMove } from './types.js';

/**
 * Rules the test-writing agent cannot talk its way around. The page is
 * untrusted and the model can be wrong, so each of these is checked in code.
 */

/** Words on a button that do something hard to undo, in groups that mean the same. */
const RISKY: string[][] = [
  ['delete', 'remove', 'erase', 'wipe', 'discard', 'destroy', 'purge'],
  ['pay', 'buy', 'purchase', 'checkout', 'check out', 'place order', 'order now'],
  ['refund', 'chargeback'],
  ['transfer', 'withdraw', 'wire'],
  ['deactivate', 'disable', 'suspend', 'terminate', 'close account', 'cancel subscription', 'unsubscribe'],
  ['publish', 'deploy', 'go live'],
  ['revoke', 'reset'],
];
const has = (text: string, word: string) => new RegExp(`\\b${word.replace(/ /g, '\\s+')}`, 'i').test(text);

export function caseText(c: WriterCase): string {
  return [c.title, c.objective, c.testData, ...c.preconditions, ...c.steps.flatMap((s) => [s.action, s.expected])].join('\n');
}

/** A risky button the approved case says nothing about, or undefined. */
export function uncalledFor(e: SnapshotElement, c: WriterCase): string | undefined {
  const label = [e.name, e.text, e.attributes['aria-label'], e.attributes.title, e.attributes.value].filter(Boolean).join(' ');
  if (elementKind({ tag: e.tag, role: e.role, type: e.attributes.type }) === 'text-entry') return undefined;
  const text = caseText(c);
  for (const group of RISKY) {
    const word = group.find((w) => has(label, w));
    if (word && !group.some((w) => has(text, w))) return word;
  }
  return undefined;
}

const squash = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
const same = (a: SnapshotElement, b: SnapshotElement) => a.tag === b.tag && a.attributes.id === b.attributes.id && a.attributes['data-testid'] === b.attributes['data-testid'] && a.context === b.context;

/** The check already held when the step began, so it cannot show that the step worked. */
export function alreadyTrue(m: WriterMove, value: string, e: SnapshotElement | undefined, before: { url: string; title: string; elements: SnapshotElement[] }): boolean {
  switch (m.check) {
    case 'url_contains': return before.url.includes(value);
    case 'title': return before.title === value;
    case 'visible': return !!e && before.elements.some((b) => b.visible && same(b, e) && squash(b.name) === squash(e.name) && squash(b.text) === squash(e.text));
    case 'contains_text': case 'has_text': return !!e && before.elements.some((b) => b.visible && same(b, e) && squash(b.text).includes(squash(value)));
    default: return false;
  }
}

/** Amounts and quoted words in the plan's expected result: "total is 50.00", 'shows "Saved"'. */
export function facts(expected: string): string[] {
  const quoted = [...expected.matchAll(/["“”'‘]([^"“”'‘’]{2,80})["“”'’](?!\w)/g)].map((m) => m[1].trim());
  const rest = quoted.reduce((s, q) => s.replace(q, ' '), expected);
  const numbers = [...rest.matchAll(/(?<![\w.])\d[\d,]*(?:\.\d+)?(?!\w)/g)].map((m) => m[0]);
  return [...new Set([...quoted, ...numbers])];
}

/** Facts of the expected result that no check of the step looks for. */
export function missingFacts(expected: string, checked: string[]): string[] {
  const seen = checked.map((c) => c.toLowerCase());
  return facts(expected).filter((f) => !seen.some((c) => (/^\d/.test(f) ? new RegExp(`(?<![\\d.,])${f.replace(/[.]/g, '\\.')}(?![\\d]|[.,]\\d)`).test(c) : c.includes(f.toLowerCase()))));
}
