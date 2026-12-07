/**
 * The Chrome extension signs in with single sign-on: the real extension in
 * Chromium opens the studio's SSO flow with chrome.identity.launchWebAuthFlow,
 * gets an API token, uses it, and signs out (revoking it).
 */
import { test, expect } from '@playwright/test';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { googleConnector } from '../src/team/sso/oidc.js';
import { buildExtension } from '../scripts/build-extension.js';
import { readResult, startUrl } from '../extension/src/sso.js';
import { startFakeIdp, type FakeIdp } from './fake-idp.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let idp: FakeIdp;
let ctx: BrowserContext | undefined;
let base: string;

test.beforeAll(async () => {
  idp = await startFakeIdp('google');
  const dataDir = path.join(TMP, 'ext-sso');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({
    port: 0, dataDir, ai: null, rateLimit: false, auth: 'sso',
    sso: { connectors: [googleConnector({ clientId: idp.clientId, clientSecret: idp.clientSecret, issuer: idp.base })], policy: { allowedDomains: ['example.com'] } },
  });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await ctx?.close(); await server?.close(); await idp?.close(); });

test('result URL parsing and start URL', () => {
  expect(startUrl('https://hw.example.com', 'google', { redirectUri: 'https://x.chromiumapp.org/sso', state: 's1', challenge: 'c' }))
    .toBe('https://hw.example.com/api/auth/sso/google/start?client=extension&redirect_uri=https%3A%2F%2Fx.chromiumapp.org%2Fsso&state=s1&code_challenge=c&code_challenge_method=S256');
  expect(readResult('https://x.chromiumapp.org/sso?code=abc&state=s1', 's1')).toBe('abc');
  expect(() => readResult('https://x.chromiumapp.org/sso?code=abc&state=other', 's1')).toThrow(/did not match/);
  expect(() => readResult('https://x.chromiumapp.org/sso?error=not_invited&state=s1', 's1')).toThrow(/Ask an administrator/);
  expect(() => readResult(undefined, 's1')).toThrow(/cancelled/);
});

test('options page: sign in with Google, record config works, sign out revokes the token', async () => {
  const extDir = await buildExtension(path.join(TMP, 'extension-build-sso'));
  ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, viewport: { width: 1000, height: 800 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const isOptions = (p: Page) => p.url().endsWith('/options.html');
  await expect.poll(() => ctx!.pages().some(isOptions), { timeout: 10_000 }).toBe(true);
  const options = ctx.pages().find(isOptions)!;
  await options.waitForLoadState();
  await options.getByTestId('server-url').fill(base);
  await options.getByTestId('auth-sso').check();
  await expect(options.getByTestId('sso-google')).toHaveText('Google', { timeout: 15_000 })
    .catch(async (e) => { throw new Error(`${(e as Error).message}\nSSO status now: ${await options.getByTestId('sso-status').textContent()}`); });

  // Someone the server does not know is refused, with the reason.
  idp.nextUser = { sub: 'g-eve', email: 'eve@elsewhere.test', email_verified: true };
  await options.getByTestId('sso-google').click();
  await expect(options.getByTestId('sso-status')).toHaveText(/do not have an account on this server/);

  idp.nextUser = { sub: 'g-ana', email: 'ana@example.com', email_verified: true, name: 'Ana Example' };
  await options.getByTestId('sso-google').click();
  await expect(options.getByTestId('sso-status')).toContainText('Signed in as Ana Example (ana@example.com) with Google');
  await expect(options.getByTestId('status')).toContainText('Connected as Ana Example');
  await options.screenshot({ path: path.join(ROOT, 'docs/screenshots/extension-sso.png') });

  const user = server.store.findUserByEmail('ana@example.com')!;
  const tokens = () => server.store.listTokens(user.id).filter((t) => t.kind === 'api');
  expect(tokens()).toHaveLength(1);
  expect(tokens()[0].name).toBe('Chrome extension (Google)');
  // The saved settings carry the session, so the recorder (background) uses it.
  const cfg = await options.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ t: 'config' }));
  expect(cfg.ok).toBe(true);
  expect(cfg.data.config.user.name).toBe('Ana Example');
  expect(cfg.data.settings.sso.token).toBe('••••'); // never shown to the popup

  await options.getByTestId('sso-signout').click();
  await expect(options.getByTestId('sso-google')).toBeVisible();
  await expect.poll(() => tokens().length).toBe(0);
});
