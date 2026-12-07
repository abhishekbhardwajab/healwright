/**
 * Test doctor: each rule, the automatic fixes, workspace-level duplicate
 * detection, the CLI (`healwright lint`, --fix, json) and the studio API/UI.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TMP, ROOT, bootServer } from './helpers.js';
import { applyFixes, healthScore, lintSuite, lintTest } from '../src/lint/doctor.js';
import { main } from '../src/cli/main.js';
import type { Action, ElementTarget, SelectorCandidate, TestCase } from '../src/model/actions.js';

const DIR = path.join(TMP, 'lint');
let n = 0;
const sel = (strategy: SelectorCandidate['strategy'], value: string, extra: Partial<SelectorCandidate> = {}): SelectorCandidate => ({ strategy, value, score: 80, matchCount: 1, ...extra });
const target = (...selectors: SelectorCandidate[]): ElementTarget => ({ tagName: 'BUTTON', role: 'button', accessibleName: 'Save', selectors });
const step = (a: Partial<Action> & { type: Action['type'] }, url = 'http://app.test/settings'): Action => ({ id: `s${++n}`, timestamp: 0, pageAlias: 'page', metadata: { url }, ...a } as Action);
const tc = (name: string, actions: Action[], extra: Partial<TestCase> = {}): TestCase => ({ id: name.replace(/\W+/g, '-').toLowerCase(), name, projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {}, actions, ...extra });
const check = (t?: ElementTarget) => step({ type: 'assert', target: t ?? target(sel('role', 'heading', { options: { name: 'Saved' } })), assertion: { kind: 'visible' } });
const rules = (t: TestCase) => lintTest(t).map((f) => f.rule);

test('a clean test has nothing to report', () => {
  const t = tc('Save settings', [step({ type: 'navigate', url: 'http://app.test/settings' }), step({ type: 'click', target: target(sel('role', 'button', { options: { name: 'Save' } })) }), check()]);
  expect(lintTest(t)).toEqual([]);
  expect(healthScore([])).toBe(100);
});

test('each rule fires on the habit it is about', () => {
  const fragile = target(sel('css', 'div.main > div:nth-child(3) > button', { score: 30 }), sel('role', 'button', { options: { name: 'Save' }, score: 70 }));
  const t = tc('Everything wrong', [
    step({ type: 'navigate', url: 'http://app.test/settings?token=abcdef123456&tab=2' }),
    step({ type: 'wait', wait: 'timeout', ms: 3000 }),
    step({ type: 'click', target: fragile }),
    step({ type: 'click', target: target(sel('text', 'Save', { matchCount: 3 }), sel('testid', 'save', { matchCount: 1 })) }),
    step({ type: 'fill', target: { tagName: 'INPUT', inputType: 'password', accessibleName: 'Password', attributes: { name: 'password' }, selectors: [sel('label', 'Password')] }, value: 'hunter2' }),
    step({ type: 'click', target: target(sel('role', 'button', { options: { name: 'Old' } })), disabled: true }),
    step({ type: 'click', target: target(sel('role', 'button', { options: { name: 'Maybe' } })), optional: true, timeoutMs: 60_000 }),
  ]);
  const fs = lintTest(t);
  expect(fs.map((f) => f.rule)).toEqual(['secret-in-url', 'plaintext-secret', 'fixed-wait', 'fragile-locator', 'ambiguous-locator', 'no-assertion', 'optional-step', 'long-timeout', 'disabled-steps']);
  expect(fs[1]).toMatchObject({ severity: 'error', step: 4, fix: expect.stringContaining('TEST_PASSWORD') });
  expect(fs.find((f) => f.rule === 'fixed-wait')!.fix).toBe('Wait until button "Save" (used by step 3) is visible instead');
  expect(fs.find((f) => f.rule === 'fragile-locator')!.fix).toBe('Use role "Save" first (already recorded as a fallback)');
  expect(healthScore(fs)).toBe(12); // 2 errors, 4 warnings, 3 notes
  expect(JSON.stringify(fs)).not.toContain('hunter2'); // findings never echo the secret

  // ends without a check; sign-up with a fixed email; very long test
  expect(rules(tc('Click only', [step({ type: 'click', target: target(sel('role', 'button')) }), check(), step({ type: 'click', target: target(sel('role', 'button')) })]))).toEqual(['ends-without-check']);
  // API steps with checks and visual snapshots count as checks; an API step without checks does not.
  const api = (asserts: unknown[]) => step({ type: 'api', request: { method: 'GET', url: 'http://app.test/api/me' }, asserts } as Partial<Action> & { type: 'api' });
  expect(rules(tc('API checked', [step({ type: 'navigate', url: 'http://app.test/' }), api([{ kind: 'status', op: 'equals', expected: '200' }])]))).toEqual([]);
  expect(rules(tc('API unchecked', [step({ type: 'navigate', url: 'http://app.test/' }), api([])]))).toEqual(['no-assertion']);
  expect(rules(tc('Looks right', [step({ type: 'navigate', url: 'http://app.test/' }), step({ type: 'snapshot' } as Partial<Action> & { type: 'snapshot' })]))).toEqual([]);
  expect(rules(tc('Sign up', [step({ type: 'fill', target: target(sel('label', 'Email')), value: 'ab@example.com' }), check()]))).toEqual(['hardcoded-unique-data']);
  // Fix: the fixed address becomes ${fake.email}, and a later check of the same address follows it.
  const signup = tc('Sign up', [step({ type: 'fill', target: target(sel('label', 'Email')), value: 'ab@example.com' }), step({ type: 'assert', target: target(sel('role', 'heading')), assertion: { kind: 'hasText', expected: 'Welcome ab@example.com' } })]);
  const fixedSignup = applyFixes(signup).test;
  expect(fixedSignup.actions.map((a) => (a.type === 'fill' ? a.value : a.type === 'assert' ? a.assertion.expected : ''))).toEqual(['${fake.email}', 'Welcome ${fake.email}']);
  expect(rules(fixedSignup)).toEqual([]);
  expect(rules(tc('Profile', [step({ type: 'fill', target: target(sel('label', 'Email')), value: 'ab@example.com' }), check()]))).toEqual([]);
  expect(rules(tc('Long', [...Array.from({ length: 41 }, () => step({ type: 'click', target: target(sel('role', 'button')) })), check()]))).toContain('long-test');
  // a plain #id is a fine locator; a generated one is not
  expect(rules(tc('Ids', [step({ type: 'click', target: target(sel('css', '#save')) }), check()]))).toEqual([]);
  expect(rules(tc('Ids', [step({ type: 'click', target: target(sel('css', '#ember1234')) }), check()]))).toEqual(['fragile-locator']);
});

test('fixes: waits, locators, passwords, URL tokens and disabled steps; the original is untouched', () => {
  const fragile = target(sel('xpath', '//div[3]/button', { score: 20 }), sel('testid', 'save', { score: 95 }));
  const t = tc('Fix me', [
    step({ type: 'navigate', url: 'http://app.test/settings?api_key=s3cr3tvalue&x=1' }),
    step({ type: 'wait', wait: 'timeout', ms: 2000 }),
    step({ type: 'click', target: fragile }),
    step({ type: 'fill', target: { tagName: 'INPUT', inputType: 'password', attributes: { name: 'pwd' }, selectors: [sel('label', 'PIN')] }, value: 'hunter2' }),
    step({ type: 'click', target: target(sel('role', 'button')), disabled: true }),
    step({ type: 'wait', wait: 'timeout', ms: 500 }),
    check(),
  ]);
  const before = JSON.stringify(t);
  const r = applyFixes(t);
  expect(JSON.stringify(t)).toBe(before);
  expect(r.applied.map((x) => x.split(':')[0])).toEqual(['secret-in-url', 'plaintext-secret', 'fixed-wait', 'fragile-locator', 'fixed-wait', 'disabled-steps']);
  const a = r.test.actions;
  expect(a).toHaveLength(6);
  expect(a[0]).toMatchObject({ type: 'navigate', url: 'http://app.test/settings?api_key=${api_key}&x=1' });
  expect(r.variables).toEqual({ api_key: '' });
  expect(JSON.stringify(r.test)).not.toContain('s3cr3tvalue');
  expect(a[1]).toMatchObject({ type: 'wait', wait: 'elementVisible', target: { selectors: [{ strategy: 'xpath' }, { strategy: 'testid' }] } });
  expect(a[2].target!.selectors.map((s) => s.strategy)).toEqual(['testid', 'xpath']);
  expect(a[3]).toMatchObject({ type: 'fill', secretVariable: 'TEST_PWD', value: '••••••' });
  expect(r.secrets).toEqual({ TEST_PWD: 'hunter2' });
  expect(JSON.stringify(r.test)).not.toContain('hunter2');
  expect(a[4]).toMatchObject({ type: 'wait', wait: 'elementVisible', target: { selectors: [{ strategy: 'role', value: 'heading' }] } });
  expect(lintTest(r.test).map((f) => f.rule)).toEqual(['fragile-locator']); // the copied wait target still points at the old xpath (no recorded fallback was better at the time)

  // only the asked-for fix
  const one = applyFixes(t, [lintTest(t).find((f) => f.rule === 'disabled-steps')!.id]);
  expect(one.applied).toEqual(['disabled-steps:test']);
  expect(one.test.actions).toHaveLength(6);
});

test('suite: duplicate tests and the same steps copied across tests', () => {
  const login = () => [
    step({ type: 'navigate', url: 'http://app.test/login' }),
    step({ type: 'fill', target: target(sel('label', 'User')), value: 'qa' }),
    step({ type: 'fill', target: target(sel('label', 'Password')), value: '••••••', secretVariable: 'TEST_PASSWORD' } as Partial<Action> & { type: 'fill' }),
    step({ type: 'click', target: target(sel('role', 'button', { options: { name: 'Sign in' } })) }),
    step({ type: 'assert', target: target(sel('role', 'heading', { options: { name: 'Home' } })), assertion: { kind: 'visible' } }),
  ];
  const tests = [
    tc('Edit profile', [...login(), step({ type: 'click', target: target(sel('role', 'link', { options: { name: 'Profile' } })) }), check()]),
    tc('Change plan', [step({ type: 'reload' }), ...login(), step({ type: 'click', target: target(sel('role', 'link', { options: { name: 'Billing' } })) }), check()]),
    tc('Export data', [...login(), step({ type: 'click', target: target(sel('role', 'button', { options: { name: 'Export' } })) }), check()]),
    tc('Export data (copy)', [...login(), step({ type: 'click', target: target(sel('role', 'button', { options: { name: 'Export' } })) }), check()]),
  ];
  const s = lintSuite(tests);
  expect(s[0]).toMatchObject({ rule: 'duplicate-steps', tests: [{ name: 'Edit profile', fromStep: 0 }, { name: 'Change plan', fromStep: 1 }] });
  expect(s[0].message).toContain('2 tests repeat the same 5 steps');
  expect(s[0].steps![0]).toContain('Open http://app.test/login');
  const dup = s.find((f) => f.rule === 'duplicate-test')!;
  expect(dup.tests.map((t) => t.name)).toEqual(['Export data', 'Export data (copy)']);
  expect(s.filter((f) => f.rule === 'duplicate-steps')).toHaveLength(1); // sub-runs of the 5 steps are not reported again
});

test('CLI: lint reports, --format json, --max-warnings, and --fix rewrites files without the password', async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  const bad = tc('Sign in', [
    step({ type: 'navigate', url: 'http://app.test/login' }),
    step({ type: 'fill', target: { tagName: 'INPUT', inputType: 'password', accessibleName: 'Password', selectors: [sel('label', 'Password')] }, value: 'hunter2' }),
    step({ type: 'wait', wait: 'timeout', ms: 1000 }),
    check(),
  ]);
  writeFileSync(path.join(DIR, 'sign-in.json'), JSON.stringify(bad));
  const out: string[] = [];
  const cli = (args: string[]) => main(args, { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });

  expect(await cli(['lint', DIR])).toBe(1); // an error fails
  let text = out.join('\n');
  expect(text).toContain('ERROR Step 2 types a password stored in the test as plain text  [plaintext-secret]');
  expect(text).toContain('1 test(s), health 67/100: 1 error(s), 1 warning(s), 0 note(s); 2 can be fixed with --fix');
  expect(text).not.toContain('hunter2');

  out.length = 0;
  expect(await cli(['lint', DIR, '--format', 'json'])).toBe(1);
  const json = JSON.parse(out.join('\n'));
  expect(json).toMatchObject({ tool: 'healwright-lint', totals: { tests: 1, errors: 1, warnings: 1, fixable: 2 } });

  out.length = 0;
  expect(await cli(['lint', DIR, '--fix'])).toBe(0);
  text = out.join('\n');
  expect(text).toContain('Passwords were moved out of the tests. Set these environment variables (CI secrets): TEST_PASSWORD');
  const saved = readFileSync(path.join(DIR, 'sign-in.json'), 'utf8');
  expect(saved).not.toContain('hunter2');
  expect(JSON.parse(saved).actions[1]).toMatchObject({ secretVariable: 'TEST_PASSWORD' });

  // warnings fail only past --max-warnings
  writeFileSync(path.join(DIR, 'sign-in.json'), JSON.stringify(tc('No checks', [step({ type: 'click', target: target(sel('role', 'button')) })])));
  expect(await cli(['lint', DIR])).toBe(0);
  expect(await cli(['lint', DIR, '--max-warnings', '0'])).toBe(1);
  expect(await cli(['lint', DIR, '--format', 'xml'])).toBe(2);
});

test('studio: API fix moves the password into the vault and the doctor tab fixes a fixed wait', async ({ page }) => {
  test.setTimeout(90_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const ctx = await bootServer('lint');
  try {
    const api = `http://localhost:${ctx.server.port}/api`;
    const login = `${ctx.base}/login.html`;
    const created = await (await fetch(`${api}/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...tc('Log in', [
      step({ type: 'navigate', url: login }, login),
      step({ type: 'fill', target: { tagName: 'INPUT', accessibleName: 'Username', selectors: [sel('label', 'Username')] }, value: 'test-user' }, login),
      step({ type: 'fill', target: { tagName: 'INPUT', inputType: 'password', accessibleName: 'Password', selectors: [sel('label', 'Password')] }, value: 's3cret!' }, login),
      step({ type: 'click', target: { tagName: 'BUTTON', role: 'button', accessibleName: 'Login', selectors: [sel('role', 'button', { options: { name: 'Login' } })] } }, login),
      step({ type: 'wait', wait: 'timeout', ms: 1500 }, login),
      step({ type: 'assert', target: { tagName: 'H1', role: 'heading', accessibleName: 'Dashboard', selectors: [sel('role', 'heading', { options: { name: 'Dashboard' } })] }, assertion: { kind: 'visible' } }, login),
    ]), projectId: undefined }) })).json() as TestCase;

    const lint = await (await fetch(`${api}/tests/${created.id}/lint`)).json();
    expect(lint.findings.map((f: { rule: string }) => f.rule)).toEqual(['plaintext-secret', 'fixed-wait']);
    const fixed = await (await fetch(`${api}/tests/${created.id}/lint/fix`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [lint.findings[0].id] }) })).json();
    expect(fixed).toMatchObject({ applied: ['plaintext-secret:' + created.actions[2].id], secrets: ['TEST_PASSWORD'], score: 92 });
    expect(JSON.stringify(await (await fetch(`${api}/tests/${created.id}`)).json())).not.toContain('s3cret!');
    const ws = await (await fetch(`${api}/lint?workspaceId=${created.projectId}`)).json();
    expect(ws.tests).toEqual([expect.objectContaining({ testId: created.id, score: 92, warnings: 1 })]);

    await page.setViewportSize({ width: 1500, height: 950 });
    await page.goto(`http://localhost:${ctx.server.port}/`);
    await page.getByTestId('test-select').selectOption(created.id);
    await expect(page.getByTestId('tab-doctor')).toContainText('92');
    await page.getByTestId('tab-doctor').click();
    await expect(page.getByTestId('doctor-finding')).toHaveCount(1);
    await expect(page.getByTestId('doctor-finding')).toContainText('Step 5 waits a fixed 1500 ms');
    await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/test-doctor.png') });
    await page.getByTestId('doctor-fix').click();
    await expect(page.getByTestId('doctor-score')).toHaveText('100');
    await expect(page.getByText('Nothing to improve. Nice.')).toBeVisible();

    // The password now comes from the vault, and the fixed test still passes.
    await page.getByTestId('run').click();
    await expect(page.getByTestId('results').getByText('running…')).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId('results').getByText('passed', { exact: true }).first()).toBeVisible();
    const saved = await (await fetch(`${api}/tests/${created.id}`)).json() as TestCase;
    expect(saved.actions[4]).toMatchObject({ wait: 'elementVisible', target: { accessibleName: 'Dashboard' } });
  } finally {
    await ctx.server.close();
  }
});
