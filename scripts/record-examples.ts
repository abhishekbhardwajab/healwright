/**
 * Regenerates examples/healwright-tests/*.json by recording real flows on the
 * bundled demo site, exactly as the studio does. The files are what a team
 * would export from the studio and commit for CI.
 *
 *   npx tsx scripts/record-examples.ts
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { startServer } from '../src/server/index.js';
import { RecorderSession } from '../src/recorder/RecorderSession.js';
import { closeBrowser } from '../src/recorder/browser.js';
import { withBaseUrl, exportTests } from '../src/ci/runner.js';
import type { Action, Assertion, TestCase } from '../src/model/actions.js';
import type { Locator, Page } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'examples/healwright-tests');
/** Where the examples say they were recorded: the studio's default address. */
const RECORDED_ON = 'http://localhost:3000';

const dataDir = path.join(ROOT, '.tmp/record-examples');
rmSync(dataDir, { recursive: true, force: true });
const server = await startServer({ port: 0, dataDir, ai: null, encryptAtRest: false });
const base = `http://localhost:${server.port}/fixtures`;

async function rec(act: (page: Page, s: RecorderSession) => Promise<void>) {
  const s = new RecorderSession({ artifactsDir: path.join(dataDir, 'artifacts'), uploadsDir: path.join(dataDir, 'uploads'), screencast: false });
  await s.start();
  try { await act(s.page, s); await settle(s); } finally { await s.stop(); }
  return s.actions;
}
async function settle(s: RecorderSession) {
  await new Promise((r) => setTimeout(r, 300));
  await (s as unknown as { queue: Promise<void> }).queue;
}
async function pick(s: RecorderSession, loc: Locator, assertion: Assertion) {
  await s.setMode('assert');
  const picked = new Promise<{ target: Action['target']; pageAlias: string; url: string }>((r) => s.once('pick', r));
  await loc.click();
  const p = await picked;
  s.addAction({ id: `assert-${Date.now()}`, type: 'assert', assertion, target: p.target, timestamp: Date.now(), pageAlias: p.pageAlias, metadata: { url: p.url } } as Action);
  await s.setMode('record');
}
const test = (id: string, name: string, actions: Action[]): TestCase =>
  withBaseUrl({ id, name, projectId: 'demo', createdAt: 0, updatedAt: 0, viewport: { width: 1280, height: 800 }, variables: {}, actions, startUrl: (actions[0] as { url?: string }).url }, RECORDED_ON);

const login = await rec(async (page, s) => {
  await s.navigate(`${base}/login.html`);
  await page.getByLabel('Username').click();
  await page.keyboard.type('test-user');
  await page.getByLabel('Password').click();
  await page.keyboard.type('s3cret!');
  await page.getByRole('button', { name: 'Login' }).click();
  await page.waitForURL(/dashboard/);
  await settle(s);
  await pick(s, page.getByRole('heading', { name: 'Dashboard' }), { kind: 'visible' });
  await pick(s, page.locator('#hello'), { kind: 'hasText', expected: 'Welcome, test-user' });
});

const search = await rec(async (page, s) => {
  await s.navigate(`${base}/search.html`);
  await page.getByPlaceholder('Search products').click();
  await page.keyboard.type('shoe');
  await page.keyboard.press('Enter');
  await page.getByRole('listitem').filter({ hasText: 'Blue shoe' }).getByRole('button').click();
  await settle(s);
  await pick(s, page.getByTestId('cart-count'), { kind: 'hasText', expected: '1' });
});

rmSync(OUT, { recursive: true, force: true });
const files = exportTests([
  { test: test('example-login', 'Sign in and see the dashboard', login), source: 'recorded' },
  { test: test('example-search', 'Search and add to cart', search), source: 'recorded' },
], OUT);
for (const f of files) console.log(path.relative(ROOT, f));
await server.close();
await closeBrowser();
