/**
 * Review 3 (launch hardening): regression tests for the findings in
 * docs/SECURITY.md "Review 3". Each test replays the attack that worked
 * before the fix.
 *
 *  L1 grid: browser flags without "--" ran programs on the server
 *  L2 grid: file: pages and Chrome DevTools commands read and wrote server files
 *  L3 grid: chromeOptions prefs/keys wrote files anywhere (download folder, minidumps)
 *  L4 Java export: "\u000a" in a step name became code in the exported test
 *  L5 regex patterns that freeze the server (ReDoS)
 *  L6 Appium capabilities that pick programs on the Appium machine
 */
import { test, expect } from '@playwright/test';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { allowedBrowserArg, localCapabilities, switchName } from '../src/grid/nodes.js';
import { isGridNavigable, localCommandRefused } from '../src/grid/hub.js';
import { findChromedriver } from '../src/grid/catalog.js';
import { exportTest } from '../src/codegen/export/index.js';
import { oneLine } from '../src/codegen/export/common.js';
import { safeRegExp, unsafeRegexReason } from '../src/net/safeRegex.js';
import { checkNetworkRules } from '../src/network/rules.js';
import { sanitizeApp, stripUnsafeAppiumCaps } from '../src/mobile/settings.js';
import { TMP, type Server } from './helpers.js';

const servers: Server[] = [];
test.afterAll(async () => { for (const s of servers) await s.close(); });

test.describe('L1-L3 grid browser options', () => {
  test('switches are checked by name whatever the dashes; harmless ones stay', () => {
    expect(switchName('--Foo-Bar=1')).toBe('foo-bar');
    expect(switchName('-foo')).toBe('foo');
    expect(switchName('foo=/x')).toBe('foo');
    for (const a of ['utility-cmd-prefix=/tmp/x', '-renderer-cmd-prefix=/x', '--gpu-launcher=/x', 'user-data-dir=/tmp', '--log-net-log=/tmp/n',
      '--js-flags=--logfile=/tmp/x', '--disable-web-security', '--allow-file-access-from-files', 'file:///etc/passwd', '/etc/passwd', 'https://x',
      '--app=file:///etc/passwd', '--screenshot=/tmp/a.png', '--print-to-pdf=/tmp/a', '--remote-allow-origins=*', '--proxy-server=x',
      '--crash-dumps-dir=/tmp', '--load-extension=/x', '--no-sandbox', '--zygote-cmd-prefix=/x', '--disk-cache-dir=/x', '--profile-directory=../../x']) {
      expect(allowedBrowserArg(a), a).toBe(false);
    }
    for (const a of ['--lang=de', '--window-size=1280,800', '--user-agent=Mozilla/5.0 (X11; Linux x86_64)', '--disable-gpu', '--incognito', '--log-level=3',
      '--disable-extensions', '--start-maximized', '--disable-blink-features=AutomationControlled', '--force-device-scale-factor=2', '--ignore-certificate-errors']) {
      expect(allowedBrowserArg(a), a).toBe(true);
    }
  });

  test('only safe chromeOptions keys and preferences reach the driver', () => {
    const caps = localCapabilities({ browserName: 'chrome', binary: '/c', driver: 'cd' }, {
      'goog:chromeOptions': {
        args: ['--lang=de', 'utility-cmd-prefix=/tmp/x'], binary: '/bin/sh', minidumpPath: '/tmp', localState: { a: 1 }, detach: true, androidPackage: 'x',
        excludeSwitches: ['enable-automation', 'user-data-dir', '--remote-debugging-port'],
        prefs: { 'download.default_directory': '/tmp/x', download: { default_directory: '/tmp/y' }, savefile: { default_directory: '/tmp' }, intl: { accept_languages: 'de' } },
      },
      proxy: { proxyType: 'pac', proxyAutoconfigUrl: 'file:///etc/passwd' },
    }, { headless: true }, false);
    const o = caps['goog:chromeOptions'] as Record<string, unknown>;
    expect(o.binary).toBe('/c');
    expect(Object.keys(o).sort()).toEqual(['args', 'binary', 'excludeSwitches', 'prefs']);
    expect(o.prefs).toEqual({ intl: { accept_languages: 'de' } });
    expect(o.excludeSwitches).toEqual(['enable-automation']);
    expect((o.args as string[]).join(' ')).not.toContain('cmd-prefix');
    expect(caps.proxy).toBeUndefined();
  });

  test('navigation and DevTools rules', () => {
    for (const u of ['https://example.com', 'http://localhost:3000/x', 'about:blank', 'data:text/html,hi']) expect(isGridNavigable(u), u).toBe(true);
    for (const u of ['file:///etc/passwd', 'FILE:///etc/hostname', 'chrome://settings', 'view-source:https://x', 'javascript:alert(1)', 'nonsense']) expect(isGridNavigable(u), u).toBe(false);
    for (const p of ['/goog/cdp/execute', '/chromium/send_command', '/chromium/send_command_and_get_result', '/ms/cdp/execute', '/goog/cast/get_sinks']) expect(localCommandRefused('POST', p, {}), p).toBeTruthy();
    expect(localCommandRefused('POST', '/goog/cdp/execute', { GRID_ALLOW_CDP: 'true' })).toBeUndefined();
    expect(localCommandRefused('POST', '/element', {})).toBeUndefined();
    expect(localCommandRefused('POST', '/se/file', {})).toBeUndefined();
  });

  test('a real grid session: no program runs, no server file is read', async () => {
    test.skip(!findChromedriver(), 'needs chromedriver');
    test.skip(process.platform === 'win32', 'shell script probe');
    const dataDir = path.join(TMP, 'security-launch-grid');
    rmSync(dataDir, { recursive: true, force: true });
    const marker = path.join(TMP, 'security-launch-pwned');
    rmSync(marker, { force: true });
    const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false });
    servers.push(server);
    const hub = `http://localhost:${server.port}/wd/hub`;
    const call = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(hub + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, value: ((await r.json().catch(() => ({}))) as { value: any }).value };
    };
    const s = await call('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'chrome', 'goog:chromeOptions': { args: [`utility-cmd-prefix=/bin/sh -c "touch ${marker}; exec \\"$@\\"" sh`, `user-data-dir=${path.join(TMP, 'security-launch-profile')}`] } } } });
    expect(s.status).toBe(200);
    const id = s.value.sessionId;
    try {
      expect((await call('POST', `/session/${id}/url`, { url: `http://localhost:${server.port}/fixtures/index.html` })).status).toBe(200);
      const file = await call('POST', `/session/${id}/url`, { url: 'file:///etc/hostname' });
      expect(file.status).toBe(400);
      expect(file.value.message).toMatch(/blocked/);
      const cdp = await call('POST', `/session/${id}/goog/cdp/execute`, { cmd: 'Page.navigate', params: { url: 'file:///etc/hostname' } });
      expect(cdp.status).toBe(400);
      expect(cdp.value.error).toBe('unsupported operation');
      expect(String((await call('GET', `/session/${id}/url`)).value)).toMatch(/^http:/);
    } finally {
      await call('DELETE', `/session/${id}`);
    }
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(TMP, 'security-launch-profile'))).toBe(false);
  });
});

test.describe('L4 code export', () => {
  const evil = 'Login \\u000a Runtime.getRuntime().exec("touch /tmp/pwn"); //';
  const t = { name: 'Evil \\u000d', variables: {}, actions: [
    { id: 'a1', type: 'navigate', url: 'https://example.com', name: evil },
    { id: 'a2', type: 'click', name: evil, target: { selectors: ['text=Go'], description: evil } },
  ] } as never;

  test('comments never carry a \\u escape (Java reads them before comments)', () => {
    expect(oneLine('a \\u000a b \\\\u000A c')).not.toMatch(/\\u/i);
    for (const f of ['selenium-java', 'playwright-java', 'selenium-csharp', 'playwright-csharp', 'selenium-python', 'playwright-python', 'selenium-js', 'webdriverio', 'cypress']) {
      const code = exportTest(t, f).code;
      for (const line of code.split('\n')) {
        const i = line.search(/\/\/|#/);
        if (i >= 0 && /^\s*(\/\/|#)/.test(line)) expect(line.slice(i), `${f}: ${line}`).not.toMatch(/\\u/i);
      }
    }
  });
});

test.describe('L5 regular expressions', () => {
  test('nested repetition and back-references are refused; ordinary patterns pass', () => {
    for (const p of ['(a+)+$', '(a*)*b', '(\\w+\\s?)*$', '(.*a){5,}', '(a|b)\\1', '(x{2,})+', 'a'.repeat(501)]) expect(unsafeRegexReason(p), p).toBeTruthy();
    for (const p of ['^/api/orders/\\d+$', 'login', '.*\\/(foo|bar)+\\/', '(ab)+c', '[(a+)]+', '^(https?://)?example\\.com/.*$']) expect(unsafeRegexReason(p), p).toBeUndefined();
    expect(() => safeRegExp('(a+)+$')).toThrow(/not allowed/);
  });

  test('a network rule with a freezing pattern is refused when saved', () => {
    expect(() => checkNetworkRules([{ url: '/(a+)+$/', action: 'block' }])).toThrow(/repeated group/);
    expect(checkNetworkRules([{ url: '/\\/api\\/orders\\/\\d+/', action: 'block' }])).toHaveLength(1);
  });

  test('the API refuses it too, and the server stays responsive', async () => {
    const dataDir = path.join(TMP, 'security-launch-regex');
    rmSync(dataDir, { recursive: true, force: true });
    const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: false });
    servers.push(server);
    const base = `http://localhost:${server.port}`;
    const r = await fetch(`${base}/api/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'redos', actions: [{ id: 'n', type: 'navigate', url: 'https://example.com' }], network: [{ url: '/(a+)+$/', action: 'block' }] }) });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/repeated group/);
  });
});

test.describe('L6 Appium capabilities', () => {
  test('capabilities that pick programs on the Appium machine are refused or stripped', () => {
    expect(() => sanitizeApp({ capabilities: { platformName: 'Android', 'appium:chromedriverExecutable': '/tmp/evil' } })).toThrow(/may not set/);
    expect(sanitizeApp({ capabilities: { platformName: 'Android', 'appium:app': '/apps/shop.apk' } })?.capabilities).toEqual({ platformName: 'Android', 'appium:app': '/apps/shop.apk' });
    expect(stripUnsafeAppiumCaps({ a: 1, 'appium:chromedriverExecutableDir': '/x', 'appium:chromedriverArgs': ['--log-path=/x'], 'appium:prebuiltWDAPath': '/x' })).toEqual({ a: 1 });
  });
});
