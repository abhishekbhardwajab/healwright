import { describeAction, type Action, type ElementTarget, type SelectorCandidate, type TestCase } from '../model/actions.js';

/**
 * Test doctor: static checks for the habits that make recorded tests flaky,
 * slow, unsafe or hard to maintain, with one-click fixes where the fix is
 * mechanical. No browser needed: it reads the saved test, so it runs on every
 * save in the studio, as `healwright lint` in CI, and on a whole workspace.
 */

export type Severity = 'error' | 'warning' | 'info';

export interface Finding {
  /** Stable id: `${rule}:${actionId}` (or `${rule}:test`), used to ask for its fix. */
  id: string;
  rule: RuleId;
  severity: Severity;
  /** 0-based step, when the finding is about one step. */
  step?: number;
  actionId?: string;
  /** What is wrong, in one line. */
  message: string;
  /** Why it matters. */
  why: string;
  /** What the automatic fix does; absent when the fix needs a person. */
  fix?: string;
}

export interface SuiteFinding {
  id: string;
  rule: 'duplicate-steps' | 'duplicate-test';
  severity: Severity;
  message: string;
  why: string;
  tests: Array<{ id: string; name: string; fromStep?: number }>;
  /** The shared steps, described. */
  steps?: string[];
}

export type RuleId =
  | 'fixed-wait' | 'no-assertion' | 'ends-without-check' | 'fragile-locator' | 'ambiguous-locator'
  | 'plaintext-secret' | 'secret-in-url' | 'hardcoded-unique-data' | 'disabled-steps' | 'long-test'
  | 'optional-step' | 'long-timeout';

export const RULES: Record<RuleId, { severity: Severity; title: string }> = {
  'plaintext-secret': { severity: 'error', title: 'Password typed as plain text' },
  'secret-in-url': { severity: 'error', title: 'Token or key in a URL' },
  'fixed-wait': { severity: 'warning', title: 'Fixed wait' },
  'no-assertion': { severity: 'warning', title: 'No checks' },
  'fragile-locator': { severity: 'warning', title: 'Fragile locator' },
  'ambiguous-locator': { severity: 'warning', title: 'Locator matched several elements' },
  'hardcoded-unique-data': { severity: 'warning', title: 'Hard-coded data that must be unique' },
  'ends-without-check': { severity: 'info', title: 'Ends without a check' },
  'disabled-steps': { severity: 'info', title: 'Disabled steps' },
  'long-test': { severity: 'info', title: 'Very long test' },
  'optional-step': { severity: 'info', title: 'Optional step hides failures' },
  'long-timeout': { severity: 'info', title: 'Very long step timeout' },
};

// Native app locators: accessibilityId (Windows AutomationId / Appium accessibility id), id (Android resource-id) and name are the stable ones there.
const SEMANTIC = new Set(['testid', 'role', 'label', 'placeholder', 'alt', 'title', 'text', 'accessibilityId', 'id', 'name']);
const LONG_TEST = 40;
const SECRET_PARAM = /[?&#](access_token|token|api[_-]?key|apikey|key|secret|password|pwd|auth|sig|signature|session|sessionid|jwt)=(?!\$\{)([^&#]{6,})/i;
const EMAIL = /^[^\s@${}]+@[^\s@]+\.[a-z]{2,}$/i;

const enabled = (t: TestCase) => t.actions.filter((a) => !a.disabled);

/** Checks one test. Findings are ordered: errors, warnings, info, then by step. */
export function lintTest(t: TestCase): Finding[] {
  const out: Finding[] = [];
  const push = (rule: RuleId, f: Omit<Finding, 'id' | 'rule' | 'severity'>) => out.push({ id: `${rule}:${f.actionId ?? 'test'}`, rule, severity: RULES[rule].severity, ...f });
  const acts = t.actions;
  const live = enabled(t);

  acts.forEach((a, i) => {
    if (a.disabled) return;
    const at = { step: i, actionId: a.id };
    const name = a.name || describeAction(a);

    if (a.type === 'wait' && a.wait === 'timeout') {
      const next = acts.slice(i + 1).find((x) => !x.disabled && x.target);
      push('fixed-wait', {
        ...at, message: `Step ${i + 1} waits a fixed ${a.ms ?? 1000} ms`,
        why: 'Fixed waits are the classic cause of flaky tests: too short on a slow day, wasted time on a fast one.',
        fix: next ? `Wait until ${describeTargetShort(next.target!)} (used by step ${acts.indexOf(next) + 1}) is visible instead` : 'Wait for the network to go quiet instead',
      });
    }

    for (const [field, target] of targetsOf(a)) {
      const primary = target.selectors[0];
      if (!primary) continue;
      const better = bestSemantic(target);
      const stableId = primary.strategy === 'css' && /^#[A-Za-z][\w-]*$/.test(primary.value) && !/\d{3,}|[0-9a-f]{8,}/i.test(primary.value);
      const weak = (!SEMANTIC.has(primary.strategy) && !stableId) || primary.options?.nth !== undefined || primary.score < 40
        || (primary.notes ?? []).some((n) => /dynamic|generated|positional/i.test(n));
      if (weak) {
        push('fragile-locator', {
          ...at, actionId: field === 'destination' ? `${a.id}.destination` : a.id,
          message: `Step ${i + 1} (${name}) finds its element by ${primary.strategy}${primary.options?.nth !== undefined ? ` with position #${primary.options.nth + 1}` : ''}: ${clip(primary.value, 60)}`,
          why: 'CSS paths, XPath and positions break when the layout changes even though the page still works; roles, labels and test ids survive redesigns.',
          ...(better ? { fix: `Use ${better.strategy} "${clip(better.options?.name ?? better.value, 40)}" first (already recorded as a fallback)` } : {}),
        });
      } else if ((primary.matchCount ?? 1) > 1) {
        push('ambiguous-locator', {
          ...at, message: `Step ${i + 1} (${name}): its locator matched ${primary.matchCount} elements when recorded`,
          why: 'With several matches the test may click a different element than the one you meant, depending on order.',
          ...(target.selectors.some((s) => s !== primary && s.matchCount === 1 && SEMANTIC.has(s.strategy)) ? { fix: 'Use the first recorded locator that matched exactly one element' } : {}),
        });
      }
    }

    if (a.type === 'fill' && !a.secretVariable && a.value && looksLikePassword(a.target)) {
      push('plaintext-secret', {
        ...at, message: `Step ${i + 1} types a password stored in the test as plain text`,
        why: 'Anyone who can read the test, its export or its CI logs can read the password.',
        fix: `Move it to the secret ${secretName(a.target)} (set it as an environment variable or CI secret)`,
      });
    }
    const urls = a.type === 'navigate' ? [a.url] : [];
    if (urls.some((u) => SECRET_PARAM.test(u))) {
      push('secret-in-url', {
        ...at, message: `Step ${i + 1} opens a URL with a ${SECRET_PARAM.exec(urls[0])![1]} in it`,
        why: 'Tokens in URLs end up in reports, logs, screenshots and browser history.',
        fix: 'Replace the value with ${' + paramVar(urls[0]) + '} and drop it from the test (provide it per environment with --var)',
      });
    }
    if (a.type === 'fill' && !a.secretVariable && EMAIL.test(a.value.trim()) && /sign.?up|regist|create|new|invite|join/i.test(`${t.name} ${a.metadata.url} ${a.metadata.title ?? ''}`)) {
      push('hardcoded-unique-data', {
        ...at, message: `Step ${i + 1} types the fixed email ${a.value.trim()} in a sign-up or create flow`,
        why: 'It passes once, then fails with "already exists", and two runs at the same time collide.',
        fix: 'Use ${fake.email}: a new address every run (later checks of the same address are updated too)',
      });
    }
    if (a.optional && !['wait', 'scroll', 'hover'].includes(a.type)) {
      push('optional-step', { ...at, message: `Step ${i + 1} (${name}) is optional, so its failure is ignored`, why: 'Optional steps are handy for cookie banners, but on a real step they hide failures.' });
    }
    if ((a.timeoutMs ?? 0) > 30_000) {
      push('long-timeout', { ...at, message: `Step ${i + 1} may wait up to ${Math.round(a.timeoutMs! / 1000)} s`, why: 'A failing step then holds the whole run; usually a slow page is a bug worth seeing.' });
    }
  });

  // A check is an assertion, a visual snapshot, or an API step with at least one check of the response.
  const isCheck = (a: Action) => a.type === 'assert' || a.type === 'snapshot' || ((a.type === 'api' || a.type === 'mcp') && a.asserts.length > 0);
  const checks = live.filter(isCheck);
  if (live.length && !checks.length) {
    push('no-assertion', { message: 'The test never checks anything', why: 'A test that only clicks passes even when the page shows an error. Add at least one check of what the user should see.' });
  } else if (live.length && !isCheck(live[live.length - 1]) && live[live.length - 1].type !== 'wait') {
    const last = live[live.length - 1];
    push('ends-without-check', { step: acts.indexOf(last), message: `The last step (${last.name || describeAction(last)}) is not checked`, why: 'The final action could fail silently (nothing saved, an error toast) and the test still passes.' });
  }
  const disabled = acts.filter((a) => a.disabled).length;
  if (disabled) push('disabled-steps', { message: `${disabled} disabled step${disabled > 1 ? 's' : ''} kept in the test`, why: 'Old disabled steps make the test harder to read and review.', fix: 'Delete the disabled steps' });
  if (live.length > LONG_TEST) push('long-test', { message: `${live.length} steps in one test`, why: 'Long tests fail far from their cause and are slow to re-run; split by user goal.' });

  const rank = { error: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.step ?? 1e9) - (b.step ?? 1e9));
}

/** 100 = nothing to improve. Errors cost 25, warnings 8, info 2. */
export function healthScore(findings: Array<{ severity: Severity }>): number {
  const cost = { error: 25, warning: 8, info: 2 };
  return Math.max(0, 100 - findings.reduce((n, f) => n + cost[f.severity], 0));
}

/**
 * Applies the automatic fixes for the given finding ids (all fixable ones when
 * `ids` is omitted) and returns the new test plus what changed. The input is
 * not modified. Passwords moved out of a step are returned (`secrets`) so the
 * caller can put them in its vault; they are never left in the test. URL
 * tokens are dropped: `variables` names the ones to provide per environment.
 */
export function applyFixes(t: TestCase, ids?: string[]): { test: TestCase; applied: string[]; secrets: Record<string, string>; variables: Record<string, string> } {
  let cur = structuredClone(t);
  const applied: string[] = [];
  const secrets: Record<string, string> = {};
  const variables: Record<string, string> = {};
  const want = ids ? new Set(ids) : undefined;
  for (const f of lintTest(t)) {
    if (!f.fix || (want && !want.has(f.id))) continue;
    // Re-find the step by id: earlier fixes may have removed or moved steps.
    const id = f.actionId?.replace(/\.destination$/, '');
    const i = id ? cur.actions.findIndex((a) => a.id === id) : -1;
    const a = i >= 0 ? cur.actions[i] : undefined;
    switch (f.rule) {
      case 'fixed-wait': {
        if (!a || a.type !== 'wait') continue;
        const next = cur.actions.slice(i + 1).find((x) => !x.disabled && x.target);
        const repl = next
          ? { ...a, wait: 'elementVisible' as const, target: structuredClone(next.target!), ms: undefined, name: undefined }
          : { ...a, wait: 'loadState' as const, loadState: 'networkidle' as const, ms: undefined, name: undefined };
        cur.actions[i] = repl as Action;
        break;
      }
      case 'fragile-locator': {
        if (!a) continue;
        const target = f.actionId!.endsWith('.destination') ? (a as { destination?: ElementTarget }).destination : a.target;
        const better = target && bestSemantic(target);
        if (!target || !better) continue;
        target.selectors = [better, ...target.selectors.filter((s) => s !== better)];
        break;
      }
      case 'ambiguous-locator': {
        const target = a?.target;
        const unique = target?.selectors.find((s, k) => k > 0 && s.matchCount === 1 && SEMANTIC.has(s.strategy));
        if (!target || !unique) continue;
        target.selectors = [unique, ...target.selectors.filter((s) => s !== unique)];
        break;
      }
      case 'plaintext-secret': {
        if (!a || a.type !== 'fill') continue;
        const name = uniqueName(secretName(a.target), new Set([...Object.keys(secrets), ...cur.actions.flatMap((x) => (x.type === 'fill' && x.secretVariable ? [x.secretVariable] : []))]));
        secrets[name] = a.value;
        cur.actions[i] = { ...a, secretVariable: name, value: '••••••' };
        break;
      }
      case 'secret-in-url': {
        if (!a || a.type !== 'navigate') continue;
        const m = SECRET_PARAM.exec(a.url);
        if (!m) continue;
        const v = paramVar(a.url);
        variables[v] = '';
        cur.actions[i] = { ...a, url: a.url.replace(m[0], m[0].slice(0, m[0].length - m[2].length) + '${' + v + '}') };
        break;
      }
      case 'hardcoded-unique-data': {
        if (!a || a.type !== 'fill') continue;
        // The same expression gives the same value within a run, so later steps that type or check this address keep matching.
        const fixed = a.value.trim();
        const swap = (v: string) => v.split(fixed).join('${fake.email}');
        cur.actions = cur.actions.map((x) => {
          if (x.type === 'fill' && !x.secretVariable && x.value.includes(fixed)) return { ...x, value: swap(x.value) };
          if (x.type === 'assert' && !x.assertion.regex && x.assertion.expected?.includes(fixed)) return { ...x, assertion: { ...x.assertion, expected: swap(x.assertion.expected) } };
          return x;
        });
        break;
      }
      case 'disabled-steps':
        cur.actions = cur.actions.filter((x) => !x.disabled);
        break;
      default:
        continue;
    }
    applied.push(f.id);
  }
  if (applied.length) cur = { ...cur, updatedAt: Date.now() };
  return { test: cur, applied, secrets, variables };
}

/** Workspace-level checks: the same steps copied across tests, and duplicate tests. */
export function lintSuite(tests: TestCase[], minSteps = 4): SuiteFinding[] {
  const out: SuiteFinding[] = [];
  const sigs = tests.map((t) => enabled(t).map(stepSignature));
  const names = tests.map((t) => enabled(t).map((a) => a.name || describeAction(a)));

  // Duplicate tests: identical step lists.
  const whole = new Map<string, number[]>();
  sigs.forEach((s, i) => { if (s.length) whole.set(s.join('\n'), [...(whole.get(s.join('\n')) ?? []), i]); });
  const dupTests = new Set<number>();
  for (const idx of whole.values()) {
    if (idx.length < 2) continue;
    idx.forEach((i) => dupTests.add(i));
    out.push({
      id: `duplicate-test:${idx.map((i) => tests[i].id).sort().join(',')}`,
      rule: 'duplicate-test', severity: 'warning',
      message: `${idx.length} tests have exactly the same steps: ${idx.map((i) => `"${tests[i].name}"`).join(', ')}`,
      why: 'Duplicates double the run time and the maintenance; keep one, or turn them into one test with data rows.',
      tests: idx.map((i) => ({ id: tests[i].id, name: tests[i].name })),
    });
  }

  // Shared runs of steps (most often sign-in): the longest run shared by each group of 2+ tests.
  const seen: Array<{ group: string[]; key: string }> = [];
  const candidates: Array<{ key: string; len: number; at: Map<number, number> }> = [];
  for (let len = Math.max(...sigs.map((s) => s.length), 0); len >= minSteps; len--) {
    const where = new Map<string, Map<number, number>>();
    sigs.forEach((s, ti) => {
      if (dupTests.has(ti)) return;
      for (let k = 0; k + len <= s.length; k++) {
        const key = s.slice(k, k + len).join('\n');
        const m = where.get(key) ?? new Map<number, number>();
        if (!m.has(ti)) m.set(ti, k);
        where.set(key, m);
      }
    });
    for (const [key, at] of where) if (at.size >= 2) candidates.push({ key, len, at });
  }
  for (const c of candidates) {
    const group = [...c.at.keys()].sort().join(',');
    // Skip sub-runs of a longer run already reported for the same (or a larger) group of tests.
    const members = group.split(',');
    if (seen.some((s) => s.key.includes(c.key) && members.every((x) => s.group.includes(x)))) continue;
    seen.push({ group: members, key: c.key });
    const [firstTest, firstAt] = [...c.at.entries()][0];
    out.push({
      id: `duplicate-steps:${createKey(c.key)}`,
      rule: 'duplicate-steps', severity: 'info',
      message: `${c.at.size} tests repeat the same ${c.len} steps (${names[firstTest][firstAt]} … ${names[firstTest][firstAt + c.len - 1]})`,
      why: 'When that part of the app changes, every copy breaks and needs the same fix. Keep it in one place: one setup test whose sign-in is reused, or an API step for the setup.',
      tests: [...c.at.entries()].map(([ti, k]) => ({ id: tests[ti].id, name: tests[ti].name, fromStep: realIndex(tests[ti], k) })),
      steps: names[firstTest].slice(firstAt, firstAt + c.len),
    });
  }
  return out.sort((a, b) => b.tests.length - a.tests.length || (b.steps?.length ?? 0) - (a.steps?.length ?? 0)).slice(0, 20);
}

function realIndex(t: TestCase, enabledIndex: number): number {
  let n = -1;
  for (let i = 0; i < t.actions.length; i++) if (!t.actions[i].disabled && ++n === enabledIndex) return i;
  return enabledIndex;
}

function createKey(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** What a step does, independent of ids, timestamps and screenshots. */
function stepSignature(a: Action): string {
  const t = a.target ? `${a.target.selectors[0]?.strategy}=${a.target.selectors[0]?.value}|${a.target.selectors[0]?.options?.name ?? ''}` : '';
  const v = a.type === 'fill' ? (a.secretVariable ? `secret:${a.secretVariable}` : a.value)
    : a.type === 'navigate' ? pathOf(a.url)
    : a.type === 'assert' ? `${a.assertion.kind}:${a.assertion.expected ?? ''}`
    : a.type === 'press' ? a.key : a.type === 'select' ? a.values.join(',') : '';
  return `${a.type}|${t}|${v}`;
}

function pathOf(u: string) {
  try { const x = new URL(u); return x.pathname + x.search; } catch { return u; }
}

function targetsOf(a: Action): Array<['target' | 'destination', ElementTarget]> {
  const out: Array<['target' | 'destination', ElementTarget]> = [];
  if (a.target) out.push(['target', a.target]);
  if (a.type === 'dragTo') out.push(['destination', a.destination]);
  return out;
}

function bestSemantic(t: ElementTarget): SelectorCandidate | undefined {
  return t.selectors.slice(1)
    .filter((s) => SEMANTIC.has(s.strategy) && s.options?.nth === undefined && (s.matchCount === undefined || s.matchCount === 1) && s.verified !== false)
    .sort((a, b) => b.score - a.score)[0];
}

function looksLikePassword(t?: ElementTarget): boolean {
  if (!t) return false;
  const hay = [t.inputType, t.attributes?.type, t.attributes?.name, t.attributes?.id, t.attributes?.autocomplete, t.accessibleName].filter(Boolean).join(' ');
  return /password|passwd|\bpwd\b|current-password|new-password|\bpin\b/i.test(hay);
}

function secretName(t?: ElementTarget): string {
  const base = (t?.attributes?.name || t?.accessibleName || 'password').replace(/[^\w]+/g, '_').replace(/^_|_$/g, '').toUpperCase() || 'PASSWORD';
  return /PASS|PWD|PIN/.test(base) ? `TEST_${base}`.replace(/^TEST_TEST_/, 'TEST_') : `TEST_${base}_PASSWORD`;
}

function uniqueName(n: string, used: Set<string>) {
  let x = n;
  for (let k = 2; used.has(x); k++) x = `${n}_${k}`;
  return x;
}

function paramVar(u: string): string {
  const m = SECRET_PARAM.exec(u);
  return (m?.[1] ?? 'token').replace(/[^\w]/g, '_').toLowerCase();
}

function describeTargetShort(t: ElementTarget): string {
  const name = t.accessibleName || t.text || t.attributes?.placeholder || '';
  return `${t.role ?? t.tagName.toLowerCase()}${name ? ` "${clip(name, 30)}"` : ''}`;
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

