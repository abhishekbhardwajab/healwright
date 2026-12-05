/**
 * Chrome extension recorder: the extension built from extension/ and loaded
 * into a real Chromium, the server endpoint it saves to, and the recording
 * state machine on its own.
 */
import { test, expect } from '@playwright/test';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { existsSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { DEFAULT_EXTENSION_ID, sanitizeRecordedActions } from '../src/server/recordings.js';
import { buildExtension } from '../scripts/build-extension.js';
import * as rec from '../extension/src/recording.js';
import { ROOT, TMP, type Server } from './helpers.js';
import type { Action, Execution, TestCase } from '../src/model/actions.js';

const EXT_ORIGIN = `chrome-extension://${DEFAULT_EXTENSION_ID}`;
const servers: Server[] = [];
async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'ext-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  return { server, dataDir, base: `http://localhost:${server.port}` };
}
test.afterAll(async () => { for (const s of servers) await s.close(); });

async function call(base: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => undefined) as any };
}

/** Starts a server-side run and waits for it to finish. */
async function runToEnd(base: string, testId: string, options: object): Promise<Execution> {
  const { executionId } = (await call(base, 'POST', `/api/tests/${testId}/run`, { options })).json as { executionId: string };
  for (let i = 0; i < 600; i++) {
    const ex = (await call(base, 'GET', `/api/executions/${executionId}`)).json as Execution;
    if (ex.status !== 'running' && ex.status !== 'queued') return ex;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('run did not finish');
}

const target = (name: string) => ({ tagName: 'BUTTON', role: 'button', accessibleName: name, selectors: [{ strategy: 'role' as const, value: 'button', options: { name }, score: 90 }] });
const nav = (url: string): Action => ({ id: 's1', type: 'navigate', url, pageAlias: 'page', timestamp: 1, metadata: { url } } as Action);

test.describe('recording endpoint', () => {
  test('accepts the extension origin only, and keeps the same-origin rule for everything else', async () => {
    const { base } = await boot('origin');
    const body = { name: 'From Chrome', actions: [nav('https://shop.example/')] };
    const ok = await call(base, 'POST', '/api/workspaces/default/recordings', body, { origin: EXT_ORIGIN });
    expect(ok.status).toBe(200);
    expect(ok.json.test).toMatchObject({ name: 'From Chrome', projectId: 'default', createdBy: 'local' });
    expect((await call(base, 'POST', '/api/workspaces/default/recordings', body, { origin: 'chrome-extension://someotherextensionidxxxxxxxxxxxx' })).status).toBe(403);
    expect((await call(base, 'POST', '/api/workspaces/default/recordings', body, { origin: 'https://evil.example' })).status).toBe(403);
    // The allowance is for the API, not for every route.
    expect((await call(base, 'POST', '/api/tests', body, { origin: 'https://evil.example' })).status).toBe(403);

    const { base: closed } = await boot('origin-off', { extensionOrigins: [] });
    expect((await call(closed, 'POST', '/api/workspaces/default/recordings', body, { origin: EXT_ORIGIN })).status).toBe(403);
    const { base: custom } = await boot('origin-custom', { extensionOrigins: ['chrome-extension://abcdefghijklmnopabcdefghijklmnop'] });
    expect((await call(custom, 'POST', '/api/workspaces/default/recordings', body, { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' })).status).toBe(200);
  });

  test('a STUDIO_TOKEN server needs the token from the extension too', async () => {
    const { base } = await boot('token', { token: 'tok-ext' });
    const body = { actions: [nav('https://shop.example/')] };
    expect((await call(base, 'POST', '/api/workspaces/default/recordings', body, { origin: EXT_ORIGIN })).status).toBe(401);
    expect((await call(base, 'GET', '/api/recorder/config', undefined, { origin: EXT_ORIGIN })).status).toBe(401);
    const cfg = await call(base, 'GET', '/api/recorder/config', undefined, { origin: EXT_ORIGIN, authorization: 'Bearer tok-ext' });
    expect(cfg.json).toMatchObject({ defaultWorkspaceId: 'default', workspaces: [expect.objectContaining({ id: 'default', canRecord: true })] });
    expect((await call(base, 'POST', '/api/workspaces/default/recordings', body, { origin: EXT_ORIGIN, authorization: 'Bearer tok-ext' })).status).toBe(200);
  });

  test('workspace roles apply: editors save, viewers cannot, outsiders do not see the workspace', async () => {
    const { base } = await boot('roles', { auth: 'local' });
    const PW = 'correct horse battery';
    const admin = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', password: PW }) });
    const cookie = admin.headers.getSetCookie()[0].split(';')[0];
    const as = (h: Record<string, string>) => ({ ...h, origin: EXT_ORIGIN });
    const ws = (await call(base, 'POST', '/api/workspaces', { name: 'Checkout' }, { cookie })).json;
    const tokenFor = async (key: string, role?: 'editor' | 'viewer') => {
      const u = (await call(base, 'POST', '/api/users', { name: key, email: `${key}@example.com` }, { cookie })).json;
      const r = await fetch(base + '/api/auth/accept-invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: u.inviteCode, password: PW }) });
      const c = r.headers.getSetCookie()[0].split(';')[0];
      if (role) await call(base, 'POST', `/api/workspaces/${ws.id}/members`, { email: `${key}@example.com`, role }, { cookie });
      return (await call(base, 'POST', '/api/auth/tokens', { name: 'Chrome' }, { cookie: c })).json.token as string;
    };
    const editor = await tokenFor('ed', 'editor');
    const viewer = await tokenFor('vi', 'viewer');
    const outsider = await tokenFor('out');
    const body = { name: 'Checkout flow', actions: [nav('https://shop.example/')], recorder: { name: 'chrome-extension', version: '1.0.0' } };
    const url = `/api/workspaces/${ws.id}/recordings`;

    const cfg = (await call(base, 'GET', '/api/recorder/config', undefined, as({ authorization: `Bearer ${viewer}` }))).json;
    expect(cfg.workspaces.find((w: { id: string }) => w.id === ws.id)).toMatchObject({ role: 'viewer', canRecord: false });
    expect(cfg.defaultWorkspaceId).toBeNull();
    expect((await call(base, 'POST', url, body, as({ authorization: `Bearer ${viewer}` }))).status).toBe(403);
    expect((await call(base, 'POST', url, body, as({ authorization: `Bearer ${outsider}` }))).status).toBe(404);
    const saved = await call(base, 'POST', url, body, as({ authorization: `Bearer ${editor}` }));
    expect(saved.status).toBe(200);
    expect(saved.json.test.projectId).toBe(ws.id);
    const activity = (await call(base, 'GET', `/api/workspaces/${ws.id}/activity`, undefined, { cookie })).json as Array<{ action: string; details: Record<string, unknown> }>;
    expect(activity.find((e) => e.action === 'test.created')?.details).toMatchObject({ name: 'Checkout flow', via: 'chrome-extension', version: '1.0.0', steps: 1 });
  });

  test('uploads are cleaned: no server file paths, no secret values, no unknown steps', () => {
    const steps = sanitizeRecordedActions([
      nav('https://shop.example/'),
      { id: 's2', type: 'fill', target: target('x'), value: 'hunter2', secretVariable: 'TEST_PASSWORD', pageAlias: 'page', timestamp: 2, metadata: { url: 'https://shop.example/', screenshot: '../../etc/passwd' } },
      { id: 's2', type: 'setInputFiles', target: target('x'), files: ['cv.pdf'], filePaths: ['/etc/passwd'], pageAlias: '../x', timestamp: 3, metadata: { url: 'https://shop.example/' } },
    ]);
    expect(steps[1]).toMatchObject({ type: 'fill', value: '', secretVariable: 'TEST_PASSWORD', metadata: { url: 'https://shop.example/' } });
    expect(steps[1].metadata).not.toHaveProperty('screenshot');
    expect(steps[2]).not.toHaveProperty('filePaths');
    expect(steps[2].pageAlias).toBe('page');
    expect(steps[2].id).not.toBe('s2'); // duplicate ids are replaced
    expect(() => sanitizeRecordedActions([{ ...nav('x'), type: 'evaluate' }])).toThrow(/unsupported type/);
    expect(() => sanitizeRecordedActions([{ ...nav('x'), type: 'fill', value: 'a', secretVariable: 'x; rm -rf /', target: target('x') }])).toThrow(/secret variable/);
    expect(() => sanitizeRecordedActions('nope')).toThrow(/array/);
    expect(() => sanitizeRecordedActions(new Array(2001).fill(nav('x')))).toThrow(/at most/);
  });

  test('server replay only uploads files from its own uploads folder', async () => {
    const { base } = await boot('files');
    const t = (await call(base, 'POST', '/api/tests', {
      name: 'Exfiltrate', actions: [
        nav(`${base}/fixtures/form.html`),
        { id: 's2', type: 'setInputFiles', files: ['hostname'], filePaths: ['/etc/hostname'], pageAlias: 'page', timestamp: 2, metadata: { url: '' },
          target: { tagName: 'INPUT', selectors: [{ strategy: 'css', value: 'input[type=file]', score: 50 }] } },
      ],
    })).json as TestCase;
    const ex = await runToEnd(base, t.id, { stepRetries: 0, stepTimeoutMs: 3000 });
    expect(ex.status).toBe('failed');
    expect(ex.steps[1].error).toMatch(/outside the studio's uploads folder/);
  });
});

test.describe('recording state machine', () => {
  const ev = (kind: string, extra: Record<string, unknown> = {}) => ({ kind, seq: 1, ts: Date.now(), url: 'https://a.example/', ...extra });

  test('turns raw events into the same steps as the studio, and keeps secret values out', () => {
    const s = rec.start(rec.initialState(), { id: 7, url: 'https://a.example/', title: 'A', width: 1000, height: 700 });
    expect(s).toMatchObject({ status: 'recording', startUrl: 'https://a.example/', viewport: { width: 1000, height: 700 } });
    const field = { tagName: 'INPUT', attributes: { name: 'password' }, selectors: [{ strategy: 'label' as const, value: 'Password', score: 80 }] };
    rec.onEvent(s, 7, ev('click', { target: field }));
    rec.onEvent(s, 7, ev('fill', { target: field, value: 'h', sensitive: true }));
    rec.onEvent(s, 7, ev('fill', { target: field, value: 'hunter2', sensitive: true }));
    rec.onEvent(s, 99, ev('click', { target: target('Nope') })); // not a recorded tab
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'fill']); // focus click merged away, keystrokes merged
    expect(s.actions[1]).toMatchObject({ value: '', secretVariable: 'TEST_PASSWORD' });
    expect(JSON.stringify(s)).not.toContain('hunter2');
    expect(s.secrets).toEqual(['TEST_PASSWORD']);
  });

  test('picks become assertions, then recording resumes', () => {
    const s = rec.start(rec.initialState(), { id: 1, url: 'https://a.example/' });
    rec.onEvent(s, 1, ev('pick', { target: target('Save'), snapshot: { text: 'Save' } })); // not in pick mode: ignored
    rec.setMode(s, 'assert');
    rec.onEvent(s, 1, ev('click', { target: target('Save') })); // clicks are not recorded while picking
    expect(rec.onEvent(s, 1, ev('pick', { target: target('Save'), snapshot: { text: 'Saved!' } }))).toBe('record');
    expect(s.mode).toBe('record');
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'assert']);
    expect(s.actions[1]).toMatchObject({ assertion: { kind: 'containsText', expected: 'Saved!' } });
    rec.addPageAssertion(s, 'title', { url: 'https://a.example/', title: 'Home' });
    expect(s.actions[2]).toMatchObject({ type: 'assert', assertion: { kind: 'title', expected: 'Home' } });
  });

  test('browser navigation: typed URLs, back, forward, reload, links and popups', () => {
    const s = rec.start(rec.initialState(), { id: 1, url: 'https://a.example/' });
    const commit = (url: string, transitionType: string, transitionQualifiers: string[] = []) => rec.onCommitted(s, { tabId: 1, url, transitionType, transitionQualifiers });
    rec.onEvent(s, 1, ev('click', { target: target('Next') }));
    commit('https://a.example/next', 'link');
    commit('https://b.example/', 'typed', ['from_address_bar']);
    commit('https://a.example/next', 'link', ['forward_back']);
    commit('https://b.example/', 'link', ['forward_back']);
    commit('https://b.example/', 'reload');
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'click', 'navigate', 'goBack', 'goForward', 'reload']);
    expect(s.actions[1].signals).toEqual({ navigation: { url: 'https://a.example/next' } });

    rec.onEvent(s, 1, ev('click', { target: target('Help') }));
    rec.onPopup(s, 1, 2);
    expect(s.actions.at(-1)!.signals).toMatchObject({ popup: 'page1' });
    rec.onEvent(s, 2, ev('click', { target: target('Was this helpful?') }));
    expect(s.actions.slice(-2).map((a) => [a.type, a.pageAlias])).toEqual([['switchTab', 'page1'], ['click', 'page1']]);
    rec.onTabClosed(s, 2);
    expect(s.activeAlias).toBe('page');
    rec.onTabClosed(s, 1);
    expect(s.status).toBe('stopped');
  });
});

// ---------------------------------------------------------------------------
// The real extension in Chromium
// ---------------------------------------------------------------------------
test.describe('Chrome extension in Chromium', () => {
  let ctx: BrowserContext;
  let ext: Page;
  let base: string;

  test.beforeAll(async () => {
    if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
    const extDir = await buildExtension(path.join(TMP, 'extension-build'));
    ({ base } = await boot('chrome'));
    ctx = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless: true, viewport: { width: 1200, height: 800 },
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
    });
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent('serviceworker');
    expect(sw.url()).toBe(`${EXT_ORIGIN}/background.js`);
    // The options page opens on install; use it to save settings the way a user would.
    const isOptions = (p: Page) => p.url().endsWith('/options.html');
    await expect.poll(() => ctx.pages().some(isOptions), { timeout: 10_000 }).toBe(true);
    const options = ctx.pages().find(isOptions)!;
    await options.waitForLoadState();
    await options.getByTestId('server-url').fill(base);
    await options.getByTestId('auth-none').check();
    await options.getByTestId('test-connection').click();
    await expect(options.getByTestId('status')).toContainText('Connected as');
    await options.getByTestId('save-settings').click();
    await expect(options.locator('#saved')).toHaveText('Saved ✓');
    ext = options;
  });
  test.afterAll(async () => { await ctx?.close(); });

  const send = async <T = any>(msg: object): Promise<T> => {
    const r = await ext.evaluate((m) => (globalThis as any).chrome.runtime.sendMessage(m), msg) as { ok: boolean; data: T; error?: string };
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  const tabIdOf = (url: string) => ext.evaluate(async (u) => ((await (globalThis as any).chrome.tabs.query({})) as Array<{ url?: string; id?: number }>).find((t) => t.url === u)?.id, url);

  test('records a login, an iframe, a popup tab and an assertion in Chrome, saves it, and the server replays it', async () => {
    const app = await ctx.newPage();
    await app.goto(`${base}/fixtures/login.html`);
    const tabId = await tabIdOf(`${base}/fixtures/login.html`);
    expect(tabId).toBeTruthy();
    await send({ t: 'start', tabId });
    await expect.poll(async () => (await send<{ status: string }>({ t: 'state' })).status).toBe('recording');
    await app.waitForTimeout(200);

    await app.getByLabel('Username').fill('test-user');
    await app.getByLabel('Password').fill('s3cret!');
    await app.getByLabel('Remember me').check();
    await app.getByRole('button', { name: 'Login' }).click();
    await app.waitForURL('**/dashboard.html');
    await expect(app.locator('#hello')).toHaveText('Welcome, test-user');

    await app.goto(`${base}/fixtures/iframe.html`);
    const frame = app.frameLocator('iframe[name=payment]');
    await frame.getByLabel('Card holder').fill('Ada');
    await frame.getByRole('button', { name: 'Pay now' }).click();
    await expect(frame.getByRole('status')).toHaveText('Paid by Ada');

    await app.goto(`${base}/fixtures/popup.html`);
    // The content script starts at document_idle, which can land after 'load' on slower machines (Windows CI).
    await app.waitForTimeout(300);
    const [help] = await Promise.all([ctx.waitForEvent('page'), app.getByRole('link', { name: 'Open help center' }).click()]);
    await help.waitForLoadState();
    await help.waitForTimeout(300);
    await send({ t: 'pick' });
    await help.waitForTimeout(150);
    await help.getByRole('heading', { name: 'Help center' }).click();
    await expect.poll(async () => (await send<{ mode: string }>({ t: 'state' })).mode).toBe('record');
    await help.getByRole('button', { name: 'Was this helpful?' }).click();
    await expect(help.getByRole('button')).toHaveText('Thanks for your feedback');
    await app.waitForTimeout(300);
    await send({ t: 'stop' });

    const state = await send<{ steps: Array<{ type: string; label: string; pageAlias: string; frames: number }>; secrets: string[] }>({ t: 'state' });
    expect(state.steps.map((s) => s.type)).toEqual([
      'navigate', 'fill', 'fill', 'check', 'click',
      'navigate', 'fill', 'click',
      'navigate', 'click', 'switchTab', 'assert', 'click',
    ]);
    expect(state.steps.filter((s) => s.frames).map((s) => s.type)).toEqual(['fill', 'click']);
    expect(state.steps.slice(-3).every((s) => s.pageAlias === 'page1')).toBe(true);
    expect(state.secrets).toEqual(['TEST_PASSWORD']);

    // Offline export works without a server round-trip.
    const { code } = await send<{ code: string }>({ t: 'code', name: 'Login' });
    expect(code).toContain("process.env.TEST_PASSWORD");
    expect(code).toContain('contentFrame()');
    expect(code).toContain("waitForEvent('popup')");
    expect(code).not.toContain('s3cret!');

    // Save from the popup UI.
    const popup = await ctx.newPage();
    await popup.goto(`${EXT_ORIGIN}/popup.html`);
    await expect(popup.getByTestId('conn')).toContainText('Local user');
    await expect(popup.getByTestId('steps').locator('li')).toHaveCount(13);
    await expect(popup.getByTestId('secrets')).toContainText('TEST_PASSWORD');
    await popup.getByTestId('name').fill('Login, pay and get help');
    await popup.getByTestId('save').click();
    const link = popup.getByTestId('open-saved');
    await expect(link).toBeVisible();
    const href = new URL((await link.getAttribute('href'))!);
    expect(href.origin).toBe(base);
    expect(href.searchParams.get('workspace')).toBe('default');
    const testId = href.searchParams.get('test')!;

    const saved = (await call(base, 'GET', `/api/tests/${testId}`)).json as TestCase;
    expect(saved).toMatchObject({ name: 'Login, pay and get help', projectId: 'default', startUrl: `${base}/fixtures/login.html` });
    expect(JSON.stringify(saved)).not.toContain('s3cret!');
    const pay = saved.actions[7];
    expect(pay.target?.framePath?.[0].selectors[0]).toBeTruthy();
    expect(saved.actions[9].signals?.popup).toBe('page1');

    // The studio opens the saved test from the link.
    const studio = await ctx.newPage();
    await studio.goto(href.toString());
    await expect(studio.getByTestId('test-name')).toHaveValue('Login, pay and get help');
    expect(new URL(studio.url()).search).toBe(''); // the deep link is consumed

    // And the server replays the recording (the password comes from the environment).
    process.env.TEST_PASSWORD = 's3cret!';
    try {
      const ex = await runToEnd(base, testId, { stepRetries: 0, screenshots: 'off' });
      expect(ex.steps.filter((s) => s.status !== 'passed').map((s) => `${s.index}: ${s.error}`)).toEqual([]);
      expect(ex.status).toBe('passed');
    } finally {
      delete process.env.TEST_PASSWORD;
    }
  });

  test('records nothing in tabs that are not being recorded', async () => {
    await send({ t: 'discard' });
    const other = await ctx.newPage();
    await other.goto(`${base}/fixtures/login.html`);
    await other.getByLabel('Username').fill('nobody');
    await other.getByRole('button', { name: 'Login' }).click();
    await other.waitForTimeout(300);
    const state = await send<{ status: string; steps: unknown[] }>({ t: 'state' });
    expect(state).toMatchObject({ status: 'idle', steps: [] });
  });
});
