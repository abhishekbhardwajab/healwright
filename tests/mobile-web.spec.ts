/**
 * Mobile web: record on an emulated phone with touch input from the studio's
 * view, replay on the same and on other devices, and run the generated spec.
 */
import { test, expect } from '@playwright/test';
import path from 'node:path';
import type { Locator } from 'playwright';
import { bootServer, settle, toTest, replay, types, writeGenerated, runGenerated, TMP } from './helpers.js';
import { RecorderSession } from '../src/recorder/RecorderSession.js';
import { listDevices, parseDeviceOverride, deviceContextOptions, findDevice } from '../src/mobile/devices.js';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { rmSync } from 'node:fs';
import type { TestCase } from '../src/model/actions.js';

let ctx: Awaited<ReturnType<typeof bootServer>>;
test.beforeAll(async () => { ctx = await bootServer('mobile-web'); });
test.afterAll(async () => { await ctx.server.close(); });

/** Studio-style input: the live view sends mouse events in page coordinates. */
async function center(l: Locator) { const b = (await l.boundingBox())!; return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; }
async function studioTap(s: RecorderSession, l: Locator) {
  const p = await center(l);
  await s.input({ type: 'mousedown', ...p });
  await s.input({ type: 'mouseup', ...p });
}
async function studioDrag(s: RecorderSession, l: Locator, dx: number, dy: number) {
  const p = await center(l);
  await s.input({ type: 'mousedown', ...p });
  for (let i = 1; i <= 5; i++) await s.input({ type: 'mousemove', x: p.x + (dx * i) / 5, y: p.y + (dy * i) / 5 });
  await s.input({ type: 'mouseup', x: p.x + dx, y: p.y + dy });
}

test('device registry: featured phones, lookup, overrides', () => {
  const list = listDevices();
  expect(list[0].featured).toBe(true);
  expect(list.some((d) => d.name === 'Pixel 7' && d.os === 'android' && d.kind === 'phone')).toBe(true);
  expect(list.some((d) => d.name === 'iPad Pro 11' && d.kind === 'tablet' && d.os === 'ios')).toBe(true);
  expect(list.every((d) => !d.name.endsWith('landscape'))).toBe(true);
  expect(findDevice('pixel7')).toBe('Pixel 7');
  expect(parseDeviceOverride('iphone 15 landscape')).toEqual({ name: 'iPhone 15', landscape: true });
  expect(parseDeviceOverride('desktop')).toBeNull();
  expect(() => parseDeviceOverride('Nokia 3310')).toThrow(/Unknown device/);
  const o = deviceContextOptions({ name: 'iPhone 15', landscape: true });
  expect(o.viewport!.width).toBeGreaterThan(o.viewport!.height);
  expect(o.hasTouch).toBe(true);
  expect('defaultBrowserType' in o).toBe(false);
  expect(deviceContextOptions({ name: 'Pixel 7' }, 'firefox').isMobile).toBeUndefined();
});

test('record taps and a swipe on an emulated iPhone, replay on iPhone and Pixel, run generated spec', async () => {
  const device = { name: 'iPhone 15' };
  const s = new RecorderSession({ artifactsDir: path.join(ctx.dataDir, 'artifacts'), uploadsDir: path.join(ctx.dataDir, 'uploads'), screencast: false, device });
  await s.start();
  try {
    expect(s.viewport).toEqual({ width: 393, height: 659 });
    await s.navigate(`${ctx.base}/mobile.html`);
    const page = s.page;
    await expect(page.locator('#input-kind')).toHaveText('touch');
    await expect(page.getByRole('button', { name: 'Open menu' })).toBeVisible(); // mobile layout
    await studioTap(s, page.getByRole('button', { name: 'Open menu' }));
    await expect(page.getByRole('navigation', { name: 'Mobile menu' })).toBeVisible();
    await studioDrag(s, page.locator('#carousel'), -200, 0);
    await expect(page.locator('#slide-status')).toHaveText('Showing offer 2');
    await studioTap(s, page.getByRole('button', { name: 'Add to cart' }));
    await expect(page.locator('#cart-status')).toHaveText('Cart: 1');
    await settle(s);
  } finally { await s.stop(); }

  expect(types(s.actions)).toEqual(['navigate', 'tap', 'swipe', 'tap']);
  const sw = s.actions[2] as Extract<TestCase['actions'][0], { type: 'swipe' }>;
  expect(sw.direction).toBe('left');
  expect(sw.distance).toBeGreaterThan(150);
  expect(sw.target?.attributes?.id).toBe('carousel'); // the gesture surface, not the slide under the finger

  const t: TestCase = { ...toTest('mobile-carousel', s.actions), device, viewport: s.viewport };
  t.actions.push(
    { id: 'a1', type: 'assert', assertion: { kind: 'hasText', expected: 'Showing offer 2' }, target: { tagName: 'P', selectors: [{ strategy: 'css', value: '#slide-status', score: 70 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } },
    { id: 'a2', type: 'assert', assertion: { kind: 'hasText', expected: 'Cart: 1' }, target: { tagName: 'P', selectors: [{ strategy: 'css', value: '#cart-status', score: 70 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } },
  );

  const onIphone = await replay(ctx.dataDir, t);
  expect(onIphone.steps.map((x) => `${x.status}${x.error ? ' ' + x.error : ''}`)).toEqual(Array(6).fill('passed'));
  expect(onIphone.device).toBe('iPhone 15');

  const onPixel = await replay(ctx.dataDir, t, undefined, { device: 'Pixel 7' });
  expect(onPixel.status).toBe('passed');
  expect(onPixel.device).toBe('Pixel 7');

  // Landscape is wider than the 600px breakpoint: the desktop nav shows and the menu step fails.
  const landscape = await replay(ctx.dataDir, t, undefined, { device: 'Pixel 7 landscape', stepTimeoutMs: 1500 });
  expect(landscape.device).toBe('Pixel 7 (landscape)');
  expect(landscape.steps[1].status).toBe('failed');

  // On a desktop browser the menu button is hidden: the run fails on that step, as it should.
  const onDesktop = await replay(ctx.dataDir, t, undefined, { device: 'desktop', stepTimeoutMs: 1500 });
  expect(onDesktop.status).toBe('failed');
  expect(onDesktop.device).toBeUndefined();

  const code = generatePlaywrightTest(t);
  expect(code).toContain(`import { test, expect, devices } from '@playwright/test';`);
  expect(code).toContain(`devices['iPhone 15']`);
  expect(code).toContain('.tap();');
  expect(code).toContain(`await swipe(page, `);
  // Own folder: scenarios.spec.ts runs its generated specs from GEN_DIR in parallel.
  const dir = path.join(TMP, 'generated-mobile');
  rmSync(dir, { recursive: true, force: true });
  writeGenerated('mobile-carousel', t, dir);
  const r = await runGenerated({}, dir);
  expect(r.code, r.stderr + JSON.stringify(r.report?.suites?.[0]?.specs?.[0]?.tests?.[0]?.results?.[0]?.errors ?? r.report?.errors)).toBe(0);
});
