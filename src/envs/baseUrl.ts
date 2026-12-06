import type { Action, TestCase } from '../model/actions.js';

/** Origin a test was recorded against: startUrl, else the first navigate step. */
export function recordedOrigin(t: TestCase): string | undefined {
  const first = t.startUrl ?? t.actions.find((a): a is Extract<Action, { type: 'navigate' }> => a.type === 'navigate')?.url ?? t.actions[0]?.metadata?.url;
  try { const u = new URL(first ?? ''); return /^https?:$/.test(u.protocol) ? u.origin : undefined; } catch { return undefined; }
}

/**
 * Points a test at another environment: every URL on the recorded origin
 * (navigate steps, recorded page URLs, expected navigations, literal URL
 * assertions) is moved to `baseUrl`'s origin. URLs on other sites are left
 * alone, as are regex assertions. The original test is not modified.
 */
export function withBaseUrl(t: TestCase, baseUrl: string): TestCase {
  const from = recordedOrigin(t);
  let to: string;
  try { to = new URL(baseUrl).origin; } catch { throw new Error(`Invalid base URL: ${baseUrl}`); }
  if (!from || from === to) return t;
  const move = (u?: string) => (u && (u === from || u.startsWith(from + '/') || u.startsWith(from + '?') || u.startsWith(from + '#')) ? to + u.slice(from.length) : u);
  const next = structuredClone(t);
  next.startUrl = move(next.startUrl);
  for (const a of next.actions) {
    a.metadata.url = move(a.metadata.url) ?? a.metadata.url;
    if (a.type === 'navigate') a.url = move(a.url)!;
    if (a.signals?.navigation) a.signals.navigation.url = move(a.signals.navigation.url)!;
    if (a.target?.framePath) for (const h of a.target.framePath) h.url = move(h.url);
    if (a.type === 'assert' && a.assertion.kind === 'url' && !a.assertion.regex) a.assertion.expected = move(a.assertion.expected);
  }
  return next;
}

