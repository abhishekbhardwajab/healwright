/**
 * Playwright connect on the grid: `chromium.connect('ws://<studio>/playwright')`
 * from Playwright clients, routed by client version, with sign-in, limits,
 * the session log, the network policy and healwright_executor.
 */
import { test, expect } from '@playwright/test';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { chromium } from 'playwright';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { bundledPlaywright, clientVersion, describeCall, playwrightServersFromEnv, safeLaunchOptions } from '../src/grid/playwright.js';
import { TMP, type Server } from './helpers.js';

const servers: Server[] = [];
test.afterAll(async () => { for (const s of servers) await s.close(); });
async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'gridpw-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  return { server, base: `http://localhost:${server.port}`, ws: `ws://localhost:${server.port}/playwright` };
}
const json = async (url: string, cookie?: string) => (await fetch(url, { headers: cookie ? { cookie } : {} })).json();
const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};
/** A raw upgrade attempt: the HTTP status and body the server answers with. */
const refused = (url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const ws = new WebSocket(url, { headers });
  ws.on('unexpected-response', (_req, res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b })); });
  ws.on('open', () => { ws.close(); reject(new Error('connected')); });
  ws.on('error', () => { /* reported through unexpected-response */ });
});
const PW = bundledPlaywright().version.split('.').slice(0, 2).join('.');

test('pieces: client version, call names, safe launch options, config', () => {
  expect(clientVersion('Playwright/1.65.2 (x64; ubuntu 24.04) python/3.13')).toBe('1.65');
  expect(clientVersion('curl/8')).toBeUndefined();
  expect(describeCall('fill', 'frame@1', { selector: '#p', value: 'hunter2' })).toEqual({ name: 'Fill', detail: '#p · 7 characters' });
  expect(describeCall('goto', 'frame@1', { url: 'https://u:pw@example.com/x' })).toEqual({ name: 'Open URL', detail: 'https://example.com/x' });
  expect(describeCall('expect', 'frame@1', { selector: 'h1', expression: 'to.be.visible', isNot: true }).detail).toBe('h1 to.be.visible (not)');
  expect(describeCall('somethingNew', 'page@2', {}).name).toBe('page.somethingNew');
  expect(safeLaunchOptions(JSON.stringify({ channel: 'chrome', executablePath: '/bin/sh', args: ['--no-sandbox'], env: { A: 1 }, slowMo: 99999, headless: true }))).toEqual({ channel: 'chrome', slowMo: 5000, headless: true });
  expect(safeLaunchOptions(JSON.stringify({ channel: '../evil' }))).toEqual({});
  expect(safeLaunchOptions('not json')).toEqual({});
  expect(playwrightServersFromEnv({ GRID_PLAYWRIGHT_SERVERS: '{"1.60":"ws://pw:3000/"}' })).toEqual({ '1.60': 'ws://pw:3000/' });
  expect(() => playwrightServersFromEnv({ GRID_PLAYWRIGHT_SERVERS: '{"latest":"x"}' })).toThrow(/version like/);
});

test('a Playwright client connects, runs, is logged; goto to cloud metadata is refused; the test sets the status', async () => {
  const { server, base, ws } = await boot('node');
  const status = await json(`${base}/api/grid/status`);
  expect(status.playwright).toEqual({ endpoint: '/playwright', versions: [PW] });
  const browser = await chromium.connect(ws, { headers: { 'x-healwright-options': JSON.stringify({ name: 'Login (Playwright)', build: 'pw-1' }) } });
  const page = await browser.newPage();
  await page.goto(`${base}/fixtures/login.html`);
  await page.getByLabel('Username').fill('test-user');
  await page.locator('#p').fill('top-secret-pw');
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.locator('#nope')).toHaveCount(0);
  await expect(page.goto('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/cloud metadata/);
  const running = await json(`${base}/api/grid/sessions?status=active`);
  expect(running).toEqual([expect.objectContaining({ node: 'playwright', name: 'Login (Playwright)', build: 'pw-1', live: true })]);
  await page.evaluate('healwright_executor: {"action":"setSessionStatus","arguments":{"status":"failed","reason":"Wrong total"}}');
  const det = await page.evaluate('healwright_executor: {"action":"getSessionDetails"}');
  expect(JSON.parse(String(det))).toMatchObject({ id: running[0].id, status: 'running' });
  await browser.close();
  await until(async () => (await json(`${base}/api/grid/sessions/${running[0].id}`)).session.status !== 'running');
  const d = await json(`${base}/api/grid/sessions/${running[0].id}`);
  expect(d.session).toMatchObject({ status: 'failed', reason: 'Wrong total', browserName: 'chromium', requested: { playwright: PW } });
  expect(d.session.browserVersion).toMatch(/^\d+\./);
  const names = d.commands.map((c: { name: string }) => c.name);
  expect(names).toEqual(expect.arrayContaining(['New context', 'Open URL', 'Fill', 'Click', 'Expect']));
  expect(JSON.stringify(d.commands)).not.toContain('top-secret-pw');
  expect(d.commands.find((c: { detail?: string }) => c.detail === '#p · 13 characters')).toBeTruthy();
  expect(d.commands.find((c: { error?: string }) => c.error?.startsWith('blocked:'))).toMatchObject({ name: 'Open URL', status: 400 });
  expect(server.grid!.status().running).toBe(0);
});

test('clients of another Playwright version are told which versions the grid runs', async () => {
  const { ws } = await boot('version');
  const r = await refused(ws, { 'User-Agent': 'Playwright/1.10.0 (x64) node/22' });
  expect(r.status).toBe(428);
  expect(r.body).toContain(`Playwright 1.10 is not on this grid. It runs Playwright ${PW}`);
  expect((await refused(ws, { 'User-Agent': 'curl/8' })).status).toBe(428);
  expect((await refused(ws, { 'User-Agent': `Playwright/${PW}.0 (x64) node/22`, 'x-playwright-browser': 'netscape' })).status).toBe(400);
});

test('sign-in, workspaces and limits apply; a stop from the dashboard or an idle timeout disconnects the client', async () => {
  const { base, ws } = await boot('auth', { auth: 'local', grid: { maxSessions: 1, queueTimeoutMs: 500, idleTimeoutMs: 1500 } });
  const api = async (method: string, url: string, body?: unknown, cookie?: string) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => undefined) as any, cookie: r.headers.getSetCookie().find((c) => c.startsWith('hw_session='))?.split(';')[0] };
  };
  const admin = (await api('POST', '/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' })).cookie!;
  const token = (await api('POST', '/api/auth/tokens', { name: 'pw' }, admin)).json.token as string;
  const ua = { 'User-Agent': `Playwright/${PW}.0 (x64) node/22` };
  expect((await refused(ws, ua)).status).toBe(401);
  expect((await refused(`${ws}?token=wrong`, ua)).status).toBe(401);
  expect((await refused(ws, { ...ua, Origin: 'https://evil.example' })).status).toBe(403);
  expect((await refused(ws, { ...ua, Authorization: `Bearer ${token}`, 'x-healwright-options': '{"workspace":"nope"}' })).body).toMatch(/No workspace "nope"/);

  const a = await chromium.connect(ws, { headers: { Authorization: `Bearer ${token}` } });
  const page = await a.newPage();
  await page.goto(`${base}/fixtures/index.html`);
  // Full: the next one waits, then is refused with the reason.
  const full = await refused(`${ws}?token=${token}`, ua);
  expect(full.status).toBe(503);
  expect(full.body).toMatch(/No free session within 0.5 s/);
  // Stopped from the dashboard: the client sees the browser disconnect.
  const [s] = (await api('GET', '/api/grid/sessions?status=active', undefined, admin)).json;
  const gone = new Promise((r) => a.on('disconnected', r));
  expect((await api('POST', `/api/grid/sessions/${s.id}/stop`, {}, admin)).json).toMatchObject({ status: 'stopped' });
  await gone;
  // Idle: no calls for longer than the idle limit ends the session.
  const b = await chromium.connect(`${ws}?token=${token}&name=idle`);
  const idle = new Promise((r) => b.on('disconnected', r));
  await idle;
  await until(async () => (await api('GET', '/api/grid/sessions?status=timeout', undefined, admin)).json.length === 1);
  const [last] = (await api('GET', '/api/grid/sessions?status=timeout', undefined, admin)).json;
  expect(last).toMatchObject({ name: 'idle', reason: 'No command for 1.5 s' });
});

test('a pinned Playwright version: a Python client of another version runs on its own server', async () => {
  const py = spawnSync('python3', ['-c', 'import playwright, os; print(os.path.dirname(playwright.__file__))'], { encoding: 'utf8' });
  const cli = py.status === 0 ? path.join(py.stdout.trim(), 'driver/package/cli.js') : '';
  test.skip(!cli || !existsSync(cli), 'needs playwright for Python');
  const v = (spawnSync('python3', ['-c', 'from importlib.metadata import version; print(version("playwright"))'], { encoding: 'utf8' }).stdout.trim().split('.').slice(0, 2).join('.'));
  test.skip(v === PW, 'the Python client has the same version as the bundled one');
  test.skip(!existsSync('/opt/google/chrome/chrome') && process.platform === 'linux', 'uses the installed Google Chrome (the other version\'s own browsers are not downloaded here)');
  const { base, ws } = await boot('pinned', { grid: { playwrightServers: { [v]: cli } } });
  expect((await json(`${base}/api/grid/status`)).playwright.versions).toEqual(expect.arrayContaining([v, PW]));
  const script = `
from playwright.sync_api import sync_playwright
import json
with sync_playwright() as p:
    b = p.chromium.connect('${ws}', headers={'x-playwright-launch-options': json.dumps({'channel': 'chrome'}), 'x-healwright-options': json.dumps({'name': 'Python pinned'})})
    page = b.new_page()
    page.goto('${base}/fixtures/login.html')
    page.get_by_label('Username').fill('ada')
    print('TITLE', page.title())
    page.evaluate('healwright_executor: {"action":"setSessionStatus","arguments":{"status":"passed"}}')
    b.close()
`;
  const out = await promisify(execFile)('python3', ['-c', script], { timeout: 120_000 });
  expect(out.stdout).toContain('TITLE Sign in');
  await until(async () => (await json(`${base}/api/grid/sessions`))[0]?.status === 'passed');
  const [s] = await json(`${base}/api/grid/sessions`);
  expect(s).toMatchObject({ name: 'Python pinned', browserName: 'chrome', requested: { playwright: v, launchOptions: { channel: 'chrome' } } });
});
