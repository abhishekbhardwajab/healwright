/**
 * The guided tour: offered once to somebody new, every switched-on feature has
 * its stop, each stop points at something real, and it can be played again
 * from Settings.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { startServer } from '../src/server/index.js';
import { FEATURES } from '../src/features/catalog.js';
import { SIMPLE_STOPS, stopsFor, TOUR_CHAPTERS, TOUR_STOPS, type TourStop } from '../src/features/tour.js';
import { FakeAi } from './fake-ai.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
let browser: Browser;

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-tour');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: new FakeAi(), rateLimit: false, featureDefaults: 'recommended', welcome: true, scripts: { executor: 'local', tickMs: 0 } });
  base = `http://localhost:${server.port}`;
  browser = await chromium.launch();
});
test.afterAll(async () => { await browser?.close(); await server?.close(); });

/** Somebody who has never been here, apart from choosing all tools. */
const newcomer = async (size = { width: 1280, height: 800 }) => {
  const page = await (await browser.newContext({ viewport: size, reducedMotion: 'reduce' })).newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.getByTestId('welcome-full').click();
  return { page, errors };
};
const defaults = () => stopsFor((id) => FEATURES.find((f) => f.id === id)!.default, true);

/** Checks one stop: right card, inside the window, pointing at its control and not lying on top of it. */
async function checkStop(page: Page, s: TourStop, size: { width: number; height: number }) {
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', s.id);
  await expect(page.getByTestId('tour-card').getByRole('heading')).toHaveText(s.title);
  // On a phone the menu is folded away, and a stop in it points at the button that opens it.
  const inMenu = !s.targets || s.targets.some((t) => t === 'alerts-btn' || t === 'members-btn');
  const wanted = size.width < 640 && inMenu && s.page !== 'simple' ? '[data-testid="nav-open"]' : s.targets?.map((t) => `[data-testid="${t}"]`).join(', ') ?? `[data-testid="${s.page === 'dashboard' ? 'dashboard-btn' : `nav-${s.page}`}"]`;
  // The page may still be loading: wait until the ring sits on the control.
  await expect.poll(() => page.evaluate(([sel, control]) => {
    const ring = document.querySelector('[data-testid="tour-ring"]')?.getBoundingClientRect();
    if (!ring) return 'no ring';
    const hit = [...document.querySelectorAll(sel as string)].some((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && Math.abs(r.left - ring.left) < 8 && Math.abs(r.top - ring.top) < 8 && Math.abs(r.right - ring.right) < 8 && Math.abs(r.bottom - ring.bottom) < 8;
    });
    if (!hit) return 'the ring is not on the control';
    const c = document.querySelector('[data-testid="tour-card"]')!.getBoundingClientRect();
    if (c.left < 0 || c.top < 0 || c.right > innerWidth || c.bottom > innerHeight) return 'the card leaves the window';
    if (control && Math.min(c.right, ring.right) - Math.max(c.left, ring.left) > 1 && Math.min(c.bottom, ring.bottom) - Math.max(c.top, ring.top) > 1) return 'the card covers the control';
    if (ring.top < 0 || ring.bottom > innerHeight) return 'the control is off the screen';
    return 'fine';
  }, [wanted, !!s.targets] as const), { message: `${s.id} at ${size.width}x${size.height}`, timeout: 8000 }).toBe('fine');
  await expect(page.getByTestId('feature-off')).toHaveCount(0);
}

test('every feature has a stop, and every stop belongs somewhere', () => {
  const covered = new Set(TOUR_STOPS.map((s) => s.feature));
  expect(FEATURES.map((f) => f.id).filter((id) => !covered.has(id)), 'add a stop to src/features/tour.ts').toEqual([]);
  const ids = [...TOUR_STOPS, ...SIMPLE_STOPS].map((s) => s.id);
  expect(new Set(ids).size).toBe(ids.length);
  // In chapter order, so the counter and the chapter list agree.
  const order = TOUR_STOPS.map((s) => TOUR_CHAPTERS.findIndex((c) => c.id === s.chapter));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(stopsFor(() => true, false).some((s) => s.edit)).toBe(false);
});

test('somebody new is asked once, and can go through every switched-on tool', async () => {
  test.setTimeout(120_000);
  const { page, errors } = await newcomer();
  const stops = defaults();
  await expect(page.getByTestId('tour-intro')).toBeVisible();
  await expect(page.getByTestId('tour-full')).toHaveText(`Show me everything (${stops.length} stops)`);
  await page.getByTestId('tour-full').click();
  for (const [i, s] of stops.entries()) {
    await checkStop(page, s, { width: 1280, height: 800 });
    await expect(page.getByTestId('tour-count')).toHaveText(`${i + 1} of ${stops.length}`);
    await page.getByTestId('tour-next').click();
  }
  await expect(page.getByTestId('tour')).toHaveCount(0);
  await expect(page.getByTestId('start-page')).toBeVisible();
  // The studio works again, nothing was made, and the question does not come back.
  await page.getByTestId('nav-tests').click();
  await expect(page.getByTestId('nav-tests')).toHaveAttribute('aria-current', 'page');
  expect(await (await fetch(`${base}/api/workspaces/default/tests`)).json().catch(() => [])).toHaveLength(0);
  await page.goto(`${base}/#/start`);
  await page.reload();
  await expect(page.getByTestId('start-page')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('tour-intro')).toHaveCount(0);
  expect(errors).toEqual([]);
  await page.context().close();
});

test('it can be stopped, picked up again and replayed from Settings', async () => {
  const { page } = await newcomer();
  await page.getByTestId('tour-later').click();
  await expect(page.getByTestId('tour-intro')).toHaveCount(0);
  await page.getByRole('group', { name: 'Settings' }).getByRole('button', { name: 'Guided tour' }).click();
  const total = defaults().length;
  await expect(page.getByTestId('tour-seen')).toHaveText(`0 of ${total} seen`);
  await page.getByTestId('tour-replay').click();
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', 'record');
  // Keyboard: forward, back, and Escape leaves the person on the page they were shown.
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', 'steps');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', 'record');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tour')).toHaveCount(0);
  await expect(page.getByTestId('record')).toBeVisible();
  // The tour did not fill up the back button.
  await page.goBack();
  await expect(page.getByTestId('start-page')).toBeVisible();

  await page.getByTestId('nav-tour').click();
  await expect(page.getByTestId('tour-stop-record')).toHaveAttribute('data-seen', 'true');
  await page.getByTestId('tour-rest').click();
  await expect(page.getByTestId('tour-count')).toHaveText(`1 of ${total - 2}`);
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', 'checks');
  await page.getByTestId('tour-chapter').selectOption('results');
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', 'dashboard');
  await page.getByTestId('tour-close').click();

  // One feature, then back to the list.
  await page.getByTestId('nav-tour').click();
  await page.getByRole('button', { name: 'Show me: Plan what to test' }).click();
  await expect(page.getByTestId('planner-page')).toBeVisible();
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-page')).toBeVisible();
  await page.context().close();
});

test('a link into the studio is not interrupted', async () => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${base}/#/runs`);
  await expect(page.getByRole('heading', { name: 'Runs' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('tour-intro')).toHaveCount(0);
  await page.context().close();
});

test('the simple view shows people around in its own words', async () => {
  const page = await (await browser.newContext({ viewport: { width: 1100, height: 760 } })).newPage();
  await page.goto(base);
  await page.getByTestId('welcome-simple').click();
  await page.getByTestId('simple-hello-show').click();
  for (const s of SIMPLE_STOPS) { await checkStop(page, s, { width: 1100, height: 760 }); await page.getByTestId('tour-next').click(); }
  await expect(page.getByTestId('tour')).toHaveCount(0);
  await expect(page.getByTestId('simple-hello')).toHaveCount(0);
  await page.getByTestId('simple-tour').click();
  await expect(page.getByTestId('tour')).toHaveAttribute('data-stop', 'simple-site');
  await page.context().close();
});

// Last: these change the switches for the workspace.
for (const size of [{ width: 1440, height: 900 }, { width: 800, height: 640 }, { width: 390, height: 760 }]) {
  test(`with everything switched on, each stop finds its control at ${size.width}x${size.height}`, async () => {
    test.setTimeout(150_000);
    await fetch(`${base}/api/workspaces/default/features`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ features: Object.fromEntries(FEATURES.filter((f) => !f.always && !f.server).map((f) => [f.id, true])) }) });
    const { page, errors } = await newcomer(size);
    await page.getByTestId('tour-full').click();
    const server_ = new Set(FEATURES.filter((f) => f.server).map((f) => f.id));
    for (const s of stopsFor((id) => !server_.has(id), true)) { await checkStop(page, s, size); await page.getByTestId('tour-next').click(); }
    await expect(page.getByTestId('tour')).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.context().close();
  });
}

test('switched off, nobody is asked', async () => {
  await fetch(`${base}/api/workspaces/default/features`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ features: { tour: false } }) });
  const { page } = await newcomer();
  await expect(page.getByTestId('start-page')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('tour-intro')).toHaveCount(0);
  await expect(page.getByTestId('nav-tour')).toHaveCount(0);
  await expect(page.getByTestId('start-tour')).toHaveCount(0);
  await page.context().close();
});

test('a colleague who joins by invitation as a viewer gets the stops a viewer can use', async () => {
  test.setTimeout(90_000);
  const dataDir = path.join(TMP, 'data-tour-team');
  rmSync(dataDir, { recursive: true, force: true });
  const team = await startServer({ port: 0, dataDir, ai: null, auth: 'local', rateLimit: false, featureDefaults: 'recommended', welcome: true });
  const url = `http://localhost:${team.port}`;
  const admin = await (await browser.newContext()).newPage();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })).newPage();
  try {
    await admin.goto(url);
    await admin.getByLabel('Name').fill('Ada Admin');
    await admin.getByLabel('Email').fill('ada@example.com');
    await admin.getByLabel('Password').fill('correct horse battery');
    await admin.getByTestId('auth-submit').click();
    await admin.getByTestId('welcome-full').click();
    const post = async (to: string, data: unknown) => { const r = await admin.request.post(url + to, { data, headers: { origin: url } }); expect(r.status(), await r.text()).toBe(200); return r.json(); };
    const ws = await post('/api/workspaces', { name: 'Shop' });
    const vic = await post('/api/users', { name: 'Vic Viewer', email: 'vic@example.com' });
    await post(`/api/workspaces/${ws.id}/members`, { email: 'vic@example.com', role: 'viewer' });

    await page.goto(url + vic.invitePath);
    await page.getByLabel('Password').fill('correct horse battery');
    await page.getByTestId('auth-submit').click();
    await page.getByTestId('welcome-full').click();
    await page.getByTestId('tour-full').click();
    const stops = stopsFor((id) => { const f = FEATURES.find((x) => x.id === id)!; return f.id === 'accounts' || f.default; }, false);
    expect(stops.map((s) => s.id)).toContain('accounts');
    expect(stops.map((s) => s.id)).not.toContain('record');
    for (const s of stops) { await checkStop(page, s, { width: 1280, height: 800 }); await page.getByTestId('tour-next').click(); }
    await expect(page.getByTestId('tour')).toHaveCount(0);
  } finally {
    await admin.context().close(); await page.context().close(); await team.close();
  }
});
