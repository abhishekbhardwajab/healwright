/** Fast first load and lists that stay quick with thousands of entries: compression, caching, the code editor on demand, paging. */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { RunOutcome, RunRecord } from '../src/insights/types.js';
import type { Action, TestCase } from '../src/model/actions.js';
import type { TestListItem } from '../src/model/testList.js';
import { newestFirst, pageOf, parseCursor, type Cursor } from '../src/store/page.js';
import { bootServer, ROOT } from './helpers.js';

const NOW = Date.now(), HOUR = 3_600_000;
const outcomes: RunOutcome[] = ['passed', 'passed', 'failed', 'flaky'];
const run = (i: number, over: Partial<RunRecord> = {}): RunRecord => ({
  id: `run-${String(i).padStart(4, '0')}`, workspaceId: 'default', testId: `t${i % 125}`, testName: `Test ${i % 125}`, source: i % 5 ? 'studio' : 'ci', outcome: outcomes[i % 4],
  // Five runs share each moment, as the tests of one CI upload can.
  startedAt: NOW - Math.floor(i / 5) * HOUR, finishedAt: NOW, durationMs: 1000, attempts: 1, steps: [], heals: [], ...over,
});
const RUNS = Array.from({ length: 250 }, (_, i) => run(i));
const step = (url: string) => ({ id: 'a', type: 'navigate', url, timestamp: 1, pageAlias: 'page', metadata: { url } }) as unknown as Action;

let ctx: Awaited<ReturnType<typeof bootServer>>, api: string;
test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  ctx = await bootServer('paging');
  api = `http://localhost:${ctx.server.port}`;
  for (const r of RUNS) ctx.server.store.saveRun(r);
  for (let i = 0; i < 125; i++) ctx.server.store.saveTest({ id: `t${i}`, name: `Test ${i}`, projectId: 'default', createdAt: 1, updatedAt: 1, viewport: { width: 1280, height: 800 }, variables: { note: 'x'.repeat(200) }, actions: [step(`https://example.com/${i}`), step('https://example.com/next')] } as TestCase);
});
test.afterAll(async () => { await ctx.server.close(); });

/** Raw request: fetch would decompress and hide the encoding. */
const raw = (url: string, encoding: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; bytes: number }>((resolve, reject) => {
  http.get(url, { headers: { 'accept-encoding': encoding } }, (r) => { let bytes = 0; r.on('data', (d) => { bytes += d.length; }); r.on('end', () => resolve({ status: r.statusCode!, headers: r.headers, bytes })); }).on('error', reject);
});
async function pages<T>(url: string, between?: () => void) {
  const all: T[][] = [];
  for (let cursor: string | null = ''; cursor !== null;) {
    const r: Response = await fetch(url + (cursor ? `&cursor=${cursor}` : ''));
    expect(r.status).toBe(200);
    all.push(await r.json() as T[]);
    cursor = r.headers.get('x-next-cursor');
    between?.(); between = undefined;
  }
  return all;
}

test('pages: no item is repeated or missed, also with equal times and new items arriving', () => {
  const items: Cursor[] = Array.from({ length: 23 }, (_, i) => ({ at: Math.floor(i / 4), id: `x_${i}` })).sort(newestFirst);
  const first = pageOf(items, (x) => x, 10);
  const later = [{ at: 99, id: 'new' }, ...items].filter((x) => x.id !== first.items[9].id); // one arrived, the last one seen was deleted
  const second = pageOf(later, (x) => x, 10, parseCursor(first.next!));
  const third = pageOf(later, (x) => x, 10, parseCursor(second.next!));
  expect([...first.items, ...second.items, ...third.items]).toEqual(items);
  expect(third.next).toBeUndefined();
  expect(pageOf(items, (x) => x, 23).next).toBeUndefined();
  expect(parseCursor('nonsense')).toBeUndefined();
});

test('run history: pages, filters on the whole history, counts and the latest result per test', async () => {
  const url = `${api}/api/workspaces/default/runs`;
  const got = await pages<RunRecord>(`${url}?limit=60`);
  expect(got.map((p) => p.length)).toEqual([60, 60, 60, 60, 10]);
  expect(new Set(got.flat().map((r) => r.id)).size).toBe(250);
  expect((await pages<RunRecord>(`${url}?limit=20&outcome=flaky`)).flat()).toHaveLength(RUNS.filter((r) => r.outcome === 'flaky').length);
  expect((await pages<RunRecord>(`${url}?limit=50&q=${encodeURIComponent('TEST 124')}`)).flat().map((r) => r.id)).toEqual(['run-0124', 'run-0249']);
  for (const bad of ['cursor=nope', 'outcome=maybe']) expect((await fetch(`${url}?${bad}`)).status).toBe(400);

  expect(await (await fetch(`${url}/counts`)).json()).toEqual({ total: 250, passed: 126, failed: 62, flaky: 62, ci: 50 });
  expect(await (await fetch(`${url}/counts?since=${NOW - HOUR}&source=ci`)).json()).toMatchObject({ total: 2, ci: 2 });

  const status = await (await fetch(`${api}/api/workspaces/default/test-status`)).json();
  expect(status.t124.last).toMatchObject({ id: 'run-0124', source: 'studio' });
  expect(status.t124.recent.map((r: RunRecord) => r.id)).toEqual(['run-0124', 'run-0249']);
});

test('tests: the plain list is unchanged, the short one leaves out steps and data, and pages cover everything', async () => {
  const full = await (await fetch(`${api}/api/tests`)).json() as TestCase[];
  expect(full).toHaveLength(125);
  expect(full[0].actions).toHaveLength(2);
  const short = await (await fetch(`${api}/api/tests?view=list&workspaceId=default`)).json() as TestListItem[];
  expect(short[0]).toMatchObject({ id: full[0].id, name: full[0].name, stepCount: 2, hasChecks: false });
  expect(short[0]).not.toHaveProperty('actions');
  expect(short[0]).not.toHaveProperty('variables');
  const paged = await pages<TestCase>(`${api}/api/tests?limit=50`);
  expect(paged.map((p) => p.length)).toEqual([50, 50, 25]);
  expect(new Set(paged.flat().map((t) => t.id)).size).toBe(125);
  expect((await fetch(`${api}/api/tests?view=huge`)).status).toBe(400);
});

test('responses are compressed for clients that accept it, and hashed files are cached for good', async () => {
  const plain = await raw(`${api}/api/tests`, 'identity');
  expect(plain.headers['content-encoding']).toBeUndefined();
  for (const encoding of ['br', 'gzip']) {
    const r = await raw(`${api}/api/tests`, encoding);
    expect(r.headers['content-encoding']).toBe(encoding);
    expect(r.bytes).toBeLessThan(plain.bytes / 5);
  }
  const html = await (await fetch(api)).text();
  const js = await raw(api + /\/assets\/index-[^"]+\.js/.exec(html)![0], 'br');
  expect(js.headers).toMatchObject({ 'content-encoding': 'br', 'cache-control': 'public, max-age=31536000, immutable' });
  expect(js.bytes).toBeLessThan(400_000);
  expect((await raw(api, 'br')).headers['cache-control']).toBe('public, max-age=0');
  // A file of an older build is gone; it must not come back as the start page.
  expect((await raw(`${api}/assets/index-gone.js`, 'br')).status).toBe(404);
});

test('the Tests and Runs pages show a page at a time and search everything', async ({ page }) => {
  const scripts: string[] = [];
  page.on('request', (r) => { if (r.resourceType() === 'script') scripts.push(r.url()); });
  await page.goto(`${api}/#/tests`);
  await expect(page.getByTestId('test-row')).toHaveCount(100);
  await expect(page.getByText('100 of 125 tests')).toBeVisible();
  await page.getByTestId('show-more').click();
  await expect(page.getByTestId('test-row')).toHaveCount(125);
  await expect(page.getByTestId('show-more')).toHaveCount(0);

  await page.goto(`${api}/#/runs`);
  await expect(page.getByTestId('run-row')).toHaveCount(100);
  await page.getByTestId('show-more').click();
  await expect(page.getByTestId('run-row')).toHaveCount(200);
  await page.getByTestId('show-more').click();
  await expect(page.getByTestId('run-row')).toHaveCount(250);
  await expect(page.getByTestId('show-more')).toHaveCount(0);
  await page.getByLabel('Search runs').fill('test 124'); // its older run was far past the first page
  await expect(page.getByTestId('run-row')).toHaveCount(2);
  await page.getByLabel('Search runs').fill('nothing like this');
  await expect(page.getByText('No runs match.')).toBeVisible();
  expect(scripts.filter((u) => /monaco/i.test(u))).toEqual([]); // no code was shown, so no editor was loaded
});

test('the code tab loads the editor, and still shows the code when it cannot', async ({ page, context }) => {
  const open = async (p: typeof page) => {
    await p.goto(`${api}/#/tests`);
    await p.getByTestId('test-row').first().getByRole('button', { name: 'Open' }).click();
    await p.getByRole('tab', { name: /code/i }).or(p.getByRole('button', { name: 'Code', exact: true })).first().click();
  };
  await open(page);
  await expect(page.getByTestId('code').locator('.monaco-editor').first()).toBeVisible();
  const other = await context.newPage();
  await other.route(/monacoEditor-.*\.js/, (r) => r.abort());
  await open(other);
  await expect(other.getByTestId('code').locator('pre')).toContainText('https://example.com/');
});
