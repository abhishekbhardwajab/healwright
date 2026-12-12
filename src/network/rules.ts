import type { BrowserContext, Request, Route } from 'playwright';
import type { NetworkRule, NetworkRuleResult } from '../model/actions.js';
import { safeRegExp, UnsafeRegexError } from '../net/safeRegex.js';

export class NetworkRuleError extends Error {}

export const NETWORK_LIMITS = { rules: 50, url: 500, body: 100_000, delayMs: 60_000 } as const;
const ACTIONS = ['block', 'mock', 'fail', 'delay', 'watch'] as const;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/** Validates and normalizes rules from a request body or a test file. Throws NetworkRuleError. */
export function checkNetworkRules(v: unknown): NetworkRule[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new NetworkRuleError('network must be a list of rules');
  if (v.length > NETWORK_LIMITS.rules) throw new NetworkRuleError(`At most ${NETWORK_LIMITS.rules} network rules per test`);
  return v.map((r, i): NetworkRule => {
    const x = (r ?? {}) as Record<string, unknown>;
    const where = `Network rule ${i + 1}`;
    const url = typeof x.url === 'string' ? x.url.trim() : '';
    if (!url) throw new NetworkRuleError(`${where}: say which URLs it matches, e.g. **/api/orders`);
    if (url.length > NETWORK_LIMITS.url) throw new NetworkRuleError(`${where}: URL pattern is too long`);
    if (isRegex(url)) { try { toRegex(url); } catch (e) { throw new NetworkRuleError(e instanceof UnsafeRegexError ? `${where}: ${e.message}` : `${where}: ${url} is not a valid regular expression`); } }
    const action = x.action as NetworkRule['action'];
    if (!ACTIONS.includes(action)) throw new NetworkRuleError(`${where}: action must be one of ${ACTIONS.join(', ')}`);
    const method = typeof x.method === 'string' && x.method.trim() ? x.method.trim().toUpperCase() : undefined;
    if (method && !METHODS.includes(method)) throw new NetworkRuleError(`${where}: unknown method ${method}`);
    const out: NetworkRule = { id: typeof x.id === 'string' && x.id ? x.id.slice(0, 80) : `rule-${i + 1}`, url, action, ...(method ? { method } : {}) };
    if (action === 'mock' || action === 'fail') {
      const status = x.status === undefined ? (action === 'fail' ? 500 : 200) : Number(x.status);
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new NetworkRuleError(`${where}: status must be 100-599`);
      if (action === 'fail' && status < 400) throw new NetworkRuleError(`${where}: an error answer needs a 4xx or 5xx status`);
      out.status = status;
      const body = typeof x.body === 'string' ? x.body : '';
      if (body.length > NETWORK_LIMITS.body) throw new NetworkRuleError(`${where}: body is too large (max ${NETWORK_LIMITS.body / 1000} kB)`);
      if (body) out.body = body;
      const ct = typeof x.contentType === 'string' && x.contentType.trim() ? x.contentType.trim() : guessType(body);
      if (/[\r\n]/.test(ct)) throw new NetworkRuleError(`${where}: invalid content type`);
      out.contentType = ct;
    }
    if (action === 'delay') {
      const ms = Number(x.delayMs ?? 2000);
      if (!Number.isFinite(ms) || ms < 0 || ms > NETWORK_LIMITS.delayMs) throw new NetworkRuleError(`${where}: delay must be 0-${NETWORK_LIMITS.delayMs} ms`);
      out.delayMs = Math.round(ms);
    }
    if (x.expectCalled) out.expectCalled = true;
    if (x.disabled) out.disabled = true;
    if (typeof x.note === 'string' && x.note.trim()) out.note = x.note.trim().slice(0, 200);
    return out;
  });
}

const guessType = (body: string) => (/^\s*[[{]/.test(body) ? 'application/json' : /^\s*</.test(body) ? 'text/html' : 'text/plain');
export const isRegex = (u: string) => /^\/.+\/[gimsuy]*$/.test(u);
export function toRegex(u: string): RegExp {
  const m = /^\/(.+)\/([gimsuy]*)$/.exec(u)!;
  return safeRegExp(m[1], m[2].replace('g', ''));
}

/**
 * Installs the rules on a browser context (every tab, popups included). Later
 * rules win over earlier ones for the same request (Playwright's route order),
 * so run-level rules override a test's own. Returns the per-rule results,
 * filled in as requests arrive.
 */
export async function installNetworkRules(ctx: BrowserContext, rules: NetworkRule[], onFirstHit?: (r: NetworkRuleResult, req: Request) => void): Promise<NetworkRuleResult[]> {
  const results: NetworkRuleResult[] = [];
  for (const rule of rules) {
    if (rule.disabled) continue;
    const res: NetworkRuleResult = { ruleId: rule.id, url: rule.url, action: rule.action, hits: 0, examples: [], ...(rule.expectCalled ? { expectCalled: true } : {}) };
    results.push(res);
    const matcher = isRegex(rule.url) ? toRegex(rule.url) : rule.url;
    await ctx.route(matcher, async (route: Route, req: Request) => {
      if (rule.method && req.method() !== rule.method) return route.fallback();
      res.hits++;
      if (res.examples.length < 5) res.examples.push(`${req.method()} ${req.url().split('?')[0]}`);
      if (res.hits === 1) onFirstHit?.(res, req);
      try {
        switch (rule.action) {
          case 'block': return await route.abort('blockedbyclient');
          case 'mock':
          case 'fail': return await route.fulfill({ status: rule.status ?? (rule.action === 'fail' ? 500 : 200), contentType: rule.contentType, body: rule.body ?? '' });
          case 'delay': await new Promise((r) => setTimeout(r, rule.delayMs ?? 2000)); return await route.fallback();
          case 'watch': return await route.fallback();
        }
      } catch { /* page closed mid-request */ }
    });
  }
  return results;
}

/** Ready-made rule sets for common needs. */
export const NETWORK_PRESETS: Record<string, { label: string; description: string; rules: Omit<NetworkRule, 'id'>[] }> = {
  trackers: {
    label: 'Block analytics, ads and chat widgets',
    description: 'Third parties that slow tests down and fail at random: Google Analytics / Tag Manager, ads, Meta pixel, Hotjar, Segment, Intercom, FullStory, Mixpanel.',
    rules: [
      '**/*google-analytics.com/**', '**/*googletagmanager.com/**', '**/*doubleclick.net/**', '**/*googlesyndication.com/**',
      '**/*facebook.net/**', '**/*hotjar.com/**', '**/*segment.io/**', '**/*segment.com/**', '**/*intercom.io/**', '**/*fullstory.com/**', '**/*mixpanel.com/**',
    ].map((url) => ({ url, action: 'block' as const, note: 'third-party tracker' })),
  },
  serverError: {
    label: 'An API returns a server error',
    description: 'Check the page shows a friendly error instead of breaking. Change the URL to your API.',
    rules: [{ url: '**/api/**', action: 'fail', status: 500, body: '{"error":"Internal Server Error"}', contentType: 'application/json', note: 'error handling check' }],
  },
  empty: {
    label: 'An API returns an empty list',
    description: 'Check the empty state ("No orders yet"). Change the URL to your API.',
    rules: [{ url: '**/api/**', method: 'GET', action: 'mock', status: 200, body: '[]', contentType: 'application/json', note: 'empty state check' }],
  },
  slow: {
    label: 'Slow API (3 s)',
    description: 'Check spinners and that the test waits properly instead of using fixed sleeps.',
    rules: [{ url: '**/api/**', action: 'delay', delayMs: 3000, note: 'slow network check' }],
  },
};
