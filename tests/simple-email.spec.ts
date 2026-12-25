/**
 * Email from the simple view: an address and a password, no server settings,
 * and a real message before anything is kept. The studio's own API and mail
 * code run for real against a local mail server; only the server name in the
 * request is swapped, because public mail servers cannot be reached here.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { startServer } from '../src/server/index.js';
import { mailbox, plainMailError } from '../src/model/mailboxes.js';
import { FakeSmtp } from './fakeSmtp.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let smtp: FakeSmtp;
let browser: Browser;
test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-simple-email');
  rmSync(dataDir, { recursive: true, force: true });
  smtp = await new FakeSmtp().start();
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, featureDefaults: 'recommended', siteChecks: { tickMs: 0 }, integrations: { allowedHosts: [`127.0.0.1:${smtp.port}`], retryDelaysMs: [10] } });
  browser = await chromium.launch();
});
test.afterAll(async () => { await browser?.close(); await server?.close(); await smtp?.close(); });

test('an address and an app password are enough; a wrong one leaves nothing behind', async () => {
  const page = await browser.newPage();
  const asked: Array<Record<string, any>> = [];
  await page.route('**/api/workspaces/default/integrations', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    asked.push(structuredClone(body));
    Object.assign(body.config, { host: '127.0.0.1', port: String(smtp.port), security: 'none' });
    return route.continue({ postData: JSON.stringify(body) });
  });
  await page.goto(`http://localhost:${server.port}/#/simple`);
  await page.getByTestId('site-url').fill(`localhost:${server.port}/fixtures/login.html`);
  await page.getByTestId('site-start').click();
  await page.getByTestId('weekly-start').click({ timeout: 40_000 });
  await page.getByTestId('email-open').click();

  await page.getByTestId('email-address').fill('owner@hotmail.com');
  await expect(page.getByTestId('email-impossible')).toBeVisible();
  await expect(page.getByTestId('email-password')).toHaveCount(0);
  await page.getByTestId('email-address').fill('owner@bakery.example');
  await expect(page.getByTestId('email-host')).toBeVisible();
  await page.getByTestId('email-address').fill('owner@gmail.com');
  await expect(page.getByTestId('email-host')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Make one here' })).toHaveAttribute('href', /myaccount\.google\.com/);

  await page.getByTestId('email-password').fill('my own password');
  await page.getByTestId('email-password').press('Enter'); // must not submit the form around it
  await expect(page.getByRole('alert')).toContainText('Gmail did not accept the password. It has to be an app password');
  expect(server.store.listIntegrations('default')).toEqual([]);
  expect(server.store.listSiteWatches()).toEqual([]);

  await page.getByTestId('email-password').fill('good- pass word');
  await page.getByTestId('email-save').click();
  await expect(page.getByRole('checkbox', { name: 'Email to owner@gmail.com' })).toBeChecked();
  expect(asked.at(-1)).toMatchObject({ events: ['site.check'], config: { to: 'owner@gmail.com', host: 'smtp.gmail.com', port: '587', security: 'starttls', username: 'owner@gmail.com' } });
  expect(smtp.mails).toHaveLength(1);
  expect(smtp.mails[0].to.join()).toContain('owner@gmail.com');
  await page.getByTestId('weekly-confirm').click();
  await expect(page.getByTestId('weekly-on')).toContainText('We send a message only when something new is wrong');
  const [i] = server.store.listIntegrations('default');
  expect(server.store.listSiteWatches()[0].notify).toEqual([i.id]);
  expect(await page.content()).not.toContain('good-password');
});

test('which mailbox needs what', () => {
  expect(mailbox('A@Gmail.com')?.server?.host).toBe('smtp.gmail.com');
  expect(mailbox('a@yahoo.co.uk')?.server).toMatchObject({ port: '465', security: 'tls' });
  expect(mailbox('a@hotmail.co.uk')?.impossible).toBeTruthy();
  expect(mailbox('a@notgmail.com')).toEqual({ name: 'notgmail.com' });
  for (const x of ['', 'a', 'a@b', 'a@b.', 'a b@c.de']) expect(mailbox(x), x).toBeUndefined();
  expect(plainMailError(undefined, 'Cannot find the mail server mail.x.y', { name: 'x.y' })).toContain('could not reach');
  expect(plainMailError(550, 'Recipient a@b.c: the mail server answered 550 no such user', { name: 'x.y' })).toContain('no such user');
});
