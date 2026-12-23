/**
 * The WebDriver replay engine: recorded web tests replayed over W3C WebDriver
 * (a grid, a Selenium Grid, a device cloud, or a bare chromedriver).
 *
 * 1. Capabilities, the server allow-list and the studio's checks (no browser needed).
 * 2. Real recordings replayed on a real chromedriver: forms, selects, radios,
 *    secrets, variables, popups, iframes, shadow DOM, keyboard, right/double
 *    click, confirm dialogs, modal <dialog>s, healing onto a fallback locator.
 * 3. The CLI (`healwright run --webdriver`) and the studio API.
 *
 * Parts 2 and 3 need a chromedriver: CHROMEDRIVER, $CHROMEWEBDRIVER (GitHub
 * runners) or one on the PATH. It drives Playwright's Chromium build.
 */
import { test, expect } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';
import { closeBrowser } from '../src/recorder/browser.js';
import { createEngine } from '../src/replay/engines.js';
import { allowedWebDriverUrls, browserFamily, checkStudioWebDriverTarget, resolveWebDriverUrl, webDriverCapabilities } from '../src/replay/webdriverTarget.js';
import type { Action, ElementTarget, ExecutionOptions, TestCase } from '../src/model/actions.js';
import type { SecretVault } from '../src/recorder/secrets.js';
import { bootServer, pickAssert, record, settle, toTest, TMP, ROOT, type Server } from './helpers.js';

// ------------------------------------------------------------------ 1. no browser needed
test('capabilities: browser, version, platform, headless args merged into the vendor options', () => {
  const caps = webDriverCapabilities({ name: 'Login' }, { browserName: 'chrome', browserVersion: '147', platformName: 'linux', capabilities: { 'goog:chromeOptions': { args: ['--no-sandbox'] }, acceptInsecureCerts: true } });
  expect(caps).toMatchObject({ browserName: 'chrome', browserVersion: '147', platformName: 'linux', unhandledPromptBehavior: 'ignore', acceptInsecureCerts: true, 'healwright:options': { name: 'Login' } });
  expect((caps['goog:chromeOptions'] as { args: string[] }).args).toEqual(['--no-sandbox', '--headless=new']);
  expect(webDriverCapabilities({ name: 'x' }, { browserName: 'firefox' })['moz:firefoxOptions']).toEqual({ args: ['-headless'] });
  expect(webDriverCapabilities({ name: 'x' }, { browserName: 'MicrosoftEdge' }, { headless: false })['ms:edgeOptions']).toBeUndefined();
  expect(webDriverCapabilities({ name: 'x' }, { browserName: 'safari' })).not.toHaveProperty('safari:options');
  // A headless flag the caller already set is kept as is.
  expect((webDriverCapabilities({ name: 'x' }, { capabilities: { 'goog:chromeOptions': { args: ['--headless'] } } })['goog:chromeOptions'] as { args: string[] }).args).toEqual(['--headless']);
  expect(browserFamily('MicrosoftEdge')).toBe('chromium');
  expect(browserFamily('firefox')).toBe('firefox');
  expect(browserFamily('Safari')).toBe('webkit');
});

test('servers: only allowed ones, picked by credential-free URL; credentials stay in the allowed entry', () => {
  const env = { WEBDRIVER_URL: 'http://127.0.0.1:4444/wd/hub', WEBDRIVER_ALLOWED_URLS: 'https://user:key@grid.example.com/wd/hub, http://10.0.0.5:9515' };
  const allowed = allowedWebDriverUrls(env);
  expect(allowed).toHaveLength(3);
  expect(resolveWebDriverUrl(undefined, allowed)).toBe('http://127.0.0.1:4444/wd/hub');
  expect(resolveWebDriverUrl('https://grid.example.com/wd/hub/', allowed)).toBe('https://user:key@grid.example.com/wd/hub');
  expect(() => resolveWebDriverUrl('http://169.254.169.254/latest', allowed)).toThrow(/not allowed here.*WEBDRIVER_ALLOWED_URLS/);
  expect(() => resolveWebDriverUrl('file:///etc/passwd', allowed)).toThrow(/must be http/);
  expect(() => resolveWebDriverUrl(undefined, [])).toThrow(/No WebDriver server is configured/);
});

test('studio: users pick a server and a browser, never browser binaries or arguments', () => {
  expect(checkStudioWebDriverTarget({ url: 'http://h/wd/hub', browserName: 'firefox', browserVersion: '140', capabilities: { acceptInsecureCerts: true, 'cloud:options': { build: 'nightly' } } }))
    .toEqual({ url: 'http://h/wd/hub', browserName: 'firefox', browserVersion: '140', capabilities: { acceptInsecureCerts: true, 'cloud:options': { build: 'nightly' } } });
  expect(() => checkStudioWebDriverTarget({ capabilities: { 'goog:chromeOptions': { binary: '/bin/sh' } } })).toThrow(/goog:chromeOptions cannot be set from the studio/);
  expect(() => checkStudioWebDriverTarget({ capabilities: { 'moz:firefoxOptions': {} } })).toThrow(/cannot be set/);
  expect(() => checkStudioWebDriverTarget({ capabilities: { proxy: { proxyType: 'manual' } } })).toThrow(/Capability proxy cannot be set/);
  expect(() => checkStudioWebDriverTarget({ browserName: 'chrome\nx' })).toThrow(/short string/);
  expect(() => checkStudioWebDriverTarget('chrome')).toThrow(/must be an object/);
});

test('an unreachable server fails the run with a clear message', async () => {
  const t: TestCase = toTest('Unreachable', [{ id: 'a1', type: 'navigate', url: 'http://localhost/', timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action]);
  const port = await freePort();
  const ex = await createEngine(t, { engine: 'webdriver', webdriver: { browserName: 'chrome' } }, { artifactsDir: path.join(TMP, 'wd-unreachable'), webdriverUrls: [`http://user:pw@127.0.0.1:${port}/wd/hub`] }).run();
  expect(ex.status).toBe('failed');
  expect(ex.engine).toBe('webdriver');
  const err = ex.logs.find((l) => l.level === 'error')!.message;
  expect(err).toMatch(/Cannot reach the WebDriver server at http:\/\/127\.0\.0\.1:\d+\/wd\/hub .*Is the grid or driver running\?/);
  expect(err).not.toContain('pw');
});

// ------------------------------------------------------------------ 2. real recordings on a real driver
const which = (cmd: string) => { const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : undefined; };
// On Windows only an explicit CHROMEDRIVER: a shell lookup there returns an MSYS path node cannot spawn.
const chromedriverBin = (): string | undefined => {
  if (process.env.CHROMEDRIVER) return process.env.CHROMEDRIVER;
  if (process.platform === 'win32') return undefined;
  const ci = process.env.CHROMEWEBDRIVER && path.join(process.env.CHROMEWEBDRIVER, 'chromedriver');
  return ci && existsSync(ci) ? ci : which('chromedriver');
};
/** Playwright's Chromium, so the test needs no other browser; sandbox off for CI containers. */
const CHROME_CAPS = () => ({ 'goog:chromeOptions': { binary: process.env.CHROME_BIN ?? chromium.executablePath(), args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,900'] } });

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
}

async function startChromedriver(): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const proc = spawn(chromedriverBin()!, [`--port=${port}`, '--disable-build-check'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/status`); if (r.ok) return { url: `http://127.0.0.1:${port}`, proc }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('chromedriver did not start');
}

test.describe('recorded tests replay over WebDriver', () => {
  test.skip(!chromedriverBin(), 'needs chromedriver (CHROMEDRIVER, CHROMEWEBDRIVER or PATH)');
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  let ctx: { server: Server; dataDir: string; base: string };
  let driver: { url: string; proc: ChildProcess };
  const recorded = new Map<string, { test: TestCase; vault: SecretVault }>();

  test.beforeAll(async () => {
    ctx = await bootServer('webdriver-engine');
    driver = await startChromedriver();
  });
  test.afterAll(async () => { driver?.proc.kill(); await ctx?.server.close(); await closeBrowser(); });

  const keep = (name: string, s: { actions: Action[]; vault: SecretVault }, variables?: Record<string, string>) => {
    const t = toTest(name, s.actions, variables);
    recorded.set(name, { test: t, vault: s.vault });
    return t;
  };

  const runWd = (t: TestCase, vault?: SecretVault, opts: ExecutionOptions = {}) => createEngine(t, {
    stepTimeoutMs: 8000, stepRetries: 0, screenshots: 'on-failure', engine: 'webdriver', webdriver: { browserName: 'chrome', capabilities: CHROME_CAPS() }, ...opts,
  }, { artifactsDir: path.join(ctx.dataDir, 'artifacts'), vault, webdriverUrls: [driver.url] }).run();

  const expectPassed = (ex: Awaited<ReturnType<typeof runWd>>) => {
    const failed = ex.steps.filter((s) => s.status === 'failed').map((s) => `step ${s.index + 1}: ${s.error}`);
    expect(failed, ex.logs.map((l) => l.message).join('\n')).toEqual([]);
    expect(ex.status).toBe('passed');
  };

  test('login with a secret, URL and heading checks', async () => {
    const s = await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${ctx.base}/login.html`);
      await page.getByLabel('Username').click(); await page.keyboard.type('test-user');
      await page.getByLabel('Password').click(); await page.keyboard.type('s3cret!');
      await page.getByRole('button', { name: 'Login' }).click();
      await page.waitForURL(/dashboard/);
      await settle(s);
      await pickAssert(s, page.getByRole('heading', { name: 'Dashboard' }), { kind: 'visible' });
    });
    const t = keep('Login', s);
    expect(t.actions.some((a) => a.type === 'fill' && a.secretVariable)).toBe(true);
    t.actions.push({ id: 'url', type: 'assert', assertion: { kind: 'url', expected: 'dashboard\\.html$', regex: true }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
    t.actions.push({ id: 'title', type: 'assert', assertion: { kind: 'title', expected: 'Login', negate: true }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
    const ex = await runWd(t, s.vault);
    expectPassed(ex);
    expect(ex.engine).toBe('webdriver');
    expect(ex.browser).toBe('chromium');
    expect(ex.browserVersion).toMatch(/^\d+\./);
    expect(ex.device).toMatch(/^WebDriver: chrome \d+/);
    // The secret never shows in logs.
    expect(JSON.stringify(ex.logs)).not.toContain('s3cret!');
  });

  test('form: variables, a <select>, radios, checkboxes, text assertions', async () => {
    const s = await record(ctx.dataDir, async (page, s) => {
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
    const t = keep('Form', s, { name: 'Grace Hopper' });
    const fill = t.actions.find((a) => a.type === 'fill') as Extract<Action, { type: 'fill' }>;
    fill.value = '${name}';
    const summary = t.actions[t.actions.length - 1].target!;
    t.actions.push({ id: 'n', type: 'assert', target: summary, assertion: { kind: 'containsText', expected: '"fullName":"${name}"' }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
    const ex = await runWd(t, s.vault);
    expectPassed(ex);
    expect(t.actions.map((a) => a.type)).toContain('select');
  });

  test('popup tab and an iframe', async () => {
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
    expectPassed(await runWd(keep('Popup', popup), popup.vault));

    const frame = await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${ctx.base}/iframe.html`);
      const f = page.frameLocator('iframe[name="payment"]');
      await f.getByLabel('Card holder').click(); await page.keyboard.type('Grace Hopper');
      await f.getByRole('button', { name: 'Pay now' }).click();
      await settle(s);
      await pickAssert(s, f.getByRole('status'), { kind: 'hasText', expected: 'Paid by Grace Hopper' });
    });
    const t = keep('Frame', frame);
    expect(t.actions.some((a) => a.target?.framePath?.length)).toBe(true);
    expectPassed(await runWd(t, frame.vault));
  });

  test('keyboard, right click, double click, shortcuts and scrolling', async () => {
    const s = await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${ctx.base}/keyboard.html`);
      await page.getByLabel('New todo').click(); await page.keyboard.type('Buy milk'); await page.keyboard.press('Enter');
      await settle(s);
      await page.getByRole('button', { name: 'Double me' }).dblclick();
      await page.getByRole('button', { name: 'Options' }).click({ button: 'right' });
      await settle(s);
      await pickAssert(s, page.locator('#ctx'), { kind: 'hasText', expected: 'Context menu opened' });
      await pickAssert(s, page.locator('#dblout'), { kind: 'hasText', expected: 'Doubled' });
      await pickAssert(s, page.getByRole('listitem'), { kind: 'hasText', expected: 'Buy milk' });
    });
    const t = keep('Keyboard', s);
    // A page-level shortcut, a scroll, and a click near the bottom.
    const at = (a: Partial<Action>) => ({ timestamp: 0, pageAlias: 'page', metadata: { url: '' }, ...a }) as Action;
    t.actions.push(at({ id: 'k', type: 'press', key: 'Control+k' }));
    t.actions.push(at({ id: 'k2', type: 'assert', target: (t.actions.find((a) => a.type === 'assert' && a.assertion.expected === 'Context menu opened'))!.target, assertion: { kind: 'hasText', expected: 'Shortcut used' } }));
    t.actions.push(at({ id: 's', type: 'scroll', x: 0, y: 2000 }));
    t.actions.push(at({ id: 'b', type: 'click', target: { tagName: 'BUTTON', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Bottom button' }, score: 80 }] } }));
    t.actions.push(at({ id: 'b2', type: 'assert', target: { tagName: 'P', selectors: [{ strategy: 'css', value: '#bout', score: 80 }] }, assertion: { kind: 'hasText', expected: 'Reached bottom' } }));
    const types = t.actions.map((a) => a.type);
    expect(types).toEqual(expect.arrayContaining(['press', 'dblclick', 'rightClick']));
    expectPassed(await runWd(t, s.vault));
  });

  test('confirm dialogs, modal <dialog> and shadow DOM', async () => {
    const s = await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${ctx.base}/modal.html`);
      await page.getByRole('button', { name: 'Delete account' }).click();
      await settle(s);
      await page.getByRole('button', { name: 'Open settings' }).click();
      await page.getByLabel('Nickname').click(); await page.keyboard.type('ada');
      await page.getByRole('button', { name: 'Save' }).click();
      await settle(s);
      await pickAssert(s, page.getByRole('status'), { kind: 'hasText', expected: 'Saved ada' });
    });
    const t = keep('Modal', s);
    expect(t.actions.find((a) => a.signals?.dialog)?.signals?.dialog?.response).toBe('accept');
    expectPassed(await runWd(t, s.vault));

    const shadow = await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${ctx.base}/shadow.html`);
      await page.getByPlaceholder('Your email').click(); await page.keyboard.type('a@b.co');
      await page.getByRole('button', { name: 'Subscribe' }).click();
      await settle(s);
    });
    const st = keep('Shadow', shadow);
    expect(st.actions.some((a) => a.target?.inShadowDom)).toBe(true);
    expectPassed(await runWd(st, shadow.vault));
  });

  test('a broken primary locator heals onto a recorded fallback, with a proposal', async () => {
    const t = structuredClone(recorded.get('Login')!.test);
    const click = t.actions.find((a) => a.type === 'click' && a.target?.accessibleName === 'Login')!;
    click.target!.selectors.unshift({ strategy: 'css', value: '#renamed-login-button', score: 90 });
    const ex = await runWd(t, recorded.get('Login')!.vault);
    expectPassed(ex);
    const step = ex.steps[t.actions.indexOf(click)];
    expect(step.healed).toBe(true);
    expect(ex.healProposals).toHaveLength(1);
    expect(ex.healProposals![0]).toMatchObject({ actionId: click.id, source: 'fallback', previousPrimary: { value: '#renamed-login-button' } });
  });

  test('a position-only fallback is refused when another element is there, and flagged when the name matches', async () => {
    const t = structuredClone(recorded.get('Login')!.test);
    const click = t.actions.find((a) => a.type === 'click' && a.target?.accessibleName === 'Login')!;
    const position = click.target!.selectors.filter((s) => s.strategy === 'xpath');
    expect(position).toHaveLength(1);
    click.target!.selectors = [{ strategy: 'css', value: '#renamed-login-button', score: 90 }, ...position];
    const same = await runWd(t, recorded.get('Login')!.vault);
    expectPassed(same);
    expect(same.healProposals![0].riskFlags?.join()).toContain('position');
    click.target!.accessibleName = click.target!.text = 'Place order';
    const other = await runWd(t, recorded.get('Login')!.vault, { stepTimeoutMs: 1500 });
    expect(other.status).toBe('failed');
    expect(other.steps[t.actions.indexOf(click)].error).toContain('instead of "Place order"');
  });

  test('a failing check fails the run with the actual value and a screenshot; unsupported steps say why', async () => {
    const t = structuredClone(recorded.get('Form')!.test);
    t.actions.push({ id: 'api', type: 'api', request: { method: 'GET', url: `${ctx.base}/login.html` }, asserts: [], timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
    const last = [...t.actions].reverse().find((a) => a.type === 'assert')!;
    (last as Extract<Action, { type: 'assert' }>).assertion.expected = '"fullName":"Nobody"';
    const ex = await runWd(t, recorded.get('Form')!.vault, { continueOnFailure: true });
    expect(ex.status).toBe('failed');
    const bad = ex.steps[t.actions.indexOf(last)];
    expect(bad.error).toMatch(/Assertion containsText ".*Nobody.*" failed; actual: ".*Grace Hopper/);
    expect(bad.screenshot).toMatch(/\.png$/);
    expect(existsSync(path.join(ctx.dataDir, 'artifacts', bad.screenshot!))).toBe(true);
    expect(ex.steps[ex.steps.length - 1].error).toMatch(/API steps run on the Playwright engine only/);
    expect(ex.steps[ex.steps.length - 1].attempts).toBe(1);
  });

  // ---------------------------------------------------------------- 3. CLI and studio
  test('CLI: healwright run --webdriver', async () => {
    const dir = path.join(TMP, 'wd-cli');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.join(dir, 'tests'), { recursive: true });
    for (const name of ['Form', 'Popup']) writeFileSync(path.join(dir, 'tests', `${name}.json`), JSON.stringify(recorded.get(name)!.test));
    const caps = path.join(dir, 'caps.json');
    writeFileSync(caps, JSON.stringify(CHROME_CAPS()));
    const p = spawn(process.execPath, [path.join(ROOT, 'bin/healwright.mjs'), 'run', 'tests', '--webdriver', driver.url, '--webdriver-browser', 'chrome', '--webdriver-caps', `@${caps}`, '--report-dir', 'report'], { cwd: dir });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const code = await new Promise<number | null>((r) => p.on('close', r));
    expect(code, out).toBe(0);
    expect(out).toContain(`chrome over WebDriver at ${driver.url}`);
    expect(out).toMatch(/2 passed/);
  });

  test('CLI: WebDriver flags need --webdriver; bad caps are a config error', () => {
    const cli = (args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'bin/healwright.mjs'), 'run', ...args], { cwd: TMP, encoding: 'utf8', env: { ...process.env, HEALWRIGHT_WEBDRIVER_URL: '' } });
    let r = cli(['nothing', '--webdriver-browser', 'firefox']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('need --webdriver <url>');
    r = cli(['nothing', '--webdriver', driver.url, '--webdriver-caps', '{nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--webdriver-caps is not valid JSON');
  });

  test('studio API: engine webdriver needs an allowed server and refuses browser binaries', async () => {
    const api = async (method: string, url: string, body?: unknown) => {
      const r = await fetch(`http://localhost:${ctx.server.port}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    const t = recorded.get('Popup')!.test;
    const saved = await api('POST', '/api/tests', { ...t, id: undefined });
    expect(saved.status).toBe(200);
    const id = saved.json.id;
    let r = await api('POST', `/api/tests/${id}/run`, { options: { engine: 'webdriver', webdriver: { url: driver.url } } });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/No WebDriver server is configured|not allowed here/);
    r = await api('POST', `/api/tests/${id}/run`, { options: { engine: 'webdriver', webdriver: { capabilities: { 'goog:chromeOptions': { binary: '/bin/sh' } } } } });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/cannot be set from the studio/);
    r = await api('POST', `/api/tests/${id}/run`, { options: { engine: 'selenium' } });
    expect(r.status).toBe(400);

    // With the server allowed by the admin, the run goes through it.
    process.env.WEBDRIVER_ALLOWED_URLS = driver.url;
    try {
      const devices = await api('GET', '/api/devices');
      expect(devices.json.webdriver.servers).toContain(driver.url);
      // The studio cannot pass the Chromium binary, so this needs a chrome the driver finds itself; just check the run starts on that server.
      r = await api('POST', `/api/tests/${id}/run`, { options: { engine: 'webdriver', webdriver: { url: driver.url + '/' } } });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      let ex: any;
      for (let i = 0; i < 100; i++) {
        ex = (await api('GET', `/api/executions/${r.json.executionId}`)).json;
        if (ex.status !== 'running' && ex.status !== 'queued') break;
        await new Promise((res) => setTimeout(res, 300));
      }
      expect(ex.engine, JSON.stringify(ex).slice(0, 1500)).toBe('webdriver');
      expect(ex.logs[0].message).toContain(`session on ${driver.url}`);
    } finally { delete process.env.WEBDRIVER_ALLOWED_URLS; }
  });
});
