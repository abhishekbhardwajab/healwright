import { z } from 'zod/v4';
import { newId, type Action, type ElementTarget, type SelectorCandidate, type TestCase } from '../model/actions.js';
import { ToolInputError } from './protocol.js';

/**
 * Tests written by a coding agent. The agent gets a small vocabulary (open,
 * click, fill, expect...) instead of the full step model: no file uploads, API
 * calls or MCP calls, and secrets only by the names the team's tests already use.
 */

const Find = z.strictObject({
  testid: z.string().min(1).optional(),
  role: z.string().min(1).optional().describe('ARIA role, e.g. button, link, textbox. Give name too.'),
  name: z.string().min(1).optional().describe('Accessible name, with role'),
  label: z.string().min(1).optional(),
  placeholder: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  css: z.string().min(1).optional().describe('Last resort'),
  exact: z.boolean().optional(),
}).describe('How to find the element. Give one way, or several: the first that fits is used and the rest are fallbacks. Order of preference: testid, role + name, label, placeholder, text, css.');

export const DraftStep = z.strictObject({
  do: z.enum(['open', 'click', 'dblclick', 'hover', 'fill', 'select', 'check', 'uncheck', 'press', 'wait_for', 'expect']),
  on: Find.optional(),
  url: z.string().optional().describe('open: the address, absolute or a path on the first page\'s site'),
  value: z.string().max(5000).optional().describe('fill: the text; select: the option; press: the key, e.g. Enter'),
  secret: z.string().optional().describe('fill: name of the environment variable holding a password or token, instead of value'),
  expect: z.enum(['visible', 'hidden', 'text', 'contains_text', 'value', 'checked', 'enabled', 'disabled', 'count', 'url', 'title']).optional().describe('expect: what to check. url and title need no element.'),
  expected: z.string().max(5000).optional().describe('expect: the expected text, value, number, address or title'),
});
export type DraftStep = z.infer<typeof DraftStep>;

export interface DraftRules {
  /** Origins the draft may open. */
  allowed: (origin: string) => boolean;
  /** Secret names the team's own tests already use. */
  secrets: ReadonlySet<string>;
}

const SCORE = { testid: 100, role: 90, label: 86, placeholder: 80, text: 70, css: 50 } as const;

function target(f: z.infer<typeof Find>, where: string): ElementTarget {
  const exact = f.exact ? { exact: true } : {};
  const selectors: SelectorCandidate[] = [];
  const add = (strategy: keyof typeof SCORE, value: string | undefined, options?: SelectorCandidate['options']) => {
    if (value) selectors.push({ strategy, value, score: SCORE[strategy], verified: false, ...(options && Object.keys(options).length ? { options } : {}), notes: ['written by a coding agent'] });
  };
  if (f.name && !f.role) throw new ToolInputError(`${where}: "name" goes with "role"`);
  add('testid', f.testid);
  add('role', f.role, { ...(f.name ? { name: f.name } : {}), ...(f.name ? exact : {}) });
  add('label', f.label, exact);
  add('placeholder', f.placeholder, exact);
  add('text', f.text, exact);
  add('css', f.css);
  if (!selectors.length) throw new ToolInputError(`${where}: say how to find the element (testid, role + name, label, placeholder, text or css)`);
  return { tagName: '*', ...(f.role ? { role: f.role } : {}), ...(f.name ? { accessibleName: f.name } : {}), selectors };
}

export function siteOf(url: string): string | undefined {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : undefined; } catch { return undefined; }
}

/** Turns the agent's steps into a test, or says which step is wrong and why. */
export function draftTest(name: string, steps: DraftStep[], id: string, rules: DraftRules): TestCase {
  if (steps[0]?.do !== 'open') throw new ToolInputError('Step 1 must open a page: { "do": "open", "url": "https://..." }');
  const actions: Action[] = [];
  let url = '';
  steps.forEach((s, i) => {
    const where = `Step ${i + 1} (${s.do})`;
    const need = (v: string | undefined, field: string) => { if (v === undefined) throw new ToolInputError(`${where}: "${field}" is missing`); return v; };
    const on = () => target(need(s.on as never, 'on') as unknown as z.infer<typeof Find>, where);
    if (s.secret && s.do !== 'fill') throw new ToolInputError(`${where}: "secret" is only for fill steps`);
    for (const v of [s.url, s.value, s.expected]) if (v && /\$\{secret\./.test(v)) throw new ToolInputError(`${where}: use a fill step with "secret" for passwords, not \${secret...}`);
    const base = { id: newId('step'), timestamp: Date.now(), pageAlias: 'page' };
    const push = (a: Record<string, unknown>) => actions.push({ ...base, ...a, metadata: { url } } as unknown as Action);
    switch (s.do) {
      case 'open': {
        const raw = need(s.url, 'url');
        if (raw.includes('${')) throw new ToolInputError(`${where}: the address cannot contain variables`);
        let abs: URL;
        try { abs = url ? new URL(raw, url) : new URL(raw); } catch { throw new ToolInputError(`${where}: "${raw}" is not a full web address`); }
        const site = siteOf(abs.href);
        if (!site || !rules.allowed(site)) throw new ToolInputError(`${where}: ${site ?? raw} is not a site these tests may open. A person can allow it with --allow-site ${site ?? 'https://...'}`);
        if (abs.username || abs.password) throw new ToolInputError(`${where}: do not put credentials in the address`);
        url = abs.href;
        push({ type: 'navigate', url });
        break;
      }
      case 'click': case 'dblclick': case 'hover': case 'check': case 'uncheck': push({ type: s.do, target: on() }); break;
      case 'fill':
        if (s.secret) {
          if (s.value !== undefined) throw new ToolInputError(`${where}: give "value" or "secret", not both`);
          if (!rules.secrets.has(s.secret)) throw new ToolInputError(`${where}: secret "${s.secret}" is not used by any existing test${rules.secrets.size ? `. Known: ${[...rules.secrets].join(', ')}` : ', so a person has to add the first test that uses it'}`);
          push({ type: 'fill', target: on(), value: '••••••', secretVariable: s.secret });
        } else push({ type: 'fill', target: on(), value: need(s.value, 'value') });
        break;
      case 'select': push({ type: 'select', target: on(), values: [need(s.value, 'value')] }); break;
      case 'press': push({ type: 'press', key: need(s.value, 'value'), ...(s.on ? { target: on() } : {}) }); break;
      case 'wait_for': push({ type: 'wait', wait: 'elementVisible', target: on() }); break;
      case 'expect': {
        const kind = ({ text: 'hasText', contains_text: 'containsText' } as Record<string, string>)[need(s.expect, 'expect')] ?? s.expect!;
        const page = kind === 'url' || kind === 'title';
        const assertion: Record<string, unknown> = { kind };
        if (!['visible', 'hidden', 'checked', 'enabled', 'disabled'].includes(kind)) assertion.expected = need(s.expected, 'expected');
        if (kind === 'count' && !/^\d+$/.test(String(assertion.expected))) throw new ToolInputError(`${where}: "expected" must be a whole number for count`);
        if (kind === 'url') { try { assertion.expected = new URL(String(assertion.expected), url).href; } catch { throw new ToolInputError(`${where}: "${s.expected}" is not an address`); } }
        push({ type: 'assert', assertion, ...(page ? {} : { target: on() }) });
        break;
      }
    }
  });
  if (!steps.some((s) => s.do === 'expect')) throw new ToolInputError('The test checks nothing. Add at least one "expect" step, or it would pass on a broken page.');
  const now = Date.now();
  return {
    id, name, projectId: 'default', createdAt: now, updatedAt: now, startUrl: (actions[0] as { url?: string }).url, viewport: { width: 1280, height: 800 }, variables: {}, actions,
    // Runs and is reported in CI, but cannot fail the build until a person has looked at it.
    quarantine: { reason: DRAFT_REASON, at: now },
  };
}

export const DRAFT_REASON = 'Drafted by a coding agent: review it, then take it out of quarantine';
