/**
 * The simple view, used the way somebody without testing experience would:
 * the welcome question, a website check-up, showing a sign-in once, a check
 * that fails in plain words, and "check it every day". Also the parts under
 * it: remembered passwords, ideas for what to check, and the plain wording.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { startServer } from '../src/server/index.js';
import { messageForFixer, plainAction, plainFailure } from '../src/model/plain.js';
import type { Action, ElementTarget, Execution, TestCase } from '../src/model/actions.js';
import { openRemembered } from '../src/envs/remembered.js';
import { LocalKeyProvider } from '../src/store/crypto.js';
import type { RecorderSession } from '../src/recorder/RecorderSession.js';
import { SecretVault } from '../src/recorder/secrets.js';
import { ROOT, TMP, type Server } from './helpers.js';

const SECRET = 's3cret!';
const dataDir = path.join(TMP, 'data-simple');
let server: Server;
let base: string;
let browser: Browser;
const boot = async () => { server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false, encryptAtRest: false, featureDefaults: 'recommended', welcome: true, monitors: { startLeadMs: 0, tickMs: 0 } }); base = `http://localhost:${server.port}`; };

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  rmSync(dataDir, { recursive: true, force: true });
  await boot();
  browser = await chromium.launch();
});
test.afterAll(async () => { await browser?.close(); await server?.close(); });

const call = async (method: string, url: string, body?: unknown) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() as any }; };
const finished = async (testId: string, n = 1): Promise<Execution> => {
  let e: Execution | undefined;
  await expect.poll(async () => { const all = (await call('GET', `/api/tests/${testId}/executions`)).json as Execution[]; e = all[0]; return all.length >= n && !['running', 'queued'].includes(e.status); }, { timeout: 40_000 }).toBe(true);
  return e!;
};
/** Clicks inside the streamed page, at the middle of an element of the site being recorded. */
async function clickInside(page: Page, x: number, y: number) {
  const img = page.getByAltText('Remote browser');
  const b = (await img.boundingBox())!;
  await page.mouse.click(b.x + (x * b.width) / 1280, b.y + (y * b.height) / 800);
}

let page: Page;
let testId: string;

test('a new person is asked once, and lands on the simple view', async () => {
  page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await page.goto(base);
  await page.getByTestId('welcome-simple').click();
  await expect(page.getByRole('heading', { name: 'What would you like to check?' })).toBeVisible();
  await page.goto(base);
  await expect(page.getByTestId('simple-view')).toBeVisible();
  await page.getByTestId('show-all-tools').click();
  await expect(page.getByTestId('start-page').or(page.getByRole('heading', { name: 'Get started' }))).toBeVisible();
  await page.getByTestId('tour-later').click(); // the guided tour has its own tests
  await page.getByTestId('user-menu').click();
  await page.getByTestId('menu-simple').click();
  await expect(page.getByTestId('show-us')).toBeVisible();
  // A link into the full studio still opens there.
  const other = await page.context().newPage();
  await other.goto(`${base}/#/runs`);
  await expect(other.getByRole('heading', { name: 'Runs' })).toBeVisible();
  await other.close();
});

test('checks a website from nothing but its address', async () => {
  await page.getByTestId('site-url').fill(`localhost:${server.port}/fixtures/login.html`);
  await page.getByTestId('site-start').click();
  await expect(page.getByTestId('site-page')).toHaveAttribute('data-status', 'done', { timeout: 40_000 });
  await expect(page.getByTestId('verdict')).not.toContainText('Looking');
  await page.getByTestId('site-again').click();
  await expect(page.getByTestId('site-changes')).toContainText('Nothing changed', { timeout: 40_000 });
  await page.getByTestId('pages-phone').click();
  await expect(page.getByAltText(/on a phone-sized screen/)).toBeVisible();
  await page.getByTestId('weekly-start').click();
  await expect(page.getByTestId('weekly-on')).toContainText(/Checked every \w+day, around/);
  await page.getByRole('link', { name: 'Back to start' }).click();
  await expect(page.getByTestId('simple-sites').getByRole('listitem')).toHaveCount(2);
  await expect(page.getByTestId('simple-sites')).toContainText('checked every week');
  await page.getByTestId('simple-sites').getByRole('link').first().click();
  await page.getByTestId('weekly-stop').click();
  await expect(page.getByTestId('weekly-off')).toBeVisible();
  await page.getByRole('link', { name: 'Back to start' }).click();
});

test('shows a sign-in once: ideas for the check, password remembered, first run passes', async () => {
  await page.getByTestId('show-us').click();
  await page.getByTestId('recipe-signin').check();
  await page.getByTestId('record-url').fill(`localhost:${server.port}/fixtures/login.html`);
  await page.getByTestId('record-start').click();
  await expect(page.getByTestId('noted-steps')).toContainText(`Open localhost:${server.port}/fixtures/login.html`);
  const where = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await where.goto(`${base}/fixtures/login.html`);
  const mid = async (sel: string) => { const b = (await where.locator(sel).boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const; };
  const [u, p, b] = [await mid('#u'), await mid('#p'), await mid('button')];
  await where.close();
  await clickInside(page, ...u); await page.keyboard.type('test-user');
  await clickInside(page, ...p); await page.keyboard.type(SECRET);
  await clickInside(page, ...b);
  await expect(page.getByTestId('noted-steps')).toContainText('Click the “Login” button');
  await expect(page.getByTestId('noted-steps')).toContainText('Type the password or code into the “Password” box');
  await expect(page.getByTestId('simple-view')).not.toContainText(SECRET);
  const session = [...server.sessions.values()][0] as RecorderSession;
  await session.page.waitForURL(/dashboard/);
  await page.getByTestId('record-done').click();
  await expect(page.getByTestId('worked-idea-0')).toBeChecked();
  await expect(page.getByRole('group', { name: 'What tells you it worked?' })).toContainText(/The page says “/);
  await page.getByTestId('remember-password').check();
  await expect(page.getByTestId('check-name')).toHaveValue(/^Sign in on localhost/);
  await page.getByTestId('check-save').click();
  await expect(page.getByTestId('verdict')).toContainText('It works', { timeout: 40_000 });
  testId = decodeURIComponent(page.url().split('/').pop()!);
  const t = (await call('GET', `/api/tests/${testId}`)).json as TestCase;
  expect(t.actions.at(-1)).toMatchObject({ type: 'assert', assertion: { kind: 'containsText' } });
});

test('the remembered password survives a restart, is sealed, and is never shown', async () => {
  await expect.poll(() => existsSync(path.join(dataDir, 'db.json')) && readFileSync(path.join(dataDir, 'db.json'), 'utf8').includes('"remembered": {\n    "test-')).toBe(true);
  expect(readFileSync(path.join(dataDir, 'db.json'), 'utf8')).not.toContain(SECRET);
  await server.close();
  await boot();
  // The port is new, so the site it was recorded on is too: the test moves with it, the password must not.
  const t = (await call('GET', `/api/tests/${testId}`)).json as TestCase;
  const old = JSON.stringify((await call('GET', `/api/tests/${testId}/passwords`)).json);
  expect(old).toContain('PASSWORD');
  expect(old).not.toContain(SECRET);
  const moved = JSON.parse(JSON.stringify(t.actions).replace(/localhost:\d+/g, `localhost:${server.port}`)) as Action[];
  await call('PUT', `/api/tests/${testId}`, { actions: moved });
  await call('POST', `/api/tests/${testId}/run`, { options: {} });
  const e = await finished(testId, 2);
  expect(e.status).toBe('failed');
  expect(e.steps.find((s) => s.status === 'failed')!.error).toContain('remembered for another site');
  expect(JSON.stringify(e)).not.toContain(SECRET);
  // Same site again: it is typed.
  const r = server.store.getRemembered(testId)!;
  expect(r.names).toHaveLength(1);
});

test('failures are explained in plain words, with a message to send on', async () => {
  await page.goto(`${base}/#/simple/check/${testId}`);
  await expect(page.getByTestId('verdict')).toContainText('needs a password it does not have');
  const broken = (await call('POST', '/api/tests', { name: 'Newsletter', workspaceId: 'default', actions: [
    { id: 'a', type: 'navigate', url: `${base}/fixtures/login.html`, timestamp: 1, pageAlias: 'page', metadata: {} },
    { id: 'b', type: 'assert', assertion: { kind: 'containsText', expected: 'Welcome back' }, target: { tagName: 'h1', role: 'heading', accessibleName: 'Sign in', selectors: [{ strategy: 'css', value: 'h1', score: 50 }] }, timeoutMs: 1000, timestamp: 2, pageAlias: 'page', metadata: {} },
  ] })).json as TestCase;
  await page.getByRole('link', { name: 'Back to start' }).click();
  await page.getByRole('button', { name: 'Check now: Newsletter' }).click();
  await expect(page.getByTestId('verdict')).toContainText('The page does not show “Welcome back”.', { timeout: 40_000 });
  await expect(page.getByTestId('verdict')).toContainText('Instead we saw: “Sign in”');
  await expect(page.getByAltText('The page when it stopped working')).toBeVisible();
  await page.getByText('Send this to whoever looks after the website').click();
  await expect(page.getByTestId('message-text')).toContainText('1. Open localhost');
  await page.getByRole('link', { name: 'Back to start' }).click();
  await expect(page.getByTestId('simple-checks')).toContainText('Did not work today at');
  await page.goto(`${base}/#/simple/check/${broken.id}`);
  await page.getByTestId('check-delete').click();
  await page.getByTestId('check-delete-yes').click();
  await expect(page.getByTestId('simple-checks')).not.toContainText('Newsletter');
});

test('"check it every day" makes a schedule, and the scheduled run knows the password', async () => {
  const s = (await call('POST', '/api/sessions', { url: `${base}/fixtures/login.html`, workspaceId: 'default' })).json;
  const t = (await call('GET', `/api/tests/${testId}`)).json as TestCase;
  await call('PUT', `/api/sessions/${s.id}/actions`, { actions: t.actions });
  // What the recorder does when a password is typed.
  const live = server.sessions.get(s.id)!;
  const secret = t.actions.find((a) => a.type === 'fill' && a.secretVariable) as { secretVariable: string };
  live.vault.set(secret.secretVariable, SECRET, base);
  const saved = (await call('POST', `/api/sessions/${s.id}/save`, { name: 'Daily sign in', rememberPasswords: true })).json as TestCase;
  await call('POST', `/api/sessions/${s.id}/stop`);

  await page.goto(`${base}/#/simple/check/${saved.id}`);
  await page.reload();
  await page.getByTestId('daily-open').click();
  await page.getByTestId('daily-time').fill('07:30');
  await page.getByTestId('daily-start').click();
  await expect(page.getByTestId('daily-on')).toContainText('Checked every day at 07:30');
  const [m] = (await call('GET', '/api/workspaces/default/monitors')).json;
  expect(m).toMatchObject({ target: { kind: 'test', testId: saved.id }, schedules: [{ cron: '30 7 * * *' }] });
  await call('POST', `/api/workspaces/default/monitors/${m.id}/runs`, {});
  await expect.poll(async () => (await call('GET', '/api/workspaces/default/monitors')).json[0].lastRun?.status, { timeout: 40_000 }).toBe('passed');
  expect(JSON.stringify((await call('GET', '/api/workspaces/default/monitor-runs')).json)).not.toContain(SECRET);

  // A copy does not get the password; forgetting it and deleting the test remove it.
  const copy = (await call('POST', `/api/tests/${saved.id}/clone`)).json as TestCase;
  expect((await call('GET', `/api/tests/${copy.id}/passwords`)).json.remembered).toBeNull();
  const w = (await call('POST', '/api/workspaces', { name: 'Other team' })).json;
  const shared = (await call('POST', `/api/tests/${saved.id}/share`, { workspaceId: w.id })).json as TestCase;
  expect(server.store.getRemembered(shared.id)).toBeUndefined();
  server.store.saveRemembered({ ...server.store.getRemembered(saved.id)!, testId: copy.id });
  await call('POST', `/api/tests/${copy.id}/share`, { workspaceId: w.id, mode: 'move' });
  expect(server.store.getRemembered(copy.id)).toBeUndefined();
  await call('PUT', '/api/workspaces/default/features', { features: { remember: false } });
  expect(server.store.getRemembered(saved.id)).toBeTruthy(); // kept, not used
  await call('PUT', '/api/workspaces/default/features', { features: { remember: true } });
  await page.getByTestId('password-card').getByRole('button', { name: 'Forget it' }).click();
  await expect.poll(() => server.store.getRemembered(saved.id)).toBeUndefined();
});

test('a remembered password opens for its own test and site only', () => {
  const r = server.store.getRemembered(testId)!;
  const t = server.store.getTest(testId)!;
  const keys = new LocalKeyProvider(dataDir);
  expect(Object.keys(openRemembered(keys, 'default', r, t))).toHaveLength(1);
  expect(openRemembered(keys, 'default', r, { ...t, id: 'test-other' })).toEqual({});
  expect(openRemembered(keys, 'default', r, { ...t, projectId: 'other' })).toEqual({});
  const v = new SecretVault();
  v.setBound('PW', 'hunter22', ['https://shop.example']);
  expect(v.get('PW')).toBeUndefined();
  expect(v.valueFor('PW', 'https://shop.example/login')).toBe('hunter22');
  for (const u of ['https://evil.example/', 'http://shop.example/', 'https://shop.example.evil.example/', 'about:blank', '']) expect(v.valueFor('PW', u), u).toBeUndefined();
  expect(v.mask('the hunter22 leaked')).not.toContain('hunter22');
});

test('plain wording', () => {
  const button: ElementTarget = { tagName: 'button', role: 'button', accessibleName: 'Pay now', selectors: [] };
  const a = (x: object) => ({ id: 'x', timestamp: 0, pageAlias: 'page', metadata: {}, ...x }) as unknown as Action;
  expect(plainAction(a({ type: 'navigate', url: 'https://www.example.com/' }))).toBe('Open example.com');
  expect(plainAction(a({ type: 'click', target: button }))).toBe('Click the “Pay now” button');
  expect(plainAction(a({ type: 'fill', value: '', secretVariable: 'PW', target: { tagName: 'input', role: 'textbox', accessibleName: 'Password', selectors: [] } }))).not.toContain('PW');
  expect(plainAction(a({ type: 'assert', assertion: { kind: 'visible', negate: true }, target: button }))).toBe('The “Pay now” button is not there');
  expect(plainAction(a({ type: 'wait', wait: 'timeout', ms: 1000 }))).toBe('Wait 1 second');
  const fail = (error: string, action = a({ type: 'click', target: button })) => plainFailure({ status: 'failed', logs: [], steps: [{ actionId: 'x', index: 0, status: 'failed', error }] }, [action]);
  expect(fail('net::ERR_NAME_NOT_RESOLVED at https://x')).toMatchObject({ blame: 'site', what: 'There is no website at this address right now.' });
  expect(fail('Element not found (tried 3 locators)').what).toBe('We could not find the “Pay now” button on the page.');
  expect(fail('something odd').blame).toBe('unknown');
  const msg = messageForFixer({ name: 'Pay', url: 'https://example.com', at: 0, actions: [a({ type: 'click', target: button })], failure: fail('Element not found') });
  expect(msg).toContain('1. Click the “Pay now” button');
});
