/**
 * Team features through the studio UI: first-run admin setup, joining from an
 * invite link, a viewer's read-only studio, comments on a step that reach a
 * teammate's open studio live, the activity feed, and sharing a test.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { ROOT, TMP, type Server } from './helpers.js';
import type { Action } from '../src/model/actions.js';

const PW = 'correct horse battery';
let server: Server;
let base: string;

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-ui-team');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, auth: 'local', rateLimit: false });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server.close(); });

async function api(page: Page, method: string, url: string, data?: unknown) {
  const r = await page.request.fetch(base + url, { method, data: data ?? {}, headers: { origin: base } });
  expect(r.status(), `${method} ${url}: ${await r.text()}`).toBe(200);
  return r.json();
}
async function newStudio(browser: Browser, url = '/') {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await ctx.newPage();
  await page.goto(base + url);
  return page;
}
async function signIn(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PW);
  await page.getByTestId('auth-submit').click();
}

test('a team works together in the studio', async ({ browser }) => {
  test.setTimeout(90_000);
  // 1. First run: the studio asks for the admin account.
  const admin = await newStudio(browser);
  await expect(admin.getByRole('heading', { name: 'Create the admin account' })).toBeVisible();
  await admin.getByLabel('Name').fill('Ada Admin');
  await signIn(admin, 'ada@example.com');
  await expect(admin.getByTestId('user-menu')).toHaveText(/Ada Admin/);
  await expect(admin.getByTestId('my-role')).toHaveText('owner');

  // Admin adds Ana (editor) and Vic (viewer) to a new workspace, and Ana's test is in it.
  const ws = await api(admin, 'POST', '/api/workspaces', { name: 'Checkout team' });
  const ana = await api(admin, 'POST', '/api/users', { name: 'Ana Editor', email: 'ana@example.com' });
  await api(admin, 'POST', `/api/workspaces/${ws.id}/members`, { email: 'ana@example.com', role: 'editor' });
  // Vic is added through the People and Members dialogs.
  await admin.getByTestId('user-menu').click();
  await admin.getByTestId('menu-people').click();
  await admin.getByTestId('person-email').fill('vic@example.com');
  await admin.getByTestId('person-add').click();
  const vicLink = await admin.getByTestId('invite-link').inputValue();
  expect(vicLink).toContain('/?invite=');
  await admin.getByRole('button', { name: 'Close' }).click();
  await admin.getByTestId('workspace-select').selectOption({ label: 'Checkout team' });
  await admin.getByTestId('members-btn').click();
  await admin.getByTestId('member-email').fill('vic@example.com');
  await admin.getByTestId('member-role').selectOption('viewer');
  await admin.getByTestId('member-add').click();
  await expect(admin.getByTestId('members')).toContainText('vic');
  await admin.getByRole('button', { name: 'Close' }).click();

  // 2. Ana joins from her invite link and creates a test.
  const anaPage = await newStudio(browser, ana.invitePath);
  await expect(anaPage.getByRole('heading', { name: 'Join your team' })).toBeVisible();
  await anaPage.getByLabel('Password').fill(PW);
  await anaPage.getByTestId('auth-submit').click();
  await expect(anaPage.getByTestId('user-menu')).toHaveText(/Ana Editor/);
  await anaPage.getByTestId('workspace-select').selectOption({ label: 'Checkout team' });
  await expect(anaPage.getByTestId('my-role')).toHaveText('editor');
  const steps = [
    { id: 's1', type: 'navigate', url: `${base}/fixtures/login.html`, pageAlias: 'page', timestamp: 1, metadata: { url: '' } },
    { id: 's2', type: 'click', target: { tagName: 'BUTTON', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Sign in' }, score: 90 }] }, pageAlias: 'page', timestamp: 2, metadata: { url: '' } },
  ] as Action[];
  const t = await api(anaPage, 'POST', '/api/tests', { name: 'Sign in flow', workspaceId: ws.id, actions: steps });
  await anaPage.reload();
  await anaPage.getByTestId('test-select').selectOption({ label: 'Sign in flow' });
  await expect(anaPage.getByTestId('step')).toHaveCount(2);

  // 3. Vic joins as a viewer: the studio is read-only for them.
  const vic = await newStudio(browser, new URL(vicLink).pathname + new URL(vicLink).search);
  await vic.getByLabel('Name').fill('Vic Viewer');
  await vic.getByLabel('Password').fill(PW);
  await vic.getByTestId('auth-submit').click();
  await vic.getByTestId('workspace-select').selectOption({ label: 'Checkout team' });
  await expect(vic.getByTestId('view-only')).toBeVisible();
  await expect(vic.getByTestId('record')).toBeDisabled();
  await vic.getByTestId('test-select').selectOption({ label: 'Sign in flow' });
  await expect(vic.getByTestId('run')).toBeDisabled();
  await expect(vic.getByTestId('share')).toBeDisabled();

  // 4. Vic comments on step 2; it shows up live in Ana's open studio.
  await vic.getByTestId('step').nth(1).hover();
  await vic.getByTestId('step').nth(1).getByRole('button', { name: 'Comment' }).click();
  await expect(vic.getByTestId('comment-step')).toHaveValue('s2');
  await vic.getByTestId('comment-input').fill('Use the test id here, the button text changes per locale');
  await vic.getByTestId('comment-send').click();
  await expect(vic.getByTestId('comment-body')).toHaveText(/test id here/);

  await expect(anaPage.getByTestId('step').nth(1).getByTestId('step-comments')).toHaveText('💬 1');
  await anaPage.getByTestId('step-comments').click();
  await expect(anaPage.getByTestId('comment')).toContainText('Vic Viewer');
  await anaPage.screenshot({ path: path.join(ROOT, 'docs/screenshots/team-comments.png') });
  await anaPage.getByTestId('comment').getByRole('button', { name: 'Resolve' }).click();
  await expect(anaPage.getByTestId('comment')).toHaveCount(0); // resolved ones are hidden by default
  await expect(anaPage.getByTestId('step-comments')).toHaveCount(0);

  // 5. Activity: who did what.
  await anaPage.getByTestId('tab-activity').click();
  await expect(anaPage.getByTestId('activity-item').first()).toContainText('Ana Editor resolved a comment');
  await expect(anaPage.getByTestId('activity')).toContainText('Vic Viewer commented on "Sign in flow"');
  await expect(anaPage.getByTestId('activity')).toContainText('Ada Admin added vic as viewer');
  await anaPage.screenshot({ path: path.join(ROOT, 'docs/screenshots/team-activity.png') });

  // 6. Ana shares a copy into her own workspace.
  const lab = await api(anaPage, 'POST', '/api/workspaces', { name: 'Ana lab' });
  await anaPage.reload();
  await anaPage.getByTestId('workspace-select').selectOption({ label: 'Checkout team' });
  await anaPage.getByTestId('test-select').selectOption({ label: 'Sign in flow' });
  await anaPage.getByTestId('share').click();
  await anaPage.getByTestId('share-target').selectOption({ label: 'Ana lab' });
  await anaPage.getByTestId('share-confirm').click();
  await expect.poll(async () => (await api(anaPage, 'GET', `/api/tests?workspaceId=${lab.id}`)).map((x: { name: string }) => x.name)).toEqual(['Sign in flow']);
  expect((await api(anaPage, 'GET', `/api/tests/${t.id}`)).projectId).toBe(ws.id);

  // 7. Signing out returns to the sign-in screen.
  await vic.getByTestId('user-menu').click();
  await vic.getByTestId('menu-signout').click();
  await expect(vic.getByRole('heading', { name: 'Sign in to healwright' })).toBeVisible();
});
