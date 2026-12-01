/**
 * Single sign-on in a real browser: the studio's "Sign in with Google" button
 * goes to the (fake) provider on another site and comes back signed in, so the
 * state cookie (SameSite=Lax) and session cookie (SameSite=Strict) work across
 * the cross-site redirects. Also: a refused sign-in shows why, and passwords
 * and SSO side by side.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { googleConnector, microsoftConnector } from '../src/team/sso/oidc.js';
import { startFakeIdp, type FakeIdp } from './fake-idp.js';
import { ROOT, TMP, type Server } from './helpers.js';

const servers: Server[] = [];
const idps: FakeIdp[] = [];
test.beforeAll(() => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
});
test.afterAll(async () => {
  for (const s of servers) await s.close();
  for (const i of idps) await i.close();
});

async function boot(name: string, cfg: Partial<ServerConfig>) {
  const dataDir = path.join(TMP, 'ui-sso-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  // The studio on "localhost", the provider on "127.0.0.1": two different sites, as in real life.
  return { server, base: `http://localhost:${server.port}` };
}

test('sign in with Google or Microsoft from the studio', async ({ browser }) => {
  const g = await startFakeIdp('google');
  const m = await startFakeIdp('microsoft');
  idps.push(g, m);
  const T1 = '11111111-1111-1111-1111-111111111111';
  const { base } = await boot('both', {
    auth: 'sso',
    sso: {
      connectors: [
        googleConnector({ clientId: g.clientId, clientSecret: g.clientSecret, issuer: g.base }),
        microsoftConnector({ clientId: m.clientId, clientSecret: m.clientSecret, authority: m.base, tenant: T1 }),
      ],
      policy: { allowedDomains: ['example.com'], admins: ['ada@example.com'] },
    },
  });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();

  await page.goto(base + '/');
  await expect(page.getByRole('heading', { name: 'Sign in to healwright' })).toBeVisible();
  await expect(page.getByTestId('sso-google')).toHaveText('Sign in with Google');
  await expect(page.getByTestId('sso-microsoft')).toHaveText('Sign in with Microsoft');
  await expect(page.getByLabel('Password')).toHaveCount(0); // SSO only
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/sso-signin.png') });

  // Someone from another domain is refused, and told why.
  g.nextUser = { sub: 'g-eve', email: 'eve@elsewhere.test', email_verified: true, name: 'Eve' };
  await page.getByTestId('sso-google').click();
  await expect(page.getByTestId('sso-error')).toHaveText(/do not have an account here yet/);
  expect(new URL(page.url()).search).toBe(''); // the error code is cleaned from the address bar

  // The admin signs in with Google and lands in the studio.
  g.nextUser = { sub: 'g-ada', email: 'ada@example.com', email_verified: true, name: 'Ada Admin' };
  await page.getByTestId('sso-google').click();
  await expect(page.getByTestId('user-menu')).toHaveText(/Ada Admin/);
  await page.getByTestId('user-menu').click();
  await page.getByTestId('menu-people').click();
  await expect(page.getByTestId('people')).toContainText('Ada Admin · admin · SSO');
  await page.keyboard.press('Escape');

  // Sign out, then a colleague signs in with Microsoft (single tenant: email trusted).
  await page.goto(base + '/');
  await page.getByTestId('user-menu').click();
  await page.getByTestId('menu-signout').click();
  await expect(page.getByTestId('sso-microsoft')).toBeVisible();
  m.nextUser = { sub: 'm-bo', tid: T1, email: 'bo@example.com', name: 'Bo Microsoft' };
  await page.getByTestId('sso-microsoft').click();
  await expect(page.getByTestId('user-menu')).toHaveText(/Bo Microsoft/);
  await ctx.close();
});

test('passwords and SSO side by side (AUTH_MODE=local)', async ({ browser }) => {
  const g = await startFakeIdp('google');
  idps.push(g);
  const { base } = await boot('mixed', { auth: 'local', sso: { connectors: [googleConnector({ clientId: g.clientId, clientSecret: g.clientSecret, issuer: g.base })], policy: { allowedDomains: ['example.com'] } } });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(base + '/');
  await page.getByLabel('Name').fill('Ada Admin');
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByTestId('auth-submit').click();
  await expect(page.getByTestId('user-menu')).toHaveText(/Ada Admin/);
  await page.getByTestId('user-menu').click();
  await page.getByTestId('menu-signout').click();

  // The sign-in page now offers both; Google with Ada's verified email opens her password account.
  await expect(page.getByLabel('Password')).toBeVisible();
  await expect(page.getByTestId('sso-google')).toBeVisible();
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/sso-signin-mixed.png') });
  g.nextUser = { sub: 'g-ada', email: 'ada@example.com', email_verified: true };
  await page.getByTestId('sso-google').click();
  await expect(page.getByTestId('user-menu')).toHaveText(/Ada Admin/);
  await ctx.close();
});
