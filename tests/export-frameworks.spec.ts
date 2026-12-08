/**
 * Exports to other frameworks (Selenium in Java / Python / JavaScript / C#,
 * WebdriverIO, Cypress, Playwright for Python / Java / .NET).
 *
 * 1. The CSS/XPath translation of recorded locators finds the same element as
 *    the recorded locator, checked in a real browser on the fixture pages.
 * 2. Every format generates for every step type, and the output parses.
 * 3. Real recordings are exported and run with the real frameworks.
 *    Selenium (Python) runs wherever python3 has selenium + pytest and a
 *    chromedriver is found; the rest run when HEALWRIGHT_EXPORT_E2E=1 (the
 *    "Exported code" CI job), which installs each framework.
 */
import { test, expect, type Page } from '@playwright/test';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';
import { closeBrowser } from '../src/recorder/browser.js';
import { buildLocator } from '../src/selectors/locator.js';
import { toWebDriverLocator, pickWebDriverLocator, xpathLit } from '../src/codegen/webdriver-locators.js';
import { EXPORT_FORMATS, EXPORT_TARGETS, exportTarget, exportTest, testPathInProject } from '../src/codegen/export/index.js';
import { parseKey } from '../src/codegen/export/common.js';
import type { Action, ElementTarget, SelectorCandidate, TestCase } from '../src/model/actions.js';
import { bootServer, pickAssert, record, settle, toTest, TMP, ROOT, type Server } from './helpers.js';

let ctx: { server: Server; dataDir: string; base: string };
test.beforeAll(async () => { ctx = await bootServer('export-frameworks'); });
test.afterAll(async () => { await ctx.server.close(); await closeBrowser(); });

// ------------------------------------------------------------------ 1. locator translation
const C = (strategy: SelectorCandidate['strategy'], value: string, options?: SelectorCandidate['options'], parent?: SelectorCandidate): SelectorCandidate => ({ strategy, value, options, parent, score: 80 });

const CASES: Array<{ page: string; sel: SelectorCandidate }> = [
  { page: 'login.html', sel: C('role', 'button', { name: 'Login' }) },
  { page: 'login.html', sel: C('role', 'button', { name: 'Login', exact: true }) },
  { page: 'login.html', sel: C('label', 'Username') },
  { page: 'login.html', sel: C('label', 'Password', { exact: true }) },
  { page: 'login.html', sel: C('role', 'textbox', { name: 'Username' }) },
  { page: 'login.html', sel: C('role', 'checkbox', { name: 'Remember me' }) },
  { page: 'login.html', sel: C('role', 'heading', { name: 'Sign in' }) },
  { page: 'login.html', sel: C('text', 'Sign in', { exact: true }) },
  { page: 'login.html', sel: C('role', 'alert') },
  { page: 'form.html', sel: C('placeholder', 'you@example.com') },
  { page: 'form.html', sel: C('placeholder', 'you@example', {}) },
  { page: 'form.html', sel: C('label', 'Country') },
  { page: 'form.html', sel: C('role', 'combobox', { name: 'Country' }) },
  { page: 'form.html', sel: C('role', 'radio', { name: 'Pro' }) },
  { page: 'form.html', sel: C('role', 'radio', {}, undefined) },
  { page: 'form.html', sel: { ...C('role', 'radio', { nth: 1 }) } },
  { page: 'form.html', sel: C('role', 'checkbox', { name: 'I accept the terms' }) },
  { page: 'form.html', sel: C('label', 'Bio') },
  { page: 'form.html', sel: C('testid', 'summary') },
  { page: 'form.html', sel: C('role', 'button', { name: 'Create account' }) },
  { page: 'form.html', sel: C('text', 'Send me news') },
  { page: 'form.html', sel: C('role', 'radio', { name: 'Free' }, C('css', 'fieldset')) },
  { page: 'form.html', sel: C('css', 'label', { hasText: 'Pro' }) },
  { page: 'form.html', sel: C('role', 'option', { name: 'India' }) },
  { page: 'form.html', sel: C('css', '#terms') },
  { page: 'form.html', sel: C('xpath', '//textarea') },
  { page: 'dashboard.html', sel: C('role', 'link', { name: 'Search' }) },
  { page: 'dashboard.html', sel: C('role', 'navigation') },
  { page: 'dashboard.html', sel: C('role', 'link', {}, C('role', 'navigation')) },
  { page: 'popup.html', sel: C('role', 'link', { name: 'Open help center' }) },
  { page: 'iframe.html', sel: C('title', 'Payment form', { exact: true }) },
];

async function sameElement(page: Page, sel: SelectorCandidate) {
  const wd = toWebDriverLocator(sel);
  expect(wd, `no WebDriver locator for ${JSON.stringify(sel)}`).toBeTruthy();
  const expected = buildLocator(page, sel);
  // A recorded locator that matches several elements has no single answer: the translation must then match the same set.
  const n = await expected.count();
  const found = await page.evaluate(({ using, value, index }) => {
    const list: Element[] = [];
    if (using === 'xpath') {
      const r = document.evaluate(value, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < r.snapshotLength; i++) list.push(r.snapshotItem(i) as Element);
    } else list.push(...document.querySelectorAll(value));
    (window as unknown as { __hw: Element[] }).__hw = index !== undefined ? list.slice(index, index + 1) : list;
    return (window as unknown as { __hw: Element[] }).__hw.length;
  }, { using: wd!.using, value: wd!.value, index: wd!.index });
  expect(found, `${wd!.value} matched ${found}, the recorded locator ${n}`).toBe(n);
  for (let i = 0; i < n; i++) {
    const same = await expected.nth(i).evaluate((el, i) => (window as unknown as { __hw: Element[] }).__hw[i] === el, i);
    expect(same, `${wd!.value} [${i}] is another element than the recorded locator`).toBe(true);
  }
}

test('CSS/XPath translations find the same elements as the recorded locators', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    for (const c of CASES) {
      await page.goto(`${ctx.base}/${c.page}`);
      await test.step(`${c.page} ${JSON.stringify(c.sel)}`, () => sameElement(page, c.sel));
    }
  } finally { await browser.close(); }
});

test('locator picking prefers exact translations, but not weak structural paths', () => {
  const t: ElementTarget = { tagName: 'BUTTON', selectors: [
    { strategy: 'role', value: 'button', options: { name: 'Save' }, score: 90 },
    { strategy: 'testid', value: 'save', score: 85 },
  ] };
  expect(pickWebDriverLocator(t)!.primary).toMatchObject({ using: 'css selector', value: '[data-testid="save"]' });
  const weak: ElementTarget = { tagName: 'BUTTON', selectors: [
    { strategy: 'role', value: 'button', options: { name: 'Save' }, score: 90 },
    { strategy: 'xpath', value: '/html/body/div[3]/button', score: 10 },
  ] };
  expect(pickWebDriverLocator(weak)!.primary.strategy).toBe('role');
  expect(pickWebDriverLocator({ tagName: 'X', selectors: [{ strategy: 'accessibilityId', value: 'a', score: 90 }] })).toBeNull();
  expect(xpathLit(`it's "quoted"`)).toBe(`concat('it', "'", 's "quoted"')`);
  expect(parseKey('Control+Shift+K')).toEqual({ key: 'K', modifiers: ['Control', 'Shift'] });
  expect(parseKey('ControlOrMeta+a')).toEqual({ key: 'a', modifiers: ['Control'] });
  expect(parseKey('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
});

// ------------------------------------------------------------------ 2. every format, every step type
const t = (sel: SelectorCandidate, extra: Partial<ElementTarget> = {}): ElementTarget => ({ tagName: 'BUTTON', selectors: [sel], ...extra });
const step = (type: string, extra: object = {}) => ({ id: `s-${type}-${Math.random().toString(36).slice(2, 8)}`, type, timestamp: 0, pageAlias: 'page', metadata: { url: 'https://example.com' }, ...extra }) as unknown as Action;
const login = t({ strategy: 'role', value: 'button', options: { name: 'Login' }, score: 90 });
const EVERY: Action[] = [
  step('navigate', { url: 'https://example.com/login?q="x"&y=\'z\'' }),
  step('fill', { target: t({ strategy: 'label', value: 'Username', score: 86 }, { tagName: 'INPUT' }), value: 'Hi ${user}, it\'s "me" \\ {curly} $5' }),
  step('fill', { target: t({ strategy: 'label', value: 'Password', score: 86 }), value: '', secretVariable: 'TEST_PASSWORD' }),
  step('click', { target: login, modifiers: ['Shift'] }),
  step('dblclick', { target: login }),
  step('rightClick', { target: login }),
  step('hover', { target: t({ strategy: 'text', value: 'Menu', options: { exact: true }, score: 70 }) }),
  step('clear', { target: t({ strategy: 'placeholder', value: 'Search', score: 80 }) }),
  step('press', { key: 'Control+a' }),
  step('press', { key: 'Enter', target: t({ strategy: 'placeholder', value: 'Search', score: 80 }) }),
  step('press', { key: 'Tab' }),
  step('select', { target: t({ strategy: 'testid', value: 'country', score: 100 }), values: ['in'] }),
  step('select', { target: t({ strategy: 'testid', value: 'tags', score: 100 }), values: ['a', 'b'] }),
  step('check', { target: t({ strategy: 'css', value: '#terms', score: 68 }) }),
  step('uncheck', { target: t({ strategy: 'xpath', value: '//input[@name="news"]', score: 60 }) }),
  step('setInputFiles', { target: t({ strategy: 'label', value: 'CV', score: 86 }), files: ['cv.pdf'], filePaths: ['/tmp/cv.pdf'] }),
  step('scroll', { x: 0, y: 500 }),
  step('scroll', { x: 0, y: 100, target: t({ strategy: 'css', value: '.list', score: 60 }) }),
  step('dragTo', { target: t({ strategy: 'text', value: 'Card', score: 70 }), destination: t({ strategy: 'role', value: 'region', options: { name: 'Done' }, score: 90 }) }),
  step('wait', { wait: 'timeout', ms: 250 }),
  step('wait', { wait: 'loadState', loadState: 'load' }),
  step('wait', { wait: 'url', urlPattern: 'dash(board)?' }),
  step('wait', { wait: 'elementVisible', target: login }),
  step('wait', { wait: 'elementHidden', target: login }),
  ...(['url', 'title'] as const).flatMap((kind) => [step('assert', { assertion: { kind, expected: 'dash' } }), step('assert', { assertion: { kind, expected: 'dash.*', regex: true } })]),
  ...(['visible', 'hidden', 'enabled', 'disabled', 'checked'] as const).map((kind) => step('assert', { target: login, assertion: { kind } })),
  step('assert', { target: login, assertion: { kind: 'visible', negate: true } }),
  ...(['containsText', 'hasText', 'value'] as const).flatMap((kind) => [step('assert', { target: login, assertion: { kind, expected: 'It\'s "${user}"' } }), step('assert', { target: login, assertion: { kind, expected: '^x\\d+$', regex: true, negate: true } })]),
  step('assert', { target: login, assertion: { kind: 'attribute', attribute: 'type', expected: 'submit' } }),
  step('assert', { target: t({ strategy: 'role', value: 'listitem', score: 90 }), assertion: { kind: 'count', expected: '3' } }),
  step('click', { target: t({ strategy: 'role', value: 'button', options: { name: 'Pay' }, score: 90 }, { framePath: [{ selectors: [{ strategy: 'css', value: 'iframe[name="pay"]', score: 60 }] }] }), signals: { popup: 'page1', dialog: { type: 'confirm', message: 'Sure?', response: 'accept' } } }),
  { ...step('click', { target: t({ strategy: 'role', value: 'button', options: { name: 'Add' }, score: 70, parent: { strategy: 'role', value: 'listitem', options: { hasText: 'Blue shoe' }, score: 75 } }) }), pageAlias: 'page1' } as Action,
  { ...step('switchTab'), pageAlias: 'page' } as Action,
  step('click', { target: login, signals: { dialog: { type: 'prompt', message: 'Name?', response: 'accept', promptText: 'Ada' } } }),
  step('click', { target: login, signals: { dialog: { type: 'confirm', message: 'Sure?', response: 'dismiss' } } }),
  { ...step('closeTab'), pageAlias: 'page1' } as Action,
  step('goBack'), step('goForward'), step('reload'),
  step('snapshot', { name: 'Home page' }),
  step('swipe', { direction: 'left', distance: 200 }),
  step('api', { request: { method: 'GET', url: 'https://example.com/api' }, asserts: [] }),
  { ...step('click', { target: login }), always: true } as Action,
  { ...step('click', { target: login }), disabled: true } as Action,
];
const everything: TestCase = { ...toTest('Every step: "quotes" & it\'s', EVERY, { user: 'ada' }) };

/** Parses the output with the language's own parser where one is installed here. */
function syntaxCheck(format: string, file: string): string | null {
  const ext = path.extname(file);
  const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
  if (ext === '.py' && has('python3', ['--version'])) {
    const r = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1]).read())', file], { encoding: 'utf8' });
    return r.status === 0 ? 'python' : r.stderr;
  }
  if (ext === '.mjs' || ext === '.js') {
    const mjs = file.replace(/\.js$/, '.check.mjs');
    if (mjs !== file) writeFileSync(mjs, readFileSync(file, 'utf8'));
    const r = spawnSync(process.execPath, ['--check', mjs], { encoding: 'utf8' });
    return r.status === 0 ? 'node' : r.stderr;
  }
  if (ext === '.java' && has('javac', ['-version'])) {
    // Syntax only: javac without the libraries reports missing packages, but never "expected" / "illegal" parse errors.
    const r = spawnSync('javac', ['-proc:none', '-d', path.join(path.dirname(file), 'classes'), file], { encoding: 'utf8' });
    const parseErrors = (r.stderr ?? '').split('\n').filter((l) => /error: (?!package |cannot find symbol|static import only)/.test(l) && !/does not exist/.test(l));
    return parseErrors.length ? parseErrors.join('\n') : 'javac';
  }
  void format;
  return null;
}

test('every format exports every step type, and the code parses', () => {
  const dir = path.join(TMP, 'export-every');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const checked: string[] = [];
  for (const format of EXPORT_FORMATS) {
    const out = exportTest(everything, format);
    expect(out.code, format).not.toMatch(/undefined|\[object Object\]|NaN/);
    expect(out.code, format).toContain('ada'); // test variable default
    expect(out.code, format).toContain('TEST_PASSWORD'); // secret from the environment, never a value
    if (format !== 'playwright-ts') {
      expect(out.warnings.join('\n'), format).toMatch(/API steps are not exported/);
      expect(out.code, format).toMatch(/Not exported/);
    }
    const sub = path.join(dir, format);
    mkdirSync(sub, { recursive: true });
    const file = path.join(sub, out.fileName);
    writeFileSync(file, out.code);
    const r = syntaxCheck(format, file);
    if (r && !['python', 'node', 'javac'].includes(r)) throw new Error(`${format} does not parse:\n${r}\n\n${out.code}`);
    if (r) checked.push(`${format}:${r}`);
  }
  expect(checked.length).toBeGreaterThanOrEqual(5); // node always; python3 / javac where installed
  // Spot checks of what each framework gets.
  const code = (f: string) => exportTest(everything, f).code;
  expect(code('selenium-python')).toContain('find(driver, By.CSS_SELECTOR, "[data-testid=\\"country\\"]")');
  expect(code('selenium-python')).toContain('os.environ.get("TEST_USER", "ada")');
  expect(code('selenium-python')).toContain('ActionChains(driver).key_down(Keys.CONTROL).send_keys("a").key_up(Keys.CONTROL).perform()');
  expect(code('selenium-java')).toContain('new Actions(driver).keyDown(Keys.CONTROL).sendKeys("a").keyUp(Keys.CONTROL).perform();');
  expect(code('selenium-java')).toContain('class EveryStepQuotesItSTest {');
  expect(code('selenium-js')).toContain("await driver.switchTo().frame(await find(driver, By.css('iframe[name=\"pay\"]')));");
  expect(code('selenium-csharp')).toContain('d.SwitchTo().Alert()');
  expect(code('webdriverio')).toContain("await browser.keys([Key.Ctrl, 'a']);");
  expect(code('cypress')).toContain(".select('in');");
  expect(code('cypress')).toContain('Cypress cannot press Tab');
  expect(code('playwright-python')).toContain('page.get_by_role("button", name="Login").click(modifiers=["Shift"])');
  expect(code('playwright-python')).toContain('page.once("dialog", lambda dialog: dialog.accept("Ada"))');
  expect(code('playwright-java')).toContain('page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("Login"))');
  expect(code('playwright-java')).toContain('.getByRole(AriaRole.BUTTON, new FrameLocator.GetByRoleOptions().setName("Pay"))');
  expect(code('playwright-csharp')).toContain('await Page.GetByRole(AriaRole.Button, new() { Name = "Login" }).ClickAsync(new() { Modifiers = new[] { KeyboardModifier.Shift } });');
  expect(code('playwright-csharp')).toContain('AriaRole.Listitem');
});

test('a value can never break out of its string literal', () => {
  const nasty = ['"); os.system("x"); ("', "'); require('x'); ('", '\n}); evil(); ({', ' ', '*/ evil /*', '` ${process.exit()} `', '\\"; Runtime.exec("x"); "'];
  for (const n of nasty) {
    const tc = toTest('n', [step('navigate', { url: n }), step('fill', { target: t({ strategy: 'css', value: n, score: 50 }), value: n }), step('assert', { target: t({ strategy: 'text', value: n, score: 50 }), assertion: { kind: 'hasText', expected: n } })]);
    for (const format of ['selenium-python', 'selenium-js', 'webdriverio', 'cypress', 'playwright-python'] as const) {
      const dir = path.join(TMP, 'export-nasty', format);
      mkdirSync(dir, { recursive: true });
      const out = exportTest(tc, format);
      const file = path.join(dir, out.fileName);
      writeFileSync(file, out.code);
      const r = syntaxCheck(format, file);
      if (r && !['python', 'node'].includes(r)) throw new Error(`${format} broke on ${JSON.stringify(n)}:\n${r}`);
    }
  }
});

test('studio API: export formats list, live code in any format, download with ?format=', async () => {
  const api = `http://localhost:${ctx.server.port}/api`;
  const formats = await (await fetch(`${api}/export-formats`)).json() as Array<{ id: string; version: string }>;
  expect(formats.map((f) => f.id)).toEqual([...EXPORT_FORMATS]);
  const r = await (await fetch(`${api}/codegen`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ test: everything, format: 'selenium-python' }) })).json() as { code: string; editorLanguage: string; fileName: string; warnings: string[] };
  expect(r.editorLanguage).toBe('python');
  expect(r.fileName).toBe('test_every_step_quotes_it_s.py');
  expect(r.code).toContain('def test_every_step_quotes_it_s(driver):');
  expect(r.warnings.length).toBeGreaterThan(0);
  const bad = await fetch(`${api}/codegen`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ test: everything, format: 'nope' }) });
  expect(bad.status).toBe(400);
  const saved = await (await fetch(`${api}/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Saved one', actions: EVERY.slice(0, 4), variables: { user: 'ada' } }) })).json() as TestCase;
  const dl = await fetch(`${api}/tests/${saved.id}/export?format=selenium-java`);
  expect(dl.status).toBe(200);
  expect(dl.headers.get('content-disposition')).toContain('SavedOneTest.java');
  expect(await dl.text()).toContain('class SavedOneTest');
  expect((await fetch(`${api}/tests/${saved.id}/export?format=nope`)).status).toBe(400);
});

test('CLI: healwright export --format writes tests plus a project file pinned to --framework-version', async () => {
  const dir = path.join(TMP, 'export-cli');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'in'), { recursive: true });
  writeFileSync(path.join(dir, 'in', 'a.json'), JSON.stringify({ ...everything, id: 'a', name: 'Checkout flow' }));
  writeFileSync(path.join(dir, 'in', 'b.json'), JSON.stringify({ ...everything, id: 'b', name: 'Checkout flow' }));
  const cli = (args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'bin/healwright.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
  let r = cli(['export', 'in', '--out', 'java', '--format', 'selenium-java', '--framework-version', '4.21.0']);
  expect(r.status, r.stderr).toBe(0);
  expect(existsSync(path.join(dir, 'java/tests/CheckoutFlowTest.java'))).toBe(true);
  expect(existsSync(path.join(dir, 'java/tests/CheckoutFlowTest2.java'))).toBe(true);
  const pom = readFileSync(path.join(dir, 'java/pom.xml'), 'utf8');
  expect(pom).toContain('<artifactId>selenium-java</artifactId>\n      <version>4.21.0</version>');
  expect(r.stderr).toContain('API steps are not exported');
  // A second export keeps the team's own project file.
  r = cli(['export', 'in', '--out', 'java', '--format', 'selenium-java']);
  expect(r.stdout).toContain('Kept the existing pom.xml');
  r = cli(['export', 'in', '--out', 'x', '--format', 'selenium-java', '--framework-version', '4.21; rm -rf /']);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('is not a version number');
  r = cli(['export', 'in', '--out', 'x', '--format', 'robot']);
  expect(r.status).toBe(2);
  r = cli(['export', '--list-formats']);
  expect(r.stdout).toContain('selenium-csharp');
  r = cli(['export', 'in', '--out', 'py', '--format', 'selenium-python']);
  expect(readFileSync(path.join(dir, 'py/requirements.txt'), 'utf8')).toContain(`selenium==${exportTarget('selenium-python')!.defaultVersion}`);
});

// ------------------------------------------------------------------ 3. real recordings, real frameworks
const recorded: TestCase[] = [];

async function recordFlows() {
  if (recorded.length) return recorded;
  const login = await record(ctx.dataDir, async (page, s) => {
    await s.navigate(`${ctx.base}/login.html`);
    await page.getByLabel('Username').click(); await page.keyboard.type('test-user');
    await page.getByLabel('Password').click(); await page.keyboard.type('s3cret!');
    await page.getByRole('button', { name: 'Login' }).click();
    await page.waitForURL(/dashboard/);
    await settle(s);
    await pickAssert(s, page.getByRole('heading', { name: 'Dashboard' }), { kind: 'visible' });
  });
  const loginTest = toTest('Login flow', login.actions);
  loginTest.actions.push({ id: 'url-check', type: 'assert', assertion: { kind: 'url', expected: 'dashboard\\.html$', regex: true }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
  recorded.push(loginTest);

  const form = await record(ctx.dataDir, async (page, s) => {
    await s.navigate(`${ctx.base}/form.html`);
    await page.getByLabel('Full name').click(); await page.keyboard.type('Ada Lovelace');
    const opened = new Promise<{ target: ElementTarget; pageAlias: string }>((r) => s.once('selectOpen', r));
    await page.getByLabel('Country').click();
    const so = await opened;
    await s.chooseOption(so.target, ['in'], so.pageAlias);
    await page.getByText('Pro', { exact: true }).click();
    await page.getByLabel('I accept the terms').click();
    await page.getByText('Send me news').click();
    await page.getByRole('button', { name: 'Create account' }).click();
    await settle(s);
    await pickAssert(s, page.getByTestId('summary'), { kind: 'containsText', expected: '"country":"in","plan":"pro","terms":"on"' });
  });
  const formTest = toTest('Registration form', form.actions, { name: 'Ada Lovelace' });
  const fill = formTest.actions.find((a) => a.type === 'fill') as Extract<Action, { type: 'fill' }>;
  fill.value = '${name}'; // a test variable: exported code reads TEST_NAME, with this default
  formTest.actions.push({ id: 'name-check', type: 'assert', target: formTest.actions[formTest.actions.length - 1].target, assertion: { kind: 'containsText', expected: '"fullName":"${name}"' }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
  recorded.push(formTest);

  const popup = await record(ctx.dataDir, async (page, s) => {
    await s.navigate(`${ctx.base}/popup.html`);
    const popupP = page.context().waitForEvent('page');
    await page.getByRole('link', { name: 'Open help center' }).click();
    const p = await popupP;
    await p.waitForLoadState();
    await settle(s);
    await p.getByRole('button', { name: 'Was this helpful?' }).click();
    await settle(s);
    await pickAssert(s, p.getByRole('button'), { kind: 'hasText', expected: 'Thanks for your feedback' });
  });
  recorded.push(toTest('Help popup', popup.actions));

  const frame = await record(ctx.dataDir, async (page, s) => {
    await s.navigate(`${ctx.base}/iframe.html`);
    const f = page.frameLocator('iframe[name="payment"]');
    await f.getByLabel('Card holder').click(); await page.keyboard.type('Grace Hopper');
    await f.getByRole('button', { name: 'Pay now' }).click();
    await settle(s);
    await pickAssert(s, f.getByRole('status'), { kind: 'hasText', expected: 'Paid by Grace Hopper' });
  });
  recorded.push(toTest('Card payment in a frame', frame.actions));
  return recorded;
}

const E2E = process.env.HEALWRIGHT_EXPORT_E2E === '1';
const which = (cmd: string) => { const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : undefined; };
const chromedriverBin = () => process.env.CHROMEDRIVER ?? (process.env.CHROMEWEBDRIVER && existsSync(path.join(process.env.CHROMEWEBDRIVER, 'chromedriver')) ? path.join(process.env.CHROMEWEBDRIVER, 'chromedriver') : which('chromedriver'));
const chromeBin = () => process.env.CHROME_BIN ?? chromium.executablePath();
const CHROME_ARGS = '--no-sandbox --disable-dev-shm-usage --window-size=1280,900';

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
}

async function startChromedriver(): Promise<{ url: string; port: number; proc: ChildProcess }> {
  const bin = chromedriverBin();
  if (!bin) throw new Error('no chromedriver');
  const port = await freePort();
  // --disable-build-check: the driver may be a few versions off the Chromium build used here.
  const proc = spawn(bin, [`--port=${port}`, '--disable-build-check'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/status`); if (r.ok) return { url: `http://127.0.0.1:${port}`, port, proc }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('chromedriver did not start');
}

/** Writes the recorded tests as a project in `format`, returns its folder. */
async function writeProject(format: string): Promise<string> {
  const target = exportTarget(format)!;
  const dir = path.join(TMP, 'export-e2e', format);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const tc of await recordFlows()) {
    const out = exportTest(tc, format);
    const file = path.join(dir, testPathInProject(target, out.fileName));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, out.code);
  }
  for (const [name, content] of Object.entries(target.projectFiles(target.defaultVersion))) writeFileSync(path.join(dir, name), content);
  return dir;
}

/** Runs a command without blocking this process (the fixture site is served from here). */
async function run(cmd: string, args: string[], cwd: string, env: Record<string, string>, timeout = 300_000): Promise<string> {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, TEST_PASSWORD: 's3cret!', CHROME_BIN: chromeBin(), CHROME_ARGS, ...env } });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => p.kill('SIGKILL'), timeout);
  const code = await new Promise<number | null>((r) => p.on('close', r));
  clearTimeout(timer);
  expect(code, `${cmd} ${args.join(' ')} failed:\n${out.slice(-12000)}`).toBe(0);
  return out;
}

const pythonSelenium = spawnSync('python3', ['-c', 'import selenium, pytest'], { stdio: 'ignore' }).status === 0;

test.describe('exported recordings pass in the real frameworks', () => {
  test.describe.configure({ timeout: 600_000 });
  let driver: Awaited<ReturnType<typeof startChromedriver>> | undefined;
  test.beforeAll(async () => { if (E2E && chromedriverBin()) driver = await startChromedriver(); });
  test.afterAll(() => { driver?.proc.kill(); });

  test('Selenium · Python', async () => {
    test.skip(!E2E || !pythonSelenium || !chromedriverBin(), 'HEALWRIGHT_EXPORT_E2E=1, python3 with selenium + pytest, and chromedriver');
    const dir = await writeProject('selenium-python');
    const out = await run('python3', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', '.'], dir, { SELENIUM_REMOTE_URL: driver!.url });
    expect(out).toMatch(/4 passed/);
  });

  test('Selenium · JavaScript', async () => {
    test.skip(!E2E || !chromedriverBin(), 'HEALWRIGHT_EXPORT_E2E=1 and chromedriver');
    const dir = await writeProject('selenium-js');
    await run('npm', ['install', '--no-audit', '--no-fund', '--silent'], dir, {});
    const out = await run(process.execPath, ['--test', '--test-concurrency=1', ...(await recordFlows()).map((tc) => exportTest(tc, 'selenium-js').fileName)], dir, { SELENIUM_REMOTE_URL: driver!.url });
    expect(out).toMatch(/# pass 4/);
  });

  test('Selenium · Java', async () => {
    test.skip(!E2E || !chromedriverBin() || !which('mvn'), 'HEALWRIGHT_EXPORT_E2E=1, chromedriver and Maven');
    const dir = await writeProject('selenium-java');
    const out = await run('mvn', ['-q', '-B', 'test'], dir, { SELENIUM_REMOTE_URL: driver!.url });
    expect(out).not.toMatch(/FAIL/);
  });

  test('Selenium · C#', async () => {
    test.skip(!E2E || !chromedriverBin() || !which('dotnet'), 'HEALWRIGHT_EXPORT_E2E=1, chromedriver and the .NET SDK');
    const dir = await writeProject('selenium-csharp');
    const out = await run('dotnet', ['test', '--nologo'], dir, { SELENIUM_REMOTE_URL: driver!.url });
    expect(out).toMatch(/Passed!|total: 4/i);
  });

  test('WebdriverIO', async () => {
    test.skip(!E2E || !chromedriverBin(), 'HEALWRIGHT_EXPORT_E2E=1 and chromedriver');
    const dir = await writeProject('webdriverio');
    await run('npm', ['install', '--no-audit', '--no-fund', '--silent'], dir, {});
    const out = await run('npx', ['wdio', 'run', 'wdio.conf.js'], dir, { CHROMEDRIVER_PORT: String(driver!.port) });
    expect(out).toMatch(/4 passed/);
  });

  test('Cypress', async () => {
    test.skip(!E2E || !process.env.CYPRESS_E2E, 'HEALWRIGHT_EXPORT_E2E=1 and CYPRESS_E2E=1 (downloads the Cypress app)');
    const dir = await writeProject('cypress');
    await run('npm', ['install', '--no-audit', '--no-fund', '--silent'], dir, {});
    // The iframe test is exported as "not supported" (comments only), so it trivially passes; the rest run for real.
    const out = await run('npx', ['cypress', 'run', '--browser', 'chrome'], dir, { CYPRESS_TEST_PASSWORD: 's3cret!' }, 600_000);
    expect(out).toMatch(/All specs passed/);
  });

  test('Playwright · Python', async () => {
    test.skip(!E2E || spawnSync('python3', ['-c', 'import pytest_playwright'], { stdio: 'ignore' }).status !== 0, 'HEALWRIGHT_EXPORT_E2E=1 and pytest-playwright');
    const dir = await writeProject('playwright-python');
    const out = await run('python3', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', '.'], dir, {});
    expect(out).toMatch(/4 passed/);
  });

  test('Playwright · Java', async () => {
    test.skip(!E2E || !which('mvn'), 'HEALWRIGHT_EXPORT_E2E=1 and Maven');
    const dir = await writeProject('playwright-java');
    await run('mvn', ['-q', '-B', 'test'], dir, {});
  });

  test('Playwright · C#', async () => {
    test.skip(!E2E || !which('dotnet') || !which('pwsh'), 'HEALWRIGHT_EXPORT_E2E=1, the .NET SDK and PowerShell');
    const dir = await writeProject('playwright-csharp');
    await run('dotnet', ['build', '--nologo', '-v', 'q'], dir, {});
    await run('pwsh', ['bin/Debug/net8.0/playwright.ps1', 'install', 'chromium'], dir, {});
    const out = await run('dotnet', ['test', '--nologo', '--no-build'], dir, {});
    expect(out).toMatch(/Passed!|total: 4/i);
  });
});

void execFileSync; void EXPORT_TARGETS;
