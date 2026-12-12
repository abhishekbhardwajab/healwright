/** Mobile through the studio API and the CLI: device list, recording on a device, native sessions, validation, --device. */
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { bootServer, settle, TMP, ROOT } from './helpers.js';
import { startFakeAppium } from './fake-appium.js';
import { main } from '../src/cli/main.js';
import type { RecorderSession } from '../src/recorder/RecorderSession.js';
import type { NativeRecorderSession } from '../src/mobile/NativeRecorderSession.js';
import type { Action, TestCase } from '../src/model/actions.js';

let ctx: Awaited<ReturnType<typeof bootServer>>;
let fake: Awaited<ReturnType<typeof startFakeAppium>>;
let api: string;
const prevAppium = process.env.APPIUM_URL;

test.beforeAll(async () => {
  fake = await startFakeAppium();
  process.env.APPIUM_URL = fake.url;
  ctx = await bootServer('mobile-api');
  api = `http://localhost:${ctx.server.port}/api`;
});
test.afterAll(async () => {
  await ctx.server.close();
  await fake.close();
  if (prevAppium === undefined) delete process.env.APPIUM_URL; else process.env.APPIUM_URL = prevAppium;
});

const call = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(api + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

test('device list and app driver servers', async () => {
  const r = await call('GET', '/devices');
  expect(r.status).toBe(200);
  expect(r.json.devices.find((d: { name: string }) => d.name === 'iPhone 15')).toMatchObject({ os: 'ios', kind: 'phone', featured: true });
  expect(r.json.appium.servers).toEqual([fake.url]);
});

test('record on an emulated phone; the saved test keeps the device; runs can override it', async () => {
  const s = await call('POST', '/sessions', { url: `${ctx.base}/mobile.html`, device: { name: 'Pixel 7' } });
  expect(s.status).toBe(200);
  expect(s.json).toMatchObject({ platform: 'web', device: { name: 'Pixel 7' }, viewport: { width: 412, height: 839 } });
  const rec = ctx.server.sessions.get(s.json.id) as RecorderSession;
  const b = (await rec.page.getByRole('button', { name: 'Add to cart' }).boundingBox())!;
  await rec.input({ type: 'mousedown', x: b.x + 5, y: b.y + 5 });
  await rec.input({ type: 'mouseup', x: b.x + 5, y: b.y + 5 });
  await settle(rec);
  const saved = await call('POST', `/sessions/${s.json.id}/save`, { name: 'pixel cart' });
  await call('POST', `/sessions/${s.json.id}/stop`);
  expect(saved.json.device).toEqual({ name: 'Pixel 7' });
  expect(saved.json.actions.map((a: Action) => a.type)).toEqual(['navigate', 'tap']);
  expect((await call('POST', '/codegen', { test: saved.json })).json.code).toContain(`devices['Pixel 7']`);

  const run = async (options: object) => {
    const r = await call('POST', `/tests/${saved.json.id}/run`, { options });
    if (r.status !== 200) return r;
    for (let i = 0; i < 100; i++) {
      const e = await call('GET', `/executions/${r.json.executionId}`);
      if (e.json.status !== 'running' && e.json.status !== 'queued') return e;
      await new Promise((x) => setTimeout(x, 100));
    }
    throw new Error('run did not finish');
  };
  expect((await run({})).json).toMatchObject({ status: 'passed', device: 'Pixel 7' });
  expect((await run({ device: 'iPad Pro 11 landscape' })).json).toMatchObject({ status: 'passed', device: 'iPad Pro 11 (landscape)' });
  expect(await run({ device: 'Nokia 3310' })).toMatchObject({ status: 400, json: { error: expect.stringMatching(/Unknown device/) } });
  // the run history keeps the device
  // (written just after the execution reports its status, so wait for it)
  await expect.poll(async () => (await call('GET', `/tests/${saved.json.id}/runs`)).json.map((r: { device?: string }) => r.device))
    .toEqual(expect.arrayContaining(['Pixel 7', 'iPad Pro 11 (landscape)']));
});

test('settings are validated: unknown device, bad platform, credentials in a test', async () => {
  expect((await call('POST', '/tests', { name: 'x', actions: [], device: { name: 'Nokia 3310' } })).status).toBe(400);
  expect((await call('POST', '/tests', { name: 'x', actions: [], platform: 'symbian' })).status).toBe(400);
  const creds = await call('POST', '/tests', { name: 'x', actions: [], platform: 'android', app: { serverUrl: 'https://u:p@cloud.example/wd/hub', capabilities: {} } });
  expect(creds.status).toBe(400);
  expect(creds.json.error).toMatch(/APPIUM_ALLOWED_URLS/);
  const ok = await call('POST', '/tests', { name: 'ok', actions: [], device: 'iphone 15' });
  expect(ok.json.device).toEqual({ name: 'iPhone 15' });
  const cleared = await call('PUT', `/tests/${ok.json.id}`, { device: null });
  expect(cleared.json.device).toBeUndefined();
  expect('device' in cleared.json).toBe(false);
});

test('native app: record through the studio API, save, run, export WebdriverIO', async () => {
  fake.app.screen = 'login'; fake.app.username = ''; fake.app.password = ''; fake.app.cart = 0;
  const s = await call('POST', '/sessions', { url: 'http://ignored.example', platform: 'android', app: { capabilities: { 'appium:appPackage': 'com.demo' } } });
  expect(s.status).toBe(200);
  expect(s.json).toMatchObject({ platform: 'android', device: null, viewport: { width: 1080, height: 2340 } });
  const rec = ctx.server.sessions.get(s.json.id) as NativeRecorderSession;
  const tap = async (x: number, y: number) => { await rec.input({ type: 'mousedown', x, y }); await rec.input({ type: 'mouseup', x, y }); };
  await tap(500, 450); await rec.input({ type: 'text', text: 'alice' });
  await tap(500, 600); await rec.input({ type: 'text', text: 'pw123' });
  await tap(500, 800);
  const saved = await call('POST', `/sessions/${s.json.id}/save`, { name: 'native login' });
  await call('POST', `/sessions/${s.json.id}/stop`);
  expect(saved.json).toMatchObject({ platform: 'android', app: { capabilities: { 'appium:appPackage': 'com.demo' } } });
  expect(saved.json.device).toBeUndefined();
  expect(saved.json.actions.map((a: Action) => a.type)).toEqual(['fill', 'fill', 'tap']);

  fake.app.screen = 'login'; fake.app.username = ''; fake.app.password = '';
  const r = await call('POST', `/tests/${saved.json.id}/run`, { options: { stepRetries: 0 } });
  expect(r.status).toBe(200);
  let e: { status: string; device?: string } = { status: 'running' };
  for (let i = 0; i < 50 && (e.status === 'running' || e.status === 'queued'); i++) { await new Promise((x) => setTimeout(x, 100)); e = (await call('GET', `/executions/${r.json.executionId}`)).json; }
  expect(e).toMatchObject({ status: 'passed', device: 'Android Fake Pixel 15' }); // the password came from the saved session vault
  const code = await (await fetch(`${api}/tests/${saved.json.id}/export`)).text();
  expect(code).toContain(`import { remote } from 'webdriverio';`);
  expect((await call('POST', '/codegen', { test: saved.json })).json.language).toBe('appium');
  // A device profile does not apply to native tests.
  expect((await call('PUT', `/tests/${saved.json.id}`, { platform: 'android', device: { name: 'Pixel 7' } })).status).toBe(400);
});

test('CLI: --device list and --device override', async () => {
  const dir = path.join(TMP, 'mobile-cli');
  mkdirSync(dir, { recursive: true });
  const t: Partial<TestCase> = {
    id: 'cli-mobile', name: 'menu on phones', viewport: { width: 1280, height: 800 }, variables: {},
    actions: [
      { id: 'n', type: 'navigate', url: `${ctx.base}/mobile.html`, timestamp: 0, pageAlias: 'page', metadata: { url: '' } },
      { id: 'a', type: 'assert', assertion: { kind: 'visible' }, target: { tagName: 'BUTTON', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Open menu' }, score: 90 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } },
    ] as Action[],
  };
  writeFileSync(path.join(dir, 'menu.json'), JSON.stringify(t));
  const cli = async (args: string[]) => {
    const out: string[] = []; const err: string[] = [];
    const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const list = await cli(['run', '--device', 'list']);
  expect(list.code).toBe(0);
  expect(list.out).toMatch(/^iPhone 15\tios\tphone\t393x659\t\*/m);
  const desktop = await cli(['run', path.join(dir, 'menu.json'), '--report-dir', path.join(dir, 'r1'), '--step-timeout', '2']);
  expect(desktop.code).toBe(1); // the menu button only exists on small screens
  const phone = await cli(['run', path.join(dir, 'menu.json'), '--report-dir', path.join(dir, 'r2'), '--device', 'galaxy s24']);
  expect(phone.out).toContain('on galaxy s24');
  expect(phone.out).toMatch(/PASS menu on phones \(.*Galaxy S24/);
  expect(phone.code).toBe(0);
  const bad = await cli(['run', path.join(dir, 'menu.json'), '--device', 'Nokia 3310']);
  expect(bad.code).toBe(2);
  expect(bad.err).toMatch(/--device: Unknown device/);
});
