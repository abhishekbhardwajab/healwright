/**
 * Second security sweep (December 2026), covering the features added since the
 * first assessment: team sign-in, SSO, sharing, CI uploads, alerts, the Chrome
 * extension and code export.
 *
 *  S1  exported Playwright specs cannot be made to run code (codegen injection)
 *  S2  first-admin setup cannot take over an SSO administrator's account
 *  S3  the browsers never open cloud metadata endpoints; BROWSER_NETWORK=public
 *      keeps them off private networks altogether
 *  S4  browser viewports are clamped (memory exhaustion)
 *  S5  IPv6 forms that hide a private IPv4 address are refused by the SSRF guard
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { startServer } from '../src/server/index.js';
import { isPrivateAddress } from '../src/net/address.js';
import { assertNavigable } from '../src/net/navigation.js';
import { assertRequestAllowed, blockedReason, browserNetworkFromEnv, guardContext } from '../src/net/browserGuard.js';
import { SecretVault } from '../src/recorder/secrets.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { TMP, toTest } from './helpers.js';
import type { Action, TestCase } from '../src/model/actions.js';

const dir = (name: string) => { const d = path.join(TMP, 'sweep-' + name); rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); return d; };

// ---------------------------------------------------------------------------
// S1: code injection through exported specs
// ---------------------------------------------------------------------------
test.describe('S1 code export cannot be hijacked', () => {
  const PAYLOAD = 'globalThis.__pwned = (globalThis.__pwned || 0) + 1';
  const step = (type: string, extra: object) => ({ id: `s${Math.random()}`, type, timestamp: 0, pageAlias: 'page', metadata: { url: '' }, ...extra }) as unknown as Action;
  const target = (extra: object = {}) => ({ tagName: 'BUTTON', selectors: [{ strategy: 'css', value: '#x', score: 1 }], ...extra });

  /** Each case smuggles code through one field that reaches the generated source. */
  const CASES: Record<string, Action[]> = {
    'CR in a step name ends the // comment': [step('reload', { name: `x\r${PAYLOAD}` })],
    'U+2028 in a step name': [step('reload', { name: `x ${PAYLOAD}` })],
    'wait milliseconds': [step('wait', { wait: 'timeout', ms: `0); ${PAYLOAD}; (1` })],
    'scroll coordinates': [step('scroll', { x: `0); ${PAYLOAD}; (0`, y: 0 })],
    'page alias': [step('reload', { pageAlias: `page; ${PAYLOAD}; page` })],
    'popup variable': [step('click', { target: target(), signals: { popup: `p1 = 1; ${PAYLOAD}; const p2` } })],
    'dialog response': [step('click', { target: target(), signals: { dialog: { type: 'alert', message: '', response: `accept(); ${PAYLOAD}; dialog.accept` } } })],
    'download file name': [step('click', { target: target(), signals: { download: { suggestedFilename: `a\n${PAYLOAD}` } } })],
    'secret variable name': [step('fill', { target: target(), value: '', secretVariable: `X); ${PAYLOAD}; (process.env.Y` })],
    'regex assertion': [step('assert', { assertion: { kind: 'url', expected: `\\/); ${PAYLOAD}; (/`, regex: true } })],
    'wait for URL pattern': [step('wait', { wait: 'url', urlPattern: `x\\/); ${PAYLOAD}; (/` })],
    'count assertion': [step('assert', { target: target(), assertion: { kind: 'count', expected: `1); ${PAYLOAD}; (1` } })],
    'nth option': [step('click', { target: { tagName: 'A', selectors: [{ strategy: 'css', value: 'a', score: 1, options: { nth: `0); ${PAYLOAD}; (0` } }] } })],
    'tag name without selectors': [step('click', { target: { tagName: `a'); ${PAYLOAD}; ('`, selectors: [] } })],
    'CR inside a quoted value': [step('navigate', { url: `https://x.test/\r${PAYLOAD}` })],
    'template literal with variables': [step('fill', { target: target(), value: '${user}\\`); ' + PAYLOAD + '; (`' })],
    'template ${...} expression': [step('fill', { target: target(), value: '${user}${' + PAYLOAD + '}' })],
    'unsupported type': [step(`x\n${PAYLOAD}`, {})],
  };

  /** Runs the generated spec body against a stub `page` that accepts any call. */
  async function execute(code: string) {
    const stub: unknown = new Proxy(function () {}, {
      get: (_t, k) => (k === 'then' ? undefined : stub),
      apply: () => stub,
    });
    const g = globalThis as { __pwned?: number };
    delete g.__pwned;
    const ts = await import('typescript');
    const js = ts.transpileModule(code.replace(/^import .*$/m, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }, reportDiagnostics: true });
    const body = js.outputText.replace(/^"use strict";?/, '');
    const running: Promise<void>[] = [];
    try {
      // eslint-disable-next-line no-new-func
      await new Function('test', 'expect', 'process', `return (async () => { ${body} })()`)(
        (_n: string, fn: (a: { page: unknown }) => Promise<void>) => { running.push(fn({ page: stub })); }, stub, { env: {} },
      );
      await Promise.allSettled(running);
    } catch { /* a stubbed call may throw; what matters is whether the payload ran */ }
    return g.__pwned ?? 0;
  }

  for (const [name, actions] of Object.entries(CASES)) {
    test(name, async () => {
      const t = { name: 'Injection', actions, variables: { user: 'ada' } } as Pick<TestCase, 'name' | 'actions' | 'variables'>;
      const code = generatePlaywrightTest(t);
      expect(await execute(code), code).toBe(0);
    });
  }

  test('the test name and variables are quoted too, and the result parses', async () => {
    const t = { name: `x'); ${PAYLOAD}; ('\r`, variables: { [`a\r${PAYLOAD}`]: `v'\r ` }, actions: [step('reload', {})] } as Pick<TestCase, 'name' | 'actions' | 'variables'>;
    const code = generatePlaywrightTest(t);
    // Syntax only: a parse error is what a broken-out string would produce.
    const ts = await import('typescript');
    const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.ES2022, true);
    expect((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics, code).toEqual([]);
    expect(await execute(code), code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// S2: first-admin setup vs. SSO accounts
// ---------------------------------------------------------------------------
test.describe('S2 first-admin setup', () => {
  test('cannot set a password on an SSO administrator from this machine', async () => {
    const server = await startServer({ port: 0, dataDir: dir('setup'), auth: 'local', setupToken: 'operator-secret-123', ai: null });
    try {
      const base = `http://localhost:${server.port}`;
      // An administrator who signs in with Google (AUTH_ADMINS), so no password yet.
      server.store.saveUser({ id: 'user_boss', name: 'Boss', email: 'boss@example.com', admin: true, identities: ['oidc:https://accounts.google.com|g-boss'], createdAt: Date.now() });
      const post = (body: object) => fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const me = await (await fetch(base + '/api/auth/me')).json();
      expect(me.needsSetup).toBe(false);

      const takeover = await post({ name: 'Mallory', email: 'boss@example.com', password: 'mallory-password-1' });
      expect(takeover.status).toBe(409);
      const fresh = await post({ name: 'Mallory', email: 'mallory@example.com', password: 'mallory-password-1' });
      expect(fresh.status).toBe(409);
      expect(server.store.getCredential('user_boss')).toBeUndefined();

      // The operator can still finish setup with SETUP_TOKEN.
      const ok = await post({ name: 'Boss', email: 'boss@example.com', password: 'boss-password-12', setupToken: 'operator-secret-123' });
      expect(ok.status).toBe(200);
      expect(server.store.getCredential('user_boss')).toBeTruthy();
    } finally { await server.close(); }
  });

  test('a wrong setup token is refused', async () => {
    const server = await startServer({ port: 0, dataDir: dir('setup-token'), auth: 'local', setupToken: 'operator-secret-123', ai: null });
    try {
      server.store.saveUser({ id: 'user_sso', name: 'Sso', email: 'sso@example.com', identities: ['oidc:x|1'], createdAt: Date.now() });
      const r = await fetch(`http://localhost:${server.port}/api/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'M', email: 'm@example.com', password: 'mallory-password-1', setupToken: 'operator-secret-12X' }) });
      expect(r.status).toBe(409);
    } finally { await server.close(); }
  });
});

// ---------------------------------------------------------------------------
// S3: what the browsers may reach
// ---------------------------------------------------------------------------
test.describe('S3 browser network guard', () => {
  test('cloud metadata is refused in every mode; private hosts only in public mode', () => {
    for (const u of ['http://169.254.169.254/latest/meta-data/', 'http://metadata.google.internal/computeMetadata/v1/', 'http://[fd00:ec2::254]/', 'http://METADATA.google.internal./']) {
      expect(() => assertNavigable(u), u).toThrow(/metadata/);
    }
    expect(() => assertNavigable('http://localhost:3000/')).not.toThrow();
    expect(() => assertNavigable('http://10.0.0.5/')).not.toThrow();
    const pub = { mode: 'public' as const, allowedHosts: ['staging.corp:8443'] };
    expect(blockedReason('http://localhost:3000/', pub)).toMatch(/this server/);
    expect(blockedReason('http://10.0.0.5/', pub)).toMatch(/private/);
    expect(blockedReason('http://[::ffff:127.0.0.1]/', pub)).toMatch(/private/);
    expect(blockedReason('https://staging.corp:8443/', pub)).toBeUndefined();
    expect(blockedReason('https://example.com/', pub)).toBeUndefined();
    expect(browserNetworkFromEnv({ BROWSER_NETWORK: 'public', BROWSER_ALLOWED_HOSTS: 'a, b' })).toEqual({ mode: 'public', allowedHosts: ['a', 'b'] });
    expect(() => browserNetworkFromEnv({ BROWSER_NETWORK: 'open' })).toThrow();
  });

  test('public mode blocks a public page from framing or redirecting to the server itself', async () => {
    const server = await startServer({ port: 0, dataDir: dir('guard'), ai: null });
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext();
      await guardContext(ctx, { mode: 'public' });
      const page = await ctx.newPage();
      const err = await page.goto(`http://127.0.0.1:${server.port}/fixtures/index.html`).then(() => null, (e: Error) => e.message);
      expect(err).toMatch(/ERR_BLOCKED_BY_CLIENT/);
      // A name that resolves to loopback is caught by the DNS check.
      const err2 = await page.goto(`http://localhost:${server.port}/fixtures/index.html`).then(() => null, (e: Error) => e.message);
      expect(err2).toMatch(/ERR_BLOCKED_BY_CLIENT/);
      // Allow-listed hosts still work.
      const ctx2 = await browser.newContext();
      await guardContext(ctx2, { mode: 'public', allowedHosts: [`127.0.0.1:${server.port}`] });
      const p2 = await ctx2.newPage();
      expect((await p2.goto(`http://127.0.0.1:${server.port}/fixtures/index.html`))?.status()).toBe(200);
    } finally { await browser.close(); await server.close(); }
  });

  test('a replayed navigate step to cloud metadata fails before the browser goes there', async () => {
    const t = toTest('metadata', [{ id: 'n', type: 'navigate', url: 'http://169.254.169.254/latest/meta-data/iam/', pageAlias: 'page', timestamp: 0, metadata: { url: '' } } as Action]);
    const e = await new ReplayEngine(t, { screenshots: 'off' }, { artifactsDir: dir('replay') }).run();
    expect(e.status).toBe('failed');
    expect(e.steps[0].error).toMatch(/metadata/);
  });

  test('API steps follow the same policy: metadata always refused, private hosts refused in public mode', async () => {
    await expect(assertRequestAllowed('http://169.254.169.254/latest/meta-data/', { mode: 'default' })).rejects.toThrow(/metadata/);
    await expect(assertRequestAllowed('http://127.0.0.1:1/', { mode: 'default' })).resolves.toBeUndefined();
    await expect(assertRequestAllowed('http://10.0.0.5/api', { mode: 'public' })).rejects.toThrow(/private/);
    await expect(assertRequestAllowed('http://localhost:3000/api', { mode: 'public' })).rejects.toThrow(/this server/);
    await expect(assertRequestAllowed('http://10.0.0.5/api', { mode: 'public', allowedHosts: ['10.0.0.5'] })).resolves.toBeUndefined();
    const server = await startServer({ port: 0, dataDir: dir('api-guard'), ai: null });
    try {
      const api = { id: 'a', type: 'api', request: { method: 'GET', url: `http://127.0.0.1:${server.port}/api/status` }, asserts: [], pageAlias: 'page', timestamp: 0, metadata: { url: '' } } as unknown as Action;
      const t = toTest('api-guard', [api]);
      const e = await new ReplayEngine(t, { screenshots: 'off' }, { artifactsDir: dir('api-guard-run'), vault: new SecretVault(), network: { mode: 'public' } }).run();
      expect(e.status).toBe('failed');
      expect(e.steps[0].error).toMatch(/Request blocked/);
    } finally { await server.close(); }
  });
});

// ---------------------------------------------------------------------------
// S4: viewport clamping
// ---------------------------------------------------------------------------
test('S4 imported and edited tests cannot ask for a giant viewport', async () => {
  const server = await startServer({ port: 0, dataDir: dir('viewport'), ai: null });
  try {
    const base = `http://localhost:${server.port}`;
    const j = (m: string, p: string, body: object) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const t = await j('POST', '/api/tests', { name: 'Huge', actions: [], viewport: { width: 1e7, height: 1e7 } });
    expect(t.viewport).toEqual({ width: 4000, height: 4000 });
    const u = await j('PUT', `/api/tests/${t.id}`, { viewport: { width: 'x', height: -5 } });
    expect(u.viewport).toEqual({ width: 4000, height: 200 });
  } finally { await server.close(); }
});

// ---------------------------------------------------------------------------
// S5: IPv6 spellings of private IPv4 addresses
// ---------------------------------------------------------------------------
test('S5 the SSRF guard sees through IPv4-compatible, 6to4 and Teredo addresses', () => {
  for (const ip of ['::127.0.0.1', '::7f00:1', '::ffff:0:127.0.0.1', '2002:7f00:1::', '2002:a9fe:a9fe::', '2001:0:4136:e378::1', 'fe80::1%eth0']) expect(isPrivateAddress(ip), ip).toBe(true);
  for (const ip of ['2002:0808:0808::', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect(isPrivateAddress(ip), ip).toBe(false);
});

// ---------------------------------------------------------------------------
// Found by the load test (scripts/load-test.ts)
// ---------------------------------------------------------------------------
test.describe('load-test fixes', () => {
  test('the store reaches disk while saves never stop (throttle, not debounce)', async () => {
    const { JsonFileStore } = await import('../src/store/Store.js');
    const { readFileSync } = await import('node:fs');
    const d = dir('throttle');
    const store = new JsonFileStore(d);
    const t = toTest('Autosaved', []);
    const until = Date.now() + 600;
    let i = 0;
    // A save every 10 ms: a debounce would never fire until they stop.
    while (Date.now() < until) { t.name = `Autosaved ${i++}`; store.saveTest(t); await new Promise((r) => setTimeout(r, 10)); }
    const onDisk = JSON.parse(readFileSync(path.join(d, 'db.json'), 'utf8'));
    expect(onDisk.tests[t.id]?.name).toMatch(/^Autosaved \d+$/);
    store.flushNow();
  });

  test('password checks do not block other requests', async () => {
    const { hashPasswordAsync, verifyPasswordAsync, verifyPassword, hashPassword } = await import('../src/team/auth.js');
    const h = await hashPasswordAsync('correct horse battery');
    expect(await verifyPasswordAsync('correct horse battery', h)).toBe(true);
    expect(await verifyPasswordAsync('wrong', h)).toBe(false);
    // Same format both ways, so existing hashes keep working.
    expect(verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPasswordAsync('pw-1234567890', hashPassword('pw-1234567890'))).toBe(true);
    // Absurd cost parameters in a stored hash are refused instead of allocating gigabytes.
    expect(await verifyPasswordAsync('x', h.replace(/^scrypt\$16384\$/, 'scrypt$1073741824$'))).toBe(false);
    // While a hash is computed, timers still fire (it runs off the event loop).
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    // Long enough for several ticks of a coarse clock: Windows timers fire only every 16 ms or so.
    const until = Date.now() + 400;
    while (Date.now() < until) await Promise.all([1, 2, 3, 4].map(() => verifyPasswordAsync('correct horse battery', h)));
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
  });
});
