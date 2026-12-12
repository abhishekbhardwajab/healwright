/**
 * healwright grid: the W3C WebDriver hub at /wd/hub. Real WebDriver clients
 * (Selenium for Python when installed; a raw W3C client otherwise) drive real
 * browsers through it; mobile sessions go through a relay to a fake Appium
 * server. Covers sign-in, workspaces, quotas and the queue, idle timeouts,
 * browser/version selection, the session log, screenshots, video and the
 * dashboard API.
 */
import os from 'node:os';
import { test, expect } from '@playwright/test';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { pickBrowser, parseCatalog, type GridBrowser } from '../src/grid/catalog.js';
import { capabilityCandidates, safeCaps } from '../src/grid/hub.js';
import { localCapabilities, relaysFromEnv } from '../src/grid/nodes.js';
import { gridToken } from '../src/grid/routes.js';
import { commandDetail, commandName } from '../src/grid/commands.js';
import { findChromedriver } from '../src/grid/catalog.js';
import { startFakeAppium } from './fake-appium.js';
import { TMP, type Server } from './helpers.js';

const PW = 'correct horse battery';
const servers: Server[] = [];
const closers: Array<() => unknown> = [];
test.afterAll(async () => { for (const s of servers) await s.close(); for (const c of closers) await c(); });

async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'grid-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  return { server, dataDir, base: `http://localhost:${server.port}` };
}

/** A bare W3C WebDriver client: exactly what any language binding sends. */
class Wd {
  constructor(readonly hub: string, readonly auth?: string) {}
  sessionId = '';
  async call(method: string, p: string, body?: unknown) {
    const r = await fetch(this.hub + p, {
      method,
      headers: { 'content-type': 'application/json', ...(this.auth ? { authorization: this.auth } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await r.json().catch(() => ({})) as { value: any };
    return { status: r.status, value: json.value, headers: r.headers };
  }
  async start(alwaysMatch: Record<string, unknown>, firstMatch?: Record<string, unknown>[]) {
    const r = await this.call('POST', '/session', { capabilities: { alwaysMatch, ...(firstMatch ? { firstMatch } : {}) } });
    if (r.status === 200) this.sessionId = r.value.sessionId;
    return r;
  }
  cmd(method: string, p: string, body?: unknown) { return this.call(method, `/session/${this.sessionId}${p}`, body); }
  quit() { return this.cmd('DELETE', ''); }
}
const basic = (user: string, pass: string) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};

const hasDriver = !!findChromedriver();
const pythonSelenium = spawnSync('python3', ['-c', 'import selenium'], { stdio: 'ignore' }).status === 0;
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

test.describe('pieces', () => {
  test('capabilities: alwaysMatch + firstMatch, legacy desiredCapabilities', () => {
    expect(capabilityCandidates({ capabilities: { alwaysMatch: { browserName: 'chrome' }, firstMatch: [{ browserVersion: '1' }, { browserVersion: '2' }] } }))
      .toEqual([{ browserName: 'chrome', browserVersion: '1' }, { browserName: 'chrome', browserVersion: '2' }]);
    expect(capabilityCandidates({ desiredCapabilities: { browserName: 'firefox' } })).toEqual([{ browserName: 'firefox' }]);
    expect(capabilityCandidates(undefined)).toEqual([{}]);
  });

  test('browser and version selection: names, channels, latest, latest-N, prefixes', () => {
    const list: GridBrowser[] = [
      { browserName: 'chrome', version: '158.0.1.2', channel: 'stable', binary: '/c158', driver: 'd' },
      { browserName: 'chrome', version: '159.0.3.4', channel: 'beta', binary: '/c159', driver: 'd' },
      { browserName: 'chrome', version: '131.0.6778.85', binary: '/c131', driver: 'd' },
      { browserName: 'MicrosoftEdge', version: '157.0.1', channel: 'stable', binary: '/e', driver: 'e' },
      { browserName: 'chromium', version: '160.0.0.1', binary: '/pw', driver: 'd' },
    ];
    const pick = (n?: string, v?: string) => { const r = pickBrowser(list, n, v); return 'browser' in r ? r.browser.binary : r.error; };
    expect(pick('chrome')).toBe('/c158'); // stable when there is one
    expect(pick('chrome', 'latest')).toBe('/c158');
    expect(pick('chrome', 'beta')).toBe('/c159');
    expect(pick('chrome', '131')).toBe('/c131');
    expect(pick('chrome', '131.0.6778')).toBe('/c131');
    expect(pick('chrome', 'latest-1')).toBe('/c158');
    expect(pick('Google Chrome', '159')).toBe('/c159');
    expect(pick('edge')).toBe('/e');
    expect(pick('msedge', 'stable')).toBe('/e');
    expect(pick('chromium')).toBe('/pw');
    expect(pick('chrome', '99')).toMatch(/No chrome 99 on this grid\. Available: chrome 158\.0\.1\.2 \(stable\), chrome 159/);
    expect(pick('firefox')).toMatch(/No firefox on this grid/);
    // Only Playwright's Chromium installed: "chrome" still gets a browser.
    expect('browser' in pickBrowser([list[4]], 'chrome')).toBe(true);
    expect(() => parseCatalog('{"x":1}')).toThrow(/JSON array/);
    expect(() => parseCatalog('[{"browserName":"chrome"}]')).toThrow(/binary and driver/);
  });

  test('the driver gets the server\'s binary and flags; flags that reach outside the session are dropped', () => {
    const caps = localCapabilities({ browserName: 'chromium', binary: '/pw/chrome', driver: 'cd' }, {
      browserName: 'chrome', browserVersion: '158', 'healwright:options': { name: 'x' }, 'se:foo': 1, webSocketUrl: true,
      'goog:chromeOptions': { args: ['--lang=de', '--user-data-dir=/etc', '--remote-debugging-port=9', '--proxy-server=http://evil', '--headless'], debuggerAddress: 'x:1', extensions: ['AAAA'], prefs: { a: 1 } },
      'ms:edgeOptions': { args: [] },
    }, { headless: true, browserArgs: ['--host-resolver-rules=MAP metadata ~NOTFOUND'] }, true);
    const o = caps['goog:chromeOptions'] as { args: string[]; binary: string; prefs: unknown; debuggerAddress?: string; extensions?: unknown };
    expect(caps.browserName).toBe('chrome');
    expect(caps.browserVersion).toBeUndefined();
    expect(caps['healwright:options']).toBeUndefined();
    expect(caps['se:foo']).toBeUndefined();
    expect(caps.webSocketUrl).toBeUndefined();
    expect(caps['ms:edgeOptions']).toBeUndefined();
    expect(o.binary).toBe('/pw/chrome');
    expect(o.prefs).toEqual({ a: 1 });
    expect(o.debuggerAddress).toBeUndefined();
    expect(o.extensions).toBeUndefined();
    expect(o.args).toContain('--lang=de');
    expect(o.args).toContain('--headless=new');
    expect(o.args).toContain('--host-resolver-rules=MAP metadata ~NOTFOUND');
    expect(o.args.join(' ')).not.toMatch(/user-data-dir|remote-debugging|proxy-server|--headless(?!=new)/);
    expect(o.args).not.toContain('--no-sandbox'); // kept on: GRID_CHROMIUM_SANDBOX=true
    const dflt = localCapabilities({ browserName: 'chrome', binary: '/c', driver: 'cd' }, {}, { headless: false }, false)['goog:chromeOptions'] as { args: string[] };
    expect(dflt.args).toContain('--no-sandbox'); // off by default, like Playwright
    expect(dflt.args).not.toContain('--headless=new');
  });

  test('grid credentials: Basic with the token as password (or user), or Bearer; secrets never logged', () => {
    const req = (authorization?: string) => ({ headers: { authorization } }) as never;
    expect(gridToken(req(basic('ada', 'hwt_abc')))).toBe('hwt_abc');
    expect(gridToken(req(basic('hwt_abc', '')))).toBe('hwt_abc');
    expect(gridToken(req('Bearer hwt_x'))).toBe('hwt_x');
    expect(gridToken(req())).toBeUndefined();
    expect(commandDetail('POST', '/element/abc/value', { text: 'hunter2' })).toBe('7 characters');
    expect(commandDetail('POST', '/url', { url: 'https://u:pw@example.com/a' })).toBe('https://example.com/a');
    expect(commandName('POST', '/element/abc/click')).toBe('Click');
    expect(commandName('DELETE', '')).toBe('End session');
    expect(commandName('POST', '/appium/device/lock')).toBe('POST /appium/device/lock');
    expect(safeCaps({ 'appium:password': 'x', 'goog:chromeOptions': { extensions: ['a'] }, 'cloud:options': { accessKey: 'k' } }))
      .toEqual({ 'appium:password': '••••', 'goog:chromeOptions': { extensions: '1 extension(s)' }, 'cloud:options': { accessKey: '••••' } });
    expect(relaysFromEnv({ APPIUM_URL: 'http://127.0.0.1:4723' })).toEqual([{ name: 'appium', url: 'http://127.0.0.1:4723', match: { platformName: ['android', 'ios'] } }]);
    expect(() => relaysFromEnv({ GRID_RELAYS: '[{"name":"x y","url":"http://a"}]' })).toThrow(/needs a name/);
  });
});

test.describe('browser sessions', () => {
  test.skip(!hasDriver, 'needs chromedriver (CHROMEDRIVER, CHROMEWEBDRIVER or on the PATH)');

  test('a raw W3C client: session log, screenshots, video, executor, dashboard API', async () => {
    const { server, base } = await boot('raw');
    const wd = new Wd(`${base}/wd/hub`);
    expect((await wd.call('GET', '/status')).value).toMatchObject({ ready: true, maxSessions: Math.max(4, 2 * os.cpus().length) });
    const r = await wd.start({ browserName: 'chrome', 'healwright:options': { name: 'Checkout smoke', build: 'build-7', project: 'shop' }, 'goog:chromeOptions': { args: ['--lang=en-US'] } });
    expect(r.status).toBe(200);
    expect(r.value.capabilities.browserName).toMatch(/chrome/i);
    expect(r.value.capabilities['goog:chromeOptions']?.debuggerAddress).toBeUndefined();
    expect(r.value.capabilities['healwright:options']).toMatchObject({ sessionId: wd.sessionId, node: 'local', name: 'Checkout smoke' });

    expect((await wd.cmd('POST', '/url', { url: `${base}/fixtures/login.html` })).status).toBe(200);
    expect((await wd.cmd('GET', '/title')).value).toBe('Sign in');
    const u = (await wd.cmd('POST', '/element', { using: 'css selector', value: '#u' })).value[ELEMENT];
    await wd.cmd('POST', `/element/${u}/value`, { text: 'test-user' });
    const pw = (await wd.cmd('POST', '/element', { using: 'css selector', value: '#p' })).value[ELEMENT];
    await wd.cmd('POST', `/element/${pw}/value`, { text: 'top-secret-pw' });
    const miss = await wd.cmd('POST', '/element', { using: 'css selector', value: '#nope' });
    expect(miss.status).toBe(404);
    expect(miss.value.error).toBe('no such element');
    const bad = await wd.cmd('POST', `/element/does-not-exist/click`, {});
    expect(bad.status).toBeGreaterThanOrEqual(400);
    // Cloud metadata is refused before the browser goes there.
    const meta = await wd.cmd('POST', '/url', { url: 'http://169.254.169.254/latest/meta-data/' });
    expect(meta.status).toBe(400);
    expect(meta.value.message).toMatch(/metadata/);
    // A session status and notes from the test.
    expect((await wd.cmd('POST', '/execute/sync', { script: 'healwright_executor: {"action":"annotate","arguments":{"data":"Signed in","level":"info"}}', args: [] })).status).toBe(200);
    expect((await wd.cmd('POST', '/execute/sync', { script: 'healwright_executor: {"action":"setSessionStatus","arguments":{"status":"failed","reason":"Price was wrong"}}', args: [] })).status).toBe(200);
    expect((await wd.cmd('POST', '/execute/sync', { script: 'healwright_executor: {"action":"nope"}', args: [] })).value.message).toMatch(/Unknown healwright_executor action/);
    const details = await wd.cmd('POST', '/execute/sync', { script: 'healwright_executor: {"action":"getSessionDetails"}', args: [] });
    expect(details.value).toMatchObject({ id: wd.sessionId, name: 'Checkout smoke', status: 'running' });
    // Visible in the dashboard while it runs.
    const running = await (await fetch(`${base}/api/grid/sessions?status=active`)).json();
    expect(running).toEqual([expect.objectContaining({ id: wd.sessionId, live: true, build: 'build-7' })]);
    await new Promise((r) => setTimeout(r, 1200)); // a little video
    expect((await wd.quit()).status).toBe(200);
    expect((await wd.cmd('GET', '/title')).value.error).toBe('invalid session id');

    const d = await (await fetch(`${base}/api/grid/sessions/${wd.sessionId}`)).json();
    const withVideo = server.grid!.status().video; // needs ffmpeg
    expect(d.session).toMatchObject({ status: 'failed', reason: 'Price was wrong', name: 'Checkout smoke', build: 'build-7', project: 'shop', node: 'local', live: false, ...(withVideo ? { video: 'video.webm' } : {}) });
    expect(d.session.browserVersion).toMatch(/^\d+\./);
    expect(d.session.annotations).toEqual([expect.objectContaining({ text: 'Signed in', level: 'info' })]);
    // "no such element" on a find is a normal wait miss, not an error; the bad click is.
    expect(d.session.errors).toBe(2);
    const names = d.commands.map((c: { name: string }) => c.name);
    expect(names.slice(0, 7)).toEqual(['Open URL', 'Get title', 'Find element', 'Type', 'Find element', 'Type', 'Find element']);
    expect(names.at(-1)).toBe('End session');
    expect(JSON.stringify(d.commands)).not.toContain('top-secret-pw');
    expect(d.commands.find((c: { name: string; detail?: string }) => c.name === 'Type' && c.detail === '13 characters')).toBeTruthy();
    expect(d.commands.find((c: { path: string }) => c.path === '/url').screenshot).toMatch(/^shot-\d+\.png$/);
    expect(d.commands.find((c: { error?: string }) => c.error?.startsWith('invalid argument'))?.error).toMatch(/metadata/);
    const shot = d.commands.find((c: { screenshot?: string }) => c.screenshot).screenshot;
    const png = Buffer.from(await (await fetch(`${base}/api/grid/sessions/${wd.sessionId}/screenshots/${shot}`)).arrayBuffer());
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect((await fetch(`${base}/api/grid/sessions/${wd.sessionId}/screenshots/..%2Fsession.json`)).status).toBe(404);
    if (withVideo) {
      const video = await fetch(`${base}/api/grid/sessions/${wd.sessionId}/video`);
      expect(video.headers.get('content-type')).toBe('video/webm');
      const webm = Buffer.from(await video.arrayBuffer());
      expect(webm.readUInt32BE(0)).toBe(0x1a45dfa3); // EBML header
      expect(webm.length).toBeGreaterThan(2000);
    }
    expect(server.grid!.status().running).toBe(0);
  });

  test('picks the browser and version the client asks for, and says what exists when it cannot', async () => {
    const { server, base } = await boot('versions');
    const wd = new Wd(`${base}/wd/hub`);
    const [b] = server.grid!.browsers();
    if (!b.version) { await wd.start({ browserName: b.browserName }); await wd.quit(); } // Windows: learnt from the first session
    expect(b.version).toMatch(/^\d+\./);
    const major = b.version!.split('.')[0];
    const ok = await wd.start({ browserName: b.browserName, browserVersion: major });
    expect(ok.status).toBe(200);
    expect(ok.value.capabilities.browserVersion.split('.')[0]).toBe(major);
    await wd.quit();
    const none = await wd.start({ browserName: 'chrome', browserVersion: '12' });
    expect(none.status).toBe(500);
    expect(none.value.error).toBe('session not created');
    expect(none.value.message).toMatch(/Available: /);
    // firstMatch: the first entry this grid can serve wins.
    const fm = await wd.start({}, [{ browserName: 'safari' }, { browserName: b.browserName }]);
    expect(fm.status).toBe(200);
    await wd.quit();
    expect((await wd.start({ browserName: 'chrome', platformName: process.platform === 'win32' ? 'mac' : 'windows' })).value.message).toMatch(/This grid runs browsers on/);
    expect((await wd.start({ platformName: 'Android' })).value.message).toMatch(/No Appium relay for Android/);
    const sessions = await (await fetch(`${base}/api/grid/sessions?status=error`)).json();
    expect(sessions.length).toBe(0); // refused before a slot was taken: nothing to show
  });

  test('Selenium for Python runs against the grid unchanged', async () => {
    test.skip(!pythonSelenium, 'needs python3 with selenium');
    const { base } = await boot('python');
    const script = `
from selenium import webdriver
from selenium.webdriver.common.by import By
o = webdriver.ChromeOptions()
o.set_capability('healwright:options', {'name': 'Python login', 'build': 'py-1'})
d = webdriver.Remote(command_executor='${base}/wd/hub', options=o)
try:
    d.get('${base}/fixtures/login.html')
    d.find_element(By.ID, 'u').send_keys('test-user')
    d.find_element(By.ID, 'p').send_keys('s3cret!')
    d.find_element(By.CSS_SELECTOR, 'button').click()
    handles = d.window_handles
    d.switch_to.new_window('tab')
    d.get('${base}/fixtures/index.html')
    d.switch_to.window(handles[0])
    print('TITLE', d.title)
    d.execute_script('healwright_executor: {"action":"setSessionStatus","arguments":{"status":"passed"}}')
finally:
    d.quit()
`;
    const out = await promisify(execFile)('python3', ['-c', script], { timeout: 120_000 });
    expect(out.stdout).toMatch(/TITLE /);
    const [s] = await (await fetch(`${base}/api/grid/sessions?build=py-1`)).json();
    expect(s).toMatchObject({ name: 'Python login', status: 'passed', node: 'local' });
    const d = await (await fetch(`${base}/api/grid/sessions/${s.id}`)).json();
    expect(d.commands.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(['Open URL', 'New window', 'Switch to window', 'End session']));
  });
});

test.describe('relays, quotas and sign-in', () => {
  test('mobile sessions go to the Appium relay; the hub logs them the same', async () => {
    const appium = await startFakeAppium();
    closers.push(() => appium.close());
    const { base } = await boot('relay', { grid: { relays: [{ name: 'appium', url: appium.url, match: { platformName: ['android', 'ios'] } }] } });
    const wd = new Wd(`${base}/wd/hub`);
    const r = await wd.start({ platformName: 'Android', 'appium:automationName': 'UiAutomator2', 'appium:app': '/apps/demo.apk', 'healwright:options': { name: 'Android login' } });
    expect(r.status).toBe(200);
    expect(r.value.capabilities).toMatchObject({ platformName: 'Android', 'appium:deviceName': 'Fake Pixel', 'healwright:options': { node: 'appium' } });
    expect(appium.caps.at(-1)).toMatchObject({ platformName: 'Android', 'appium:app': '/apps/demo.apk' });
    expect(appium.caps.at(-1)!['healwright:options']).toBeUndefined();
    const els = await wd.cmd('POST', '/elements', { using: 'id', value: 'username' });
    expect(els.status).toBe(200);
    expect(els.value.length).toBe(1);
    await wd.cmd('POST', '/appium/device/lock', {});
    await wd.quit();
    const d = await (await fetch(`${base}/api/grid/sessions/${wd.sessionId}`)).json();
    expect(d.session).toMatchObject({ node: 'appium', status: 'done', platformName: 'Android' });
    expect(d.commands.map((c: { name: string }) => c.name)).toEqual(['Find elements', 'POST /appium/device/lock', 'End session']);
  });

  test('session limits: the queue waits for a free slot, then gives up; idle sessions end', async () => {
    const appium = await startFakeAppium();
    closers.push(() => appium.close());
    const { server, base } = await boot('quota', { grid: { maxSessions: 1, queueTimeoutMs: 800, idleTimeoutMs: 2500, relays: [{ name: 'appium', url: appium.url, match: { platformName: ['android'] } }] } });
    const a = new Wd(`${base}/wd/hub`);
    const b = new Wd(`${base}/wd/hub`);
    expect((await a.start({ platformName: 'android' })).status).toBe(200);
    // Full: the second request waits, then fails with a clear message.
    const t0 = Date.now();
    const full = await b.start({ platformName: 'android' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
    expect(full.value.message).toMatch(/No free session within 0.8 s: this grid runs 1 session\(s\) at once/);
    // A waiting request gets the slot as soon as the first session ends.
    await a.cmd('GET', '/source'); // still in use: not idle
    const waiting = b.start({ platformName: 'android' });
    await until(() => server.grid!.status().queued === 1);
    await a.quit();
    expect((await waiting).status).toBe(200);
    // No commands for longer than the idle limit: the hub ends it.
    await until(async () => (await (await fetch(`${base}/api/grid/sessions/${b.sessionId}`)).json()).session.status === 'timeout', 10_000);
    const gone = await b.cmd('GET', '/title');
    expect(gone.value).toMatchObject({ error: 'invalid session id' });
    expect(gone.value.message).toMatch(/has ended \(timeout: No command for 2.5 s\)/);
    expect(server.grid!.status().running).toBe(0);
  });

  test('sign-in: API token in the remote URL; sessions stay in their workspace; viewers cannot start or stop', async () => {
    const appium = await startFakeAppium();
    closers.push(() => appium.close());
    const { base } = await boot('auth', { auth: 'local', grid: { maxSessionsPerUser: 1, queueTimeoutMs: 300, relays: [{ name: 'appium', url: appium.url, match: { platformName: ['android'] } }] } });
    const api = async (method: string, url: string, body?: unknown, cookie?: string) => {
      const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json().catch(() => undefined) as any, cookie: r.headers.getSetCookie().find((c) => c.startsWith('hw_session='))?.split(';')[0] };
    };
    const admin = (await api('POST', '/api/auth/setup', { name: 'Ada Admin', email: 'ada@example.com', password: PW })).cookie!;
    const people: Record<string, { cookie: string; token: string }> = {};
    const ws = (await api('POST', '/api/workspaces', { name: 'Mobile team' }, admin)).json;
    for (const [key, role] of [['ana', 'editor'], ['vic', 'viewer'], ['out', '']] as const) {
      const u = (await api('POST', '/api/users', { name: key, email: `${key}@example.com` }, admin)).json;
      const cookie = (await api('POST', '/api/auth/accept-invite', { code: u.inviteCode, password: PW })).cookie!;
      if (role) expect((await api('POST', `/api/workspaces/${ws.id}/members`, { email: `${key}@example.com`, role }, admin)).status).toBe(200);
      people[key] = { cookie, token: (await api('POST', '/api/auth/tokens', { name: 'grid' }, cookie)).json.token };
    }
    const hub = `${base}/wd/hub`;
    const anon = await new Wd(hub).start({ platformName: 'android' });
    expect(anon.status).toBe(401);
    expect(anon.headers.get('www-authenticate')).toMatch(/Basic/);
    expect((await new Wd(hub, basic('ana', 'wrong')).call('GET', '/status')).status).toBe(401);
    const ana = new Wd(hub, basic('ana@example.com', people.ana.token));
    expect((await ana.call('GET', '/status')).status).toBe(200);
    // Ana names her team's workspace; the session belongs to it.
    expect((await ana.start({ platformName: 'android', 'healwright:options': { workspace: 'Mobile team', name: 'Ana run' } })).status).toBe(200);
    // One session per person: her second request waits and gives up.
    expect((await new Wd(hub, basic('', people.ana.token)).start({ platformName: 'android' })).value.message).toMatch(/1 per person/);
    // Viewers cannot start sessions in the workspace; nobody can name a workspace they are not in.
    const vic = new Wd(hub, `Bearer ${people.vic.token}`);
    expect((await vic.start({ platformName: 'android', 'healwright:options': { workspace: ws.id } })).status).toBe(403);
    const out = new Wd(hub, basic('out', people.out.token));
    expect((await out.start({ platformName: 'android', 'healwright:options': { workspace: ws.id } })).value.message).toMatch(/No workspace/);
    // Somebody else's session id is "invalid" for them, through the hub and the dashboard API.
    out.sessionId = ana.sessionId;
    expect((await out.cmd('GET', '/source')).value.error).toBe('invalid session id');
    vic.sessionId = ana.sessionId;
    expect((await vic.cmd('GET', '/source')).value.error).toBe('invalid session id');
    expect((await api('GET', `/api/grid/sessions/${ana.sessionId}`, undefined, people.out.cookie)).status).toBe(404);
    expect((await api('GET', '/api/grid/sessions', undefined, people.out.cookie)).json).toEqual([]);
    // The viewer sees it, but cannot stop it; the editor can.
    // (Her refused second request is listed too, with why it failed.)
    const seen = (await api('GET', '/api/grid/sessions', undefined, people.vic.cookie)).json;
    expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({ id: ana.sessionId, workspaceId: ws.id, live: true }), expect.objectContaining({ status: 'error', reason: expect.stringMatching(/1 per person/) })]));
    expect((await api('POST', `/api/grid/sessions/${ana.sessionId}/stop`, {}, people.vic.cookie)).status).toBe(403);
    const stopped = await api('POST', `/api/grid/sessions/${ana.sessionId}/stop`, {}, people.ana.cookie);
    expect(stopped.json).toMatchObject({ status: 'stopped', reason: 'Stopped by ana' });
    expect((await ana.cmd('GET', '/source')).value.message).toMatch(/has ended \(stopped/);
    const acts = (await api('GET', `/api/workspaces/${ws.id}/activity`, undefined, admin)).json.map((e: { action: string }) => e.action);
    expect(acts).toContain('grid.session.stopped');
    expect((await api('DELETE', `/api/grid/sessions/${ana.sessionId}`, undefined, people.ana.cookie)).status).toBe(200);
    expect((await api('GET', `/api/grid/sessions/${ana.sessionId}`, undefined, people.ana.cookie)).status).toBe(404);
  });

  test('clients that offer an HTTP/2 upgrade (Java) get a normal HTTP/1.1 answer', async () => {
    const appium = await startFakeAppium();
    closers.push(() => appium.close());
    const { server } = await boot('h2c', { grid: { relays: [{ name: 'appium', url: appium.url, match: { platformName: ['android'] } }] } });
    const { connect } = await import('node:net');
    const raw = (req: string) => new Promise<string>((resolve) => {
      const sock = connect(server.port, '127.0.0.1', () => sock.write(req));
      let out = '';
      sock.on('data', (d) => { out += d; });
      sock.on('close', () => resolve(out));
    });
    const body = JSON.stringify({ capabilities: { alwaysMatch: { platformName: 'android' } } });
    const res = await raw(`POST /wd/hub/session HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAEAAEAAAAIAAAABAAMAAABkAAQBAAAAAAUAAEAA\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    expect(res).toMatch(/^HTTP\/1\.1 200/);
    expect(JSON.parse(res.slice(res.indexOf('\r\n\r\n') + 4)).value.sessionId).toMatch(/^[a-f0-9]{32}$/);
    // The studio API answers the same way.
    const api = await raw('GET /api/grid/status HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAEAAEAAAAIAAAAB\r\n\r\n');
    expect(api).toMatch(new RegExp(`^HTTP/1\\.1 200[\\s\\S]*"maxSessions":${Math.max(4, 2 * os.cpus().length)}`));
    // Other upgrades than WebSocket on /ws are refused.
    expect(await raw('GET /wd/hub/status HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\n\r\n')).toBe('');
    await server.grid!.close();
  });

  test('GRID off: no WebDriver endpoint', async () => {
    const { base } = await boot('off', { grid: false });
    expect((await fetch(`${base}/wd/hub/session`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(404);
    expect((await (await fetch(`${base}/api/status`)).json()).grid).toEqual({ enabled: false });
  });

  test('sessions left running when the server stopped show as interrupted after a restart', async () => {
    const { dataDir } = await boot('restart');
    const f = path.join(dataDir, 'grid', 'default', 'abc123');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(f, { recursive: true });
    writeFileSync(path.join(f, 'session.json'), JSON.stringify({ id: 'abc123', tenant: 'default', workspaceId: 'default', userId: 'local', status: 'running', node: 'local', requested: {}, createdAt: 1, commands: 0, errors: 0, screenshots: 0 }));
    const again = await startServer({ port: 0, dataDir, ai: null, rateLimit: false });
    servers.push(again);
    const [s] = await (await fetch(`http://localhost:${again.port}/api/grid/sessions`)).json();
    expect(s).toMatchObject({ id: 'abc123', status: 'error', reason: 'The server restarted during the session' });
    expect(existsSync(path.join(f, 'session.json'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(f, 'session.json'), 'utf8')).status).toBe('running'); // only rewritten when it changes
  });
});
