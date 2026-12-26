/**
 * Every page of the studio at the window sizes people use: nothing sits on top
 * of anything else, nothing is cut off at the side, and no page needs a
 * sideways scroll. Dialogs stay inside the window too.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import { startServer } from '../src/server/index.js';
import { FEATURES } from '../src/features/catalog.js';
import { seedDemoHistory } from '../scripts/demo-dashboard.js';
import { ROOT, TMP, type Server } from './helpers.js';

const PAGES = ['studio', 'start', 'dashboard', 'tests', 'planner', 'flows', 'data', 'environments', 'network', 'runs', 'scripts', 'agents', 'monitors', 'grid', 'ci', 'bugs', 'logs', 'readiness', 'exceptions', 'defects', 'ai', 'mcp', 'features', 'export', 'tour', 'simple', 'simple/new'];
const SIZES = [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 800, height: 700 }];

let server: Server;
let base: string;

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-ui-layout');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, scripts: { executor: 'local', tickMs: 0 } });
  base = `http://localhost:${server.port}`;
  const send = async (method: string, url: string, body: unknown) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`);
  };
  await send('PUT', '/api/workspaces/default/features', { features: Object.fromEntries(FEATURES.filter((f) => !f.always && !f.server).map((f) => [f.id, true])) });
  const t = JSON.parse(readFileSync(path.join(ROOT, 'examples/healwright-tests/search-and-add-to-cart.json'), 'utf8'));
  await send('POST', '/api/tests', { name: 'Search and add to cart with a name long enough to need shortening', workspaceId: 'default', actions: t.actions });
  await send('POST', '/api/workspaces/default/environments', { name: 'Staging', baseUrl: 'https://staging.example.com', variables: { USER: 'qa' } });
  await send('POST', '/api/workspaces/default/releases', { name: 'v2.4', targetDate: '2026-12-30' });
  seedDemoHistory(server.store, 'default');
});
test.afterAll(async () => { await server?.close(); });

/** What is wrong with the page as drawn: overlapping controls or text, or a page wider than its window. */
function problems(page: Page): Promise<string[]> {
  return page.evaluate(`(() => {
    const out = [];
    const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && e.checkVisibility({ visibilityProperty: true }); }; // also false inside a closed <details>
    const name = (e) => e.tagName.toLowerCase() + ' "' + (e.dataset.testid || e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 40) + '"';
    // The part of an element that is really on screen, after scrolling containers cut it.
    const visible = (e) => {
      const b = e.getBoundingClientRect(); const r = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
      for (let p = e.parentElement; p; p = p.parentElement) {
        const s = getComputedStyle(p); if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
        const q = p.getBoundingClientRect();
        r.left = Math.max(r.left, q.left); r.top = Math.max(r.top, q.top); r.right = Math.min(r.right, q.right); r.bottom = Math.min(r.bottom, q.bottom);
      }
      return r;
    };
    if (document.documentElement.scrollWidth > innerWidth + 1) out.push('the window scrolls sideways');
    for (const e of document.querySelectorAll('.page, [data-testid="studio-page"], [data-simple-scroll]')) if (seen(e) && e.scrollWidth > e.clientWidth + 1) out.push(name(e) + ' scrolls sideways: ' + e.scrollWidth + ' > ' + e.clientWidth);
    const items = [...document.querySelectorAll('button, a, input, select, textarea, h1, h2, h3, p, label')].filter(seen).map((e) => ({ e, r: visible(e) }));
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.e.contains(b.e) || b.e.contains(a.e)) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w > 3 && h > 3) out.push(name(a.e) + ' covers ' + name(b.e));
    }
    return out;
  })()`) as Promise<string[]>;
}

for (const size of SIZES) {
  test(`no page overlaps or runs off the side at ${size.width}x${size.height}`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(size);
    await page.goto(base + '/');
    await page.getByTestId('test-select').selectOption({ index: 1 });
    await page.getByTestId('step').first().waitFor();
    for (const p of PAGES) {
      await page.evaluate((x) => { location.hash = `/${x}`; }, p);
      if (p.startsWith('simple')) await page.getByTestId(p === 'simple' ? 'show-us' : 'record-url').waitFor(); // the simple view has no menu
      else await expect(page.getByTestId(p === 'dashboard' ? 'dashboard-btn' : `nav-${p}`)).toHaveAttribute('aria-current', 'page');
      await expect.poll(() => problems(page), { message: `${p} at ${size.width}x${size.height}`, timeout: 5000 }).toEqual([]);
    }
  });
}

test('the menu shrinks to icons on a narrow window and can be opened again', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base + '/#/tests');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toHaveAttribute('data-collapsed', 'false');
  await page.setViewportSize({ width: 900, height: 700 });
  await expect(nav).toHaveAttribute('data-collapsed', 'true');
  await nav.getByRole('button', { name: 'Runs' }).click();
  await expect(page.getByTestId('runs-page')).toBeVisible();
  await page.getByTestId('nav-toggle').click();
  await expect(nav).toHaveAttribute('data-collapsed', 'false');
  // A choice made on a wide window is remembered.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId('nav-toggle').click();
  await page.reload();
  await expect(nav).toHaveAttribute('data-collapsed', 'true');
});

test('pointing at a step shows its actions without moving the list', async ({ page }) => {
  await page.goto(base + '/');
  await page.getByTestId('test-select').selectOption({ index: 1 });
  const step = page.getByTestId('step').nth(1);
  const before = await step.boundingBox();
  await expect(step.getByRole('button', { name: 'Edit' })).toBeHidden();
  await step.hover();
  await expect(step.getByRole('button', { name: 'Edit' })).toBeVisible();
  expect(await step.boundingBox()).toEqual(before);
});

test('a long dialog stays inside a small window', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto(base + '/#/monitors');
  await page.getByTestId('new-monitor').click();
  const box = (await page.getByRole('dialog').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(800);
  expect(box.y + box.height).toBeLessThanOrEqual(600);
  expect((await page.getByTestId('monitor-url').boundingBox())!.width).toBeGreaterThan(200);
});
