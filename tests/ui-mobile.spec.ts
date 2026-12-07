/** Mobile through the studio UI: pick a phone, record with clicks/drags as touch, see tap/swipe steps and device code; set up and record a native app. */
import { test, expect, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { bootServer, ROOT } from './helpers.js';
import { startFakeAppium } from './fake-appium.js';
import type { RecorderSession } from '../src/recorder/RecorderSession.js';

let ctx: Awaited<ReturnType<typeof bootServer>>;
let fake: Awaited<ReturnType<typeof startFakeAppium>>;
const prevAppium = process.env.APPIUM_URL;
test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  fake = await startFakeAppium();
  process.env.APPIUM_URL = fake.url;
  ctx = await bootServer('ui-mobile');
});
test.afterAll(async () => {
  await ctx.server.close();
  await fake.close();
  if (prevAppium === undefined) delete process.env.APPIUM_URL; else process.env.APPIUM_URL = prevAppium;
});

/** Position in the studio's view of a point in remote page/device coordinates. */
async function viewPoint(studio: Page, x: number, y: number, vp: { width: number; height: number }) {
  const ib = (await studio.getByRole('img', { name: 'Remote browser' }).boundingBox())!;
  return { x: ib.x + (x * ib.width) / vp.width, y: ib.y + (y * ib.height) / vp.height };
}

test('mobile web: record on an iPhone from the studio view', async ({ page: studio }) => {
  test.setTimeout(90_000);
  await studio.setViewportSize({ width: 1500, height: 1000 });
  await studio.goto(`http://localhost:${ctx.server.port}/`);
  await studio.getByLabel('Test name').fill('Mobile carousel');
  await studio.getByTestId('target-select').selectOption('web:iPhone 15');
  await expect(studio.getByTestId('live-toggle')).toHaveCount(0); // live window is desktop-only
  await studio.getByLabel('URL').fill(`${ctx.base}/mobile.html`);
  await studio.getByTestId('record').click();
  await expect(studio.getByTestId('rec-status')).toHaveText('Recording');
  await expect(studio.getByTestId('touch-banner')).toContainText('iPhone 15');
  await expect.poll(async () => (await studio.getByRole('img', { name: 'Remote browser' }).getAttribute('src'))?.length ?? 0).toBeGreaterThan(1000);

  const s = [...ctx.server.sessions.values()][0] as RecorderSession;
  const at = async (sel: string) => { const b = (await s.page.locator(sel).boundingBox())!; return viewPoint(studio, b.x + b.width / 2, b.y + b.height / 2, s.viewport); };
  const menu = await at('.menu-btn');
  await studio.mouse.click(menu.x, menu.y);
  await expect(s.page.getByRole('navigation', { name: 'Mobile menu' })).toBeVisible();
  const c = await at('#carousel');
  await studio.mouse.move(c.x, c.y);
  await studio.mouse.down();
  await studio.mouse.move(c.x - 120, c.y + 2, { steps: 8 });
  await studio.mouse.up();
  await expect(s.page.locator('#slide-status')).toHaveText('Showing offer 2');
  await expect(studio.getByTestId('step-title')).toHaveText([/^Open .*mobile\.html/, 'Tap button "Open menu"', /^Swipe left on .* \(\d+px\)$/]);
  await studio.screenshot({ path: path.join(ROOT, 'docs/screenshots/mobile-web-recording.png') });
  await studio.getByTestId('stop').click();
  await expect(studio.getByTestId('rec-status')).toHaveText('Idle');

  await studio.getByTestId('tab-code').click();
  await expect(studio.locator('.monaco-editor').first()).toContainText(`devices['iPhone 15']`);
  // The saved test keeps its device: the picker shows it after reload.
  await studio.reload();
  await studio.getByTestId('test-select').selectOption({ label: 'Mobile carousel' });
  await expect(studio.getByTestId('target-select')).toHaveValue('web:iPhone 15');
  await studio.getByTestId('run').click();
  await expect(studio.getByTestId('results').locator('span', { hasText: /^passed$/ }).first()).toBeVisible({ timeout: 30_000 });
  await expect(studio.getByTestId('results')).toContainText('iPhone 15');
});

test('native app: set up an Android app and record taps through the studio', async ({ page: studio }) => {
  test.setTimeout(60_000);
  fake.app.screen = 'login'; fake.app.username = ''; fake.app.password = '';
  await studio.setViewportSize({ width: 1500, height: 1000 });
  await studio.goto(`http://localhost:${ctx.server.port}/`);
  await studio.getByLabel('Test name').fill('Android login');
  await studio.getByTestId('target-select').selectOption('android');
  // First pick opens the app settings with a template
  await expect(studio.getByTestId('app-caps')).toContainText('appium:appPackage');
  await expect(studio.getByTestId('appium-server')).toContainText(fake.url);
  await studio.getByTestId('app-caps').fill('{ not json');
  await studio.getByTestId('app-save').click();
  await expect(studio.getByText(/not valid JSON/)).toBeVisible();
  await studio.getByTestId('app-caps').fill(JSON.stringify({ 'appium:appPackage': 'com.demo', 'appium:appActivity': '.Main' }));
  await studio.getByTestId('app-save').click();
  await studio.getByTestId('record').click();
  await expect(studio.getByTestId('rec-status')).toHaveText('Recording');
  await expect(studio.getByTestId('touch-banner')).toContainText('Android app');
  await expect.poll(async () => (await studio.getByRole('img', { name: 'Remote browser' }).getAttribute('src')) ?? '').toContain('data:image/png');

  const vp = { width: 1080, height: 2340 };
  const user = await viewPoint(studio, 500, 450, vp);
  await studio.mouse.click(user.x, user.y);
  await studio.getByTestId('browser-surface').focus();
  await studio.keyboard.type('alice', { delay: 10 });
  const login = await viewPoint(studio, 500, 800, vp);
  await studio.mouse.click(login.x, login.y);
  await expect.poll(() => fake.app.log.some((l) => /^tap .* -> login$/.test(l))).toBe(true);
  await expect(studio.getByTestId('step-title')).toHaveText(['Type "alice" into edittext "Username"', 'Tap button "login"']);
  await studio.waitForTimeout(600); // screen refresh after the tap
  await studio.screenshot({ path: path.join(ROOT, 'docs/screenshots/mobile-native-recording.png') });
  await studio.getByTestId('stop').click();
  await expect(studio.getByTestId('rec-status')).toHaveText('Idle');
  await studio.getByTestId('tab-code').click();
  await expect(studio.locator('.monaco-editor').first()).toContainText(`import { remote } from 'webdriverio'`);
});
