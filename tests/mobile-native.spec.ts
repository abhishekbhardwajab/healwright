/**
 * Native mobile apps over Appium (W3C WebDriver): locators from the UI
 * hierarchy, the native replay engine, healing with recorded fallbacks, the
 * native recorder, WebdriverIO code generation and the driver allowlist.
 * A fake Appium server runs a scripted Android app, so no emulator is needed.
 */
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { startFakeAppium, FakeApp } from './fake-appium.js';
import { TMP } from './helpers.js';
import { createEngine } from '../src/replay/engines.js';
import { NativeRecorderSession } from '../src/mobile/NativeRecorderSession.js';
import { parseSource, elementAt, describeNode, toW3C } from '../src/mobile/source.js';
import { resolveAppiumUrl, sessionCapabilities } from '../src/mobile/appium.js';
import { WebDriverClient } from '../src/mobile/webdriver.js';
import { generateAppiumTest } from '../src/codegen/appium.js';
import { SecretVault } from '../src/recorder/secrets.js';
import type { Action, ElementTarget, TestCase } from '../src/model/actions.js';

const artifactsDir = path.join(TMP, 'native-artifacts');
const sel = (strategy: ElementTarget['selectors'][0]['strategy'], value: string, score = 90) => ({ strategy, value, score });
const target = (...selectors: ElementTarget['selectors']): ElementTarget => ({ tagName: 'View', selectors });
let n = 0;
const step = (a: Partial<Action> & { type: Action['type'] }) => ({ id: `s${++n}`, timestamp: 0, pageAlias: 'page', metadata: { url: '' }, ...a }) as Action;

function loginTest(): TestCase {
  return {
    id: 'native-login', name: 'Android login and cart', projectId: 'tests', createdAt: 0, updatedAt: 0, viewport: { width: 1080, height: 2340 }, variables: { user: 'alice' },
    platform: 'android', app: { capabilities: { 'appium:appPackage': 'com.demo', 'appium:appActivity': '.Main', deviceName: 'Pixel 8' } },
    actions: [
      step({ type: 'fill', target: target(sel('id', 'com.demo:id/username')), value: '${user}' }),
      step({ type: 'fill', target: target(sel('id', 'com.demo:id/password')), value: '', secretVariable: 'TEST_APP_PASSWORD' }),
      step({ type: 'tap', target: target(sel('accessibilityId', 'login', 95), sel('xpath', "//*[@text='LOG IN']", 75)) }),
      step({ type: 'assert', target: target(sel('id', 'com.demo:id/welcome')), assertion: { kind: 'hasText', expected: 'Welcome, alice' } }),
      step({ type: 'swipe', target: target(sel('id', 'com.demo:id/offers')), direction: 'left', distance: 400 }),
      step({ type: 'assert', target: target(sel('text', 'Offer 2 of 3')), assertion: { kind: 'visible' } }),
      step({ type: 'tap', target: target(sel('xpath', "//*[@text='Add to cart']", 75)) }),
      step({ type: 'assert', target: target(sel('id', 'com.demo:id/cart')), assertion: { kind: 'containsText', expected: 'Cart: 1' } }),
      step({ type: 'check', target: target(sel('id', 'com.demo:id/terms')) }),
      step({ type: 'assert', target: target(sel('id', 'com.demo:id/terms')), assertion: { kind: 'checked' } }),
      step({ type: 'press', key: 'Back' }),
      step({ type: 'assert', target: target(sel('accessibilityId', 'login')), assertion: { kind: 'visible' } }),
    ],
  };
}

test('page source: element under a point and ranked native locators', () => {
  const app = new FakeApp();
  app.screen = 'home'; app.username = 'alice';
  const root = parseSource(app.xml());
  // A tap on the label inside the "Add to cart" row: the label locates it (the row has no id).
  const add = elementAt(root, 500, 1050)!;
  expect(add.attrs.text).toBe('Add to cart');
  const t = describeNode(root, add, 'android');
  expect(t.selectors[0]).toMatchObject({ strategy: 'xpath', value: "//*[@text='Add to cart']", matchCount: 1 });
  expect(t.selectors.at(-1)!.notes?.[0]).toMatch(/position/);
  const cart = describeNode(root, elementAt(root, 150, 1250)!, 'android');
  expect(cart.selectors[0]).toMatchObject({ strategy: 'id', value: 'com.demo:id/cart', score: 90 });
  app.screen = 'login';
  const login = parseSource(app.xml());
  const btn = describeNode(login, elementAt(login, 500, 800)!, 'android');
  expect(btn.selectors[0]).toMatchObject({ strategy: 'accessibilityId', value: 'login', score: 95 });
  expect(btn.accessibleName).toBe('login');
  // iOS hierarchy (points, name/label attributes)
  const ios = parseSource(`<XCUIElementTypeApplication name="Demo" x="0" y="0" width="390" height="844"><XCUIElementTypeButton type="XCUIElementTypeButton" name="checkout" label="Checkout" enabled="true" visible="true" x="20" y="700" width="350" height="50"/></XCUIElementTypeApplication>`);
  const ib = describeNode(ios, elementAt(ios, 100, 720)!);
  expect(ib.selectors[0]).toMatchObject({ strategy: 'accessibilityId', value: 'checkout' });
  expect(ib.selectors[1].value).toBe("//*[@label='Checkout']");
  expect(toW3C({ strategy: 'text', value: "Bob's", score: 1 }, 'ios')).toEqual({ using: 'xpath', value: `//*[@label=concat('Bob', "'", 's')]` });
  expect(() => toW3C({ strategy: 'css', value: '#x', score: 1 }, 'android')).toThrow(/do not work in native apps/);
});

test('appium allowlist, capabilities and credentials', async () => {
  expect(resolveAppiumUrl(undefined, {})).toBe('http://127.0.0.1:4723');
  const env = { APPIUM_URL: 'http://127.0.0.1:4723', APPIUM_ALLOWED_URLS: 'https://user:key@hub.devicecloud.example/wd/hub' };
  // A test names the cloud by its credential-free URL; the server adds the credentials from the environment.
  expect(resolveAppiumUrl({ serverUrl: 'https://hub.devicecloud.example/wd/hub', capabilities: {} }, env)).toBe('https://user:key@hub.devicecloud.example/wd/hub');
  expect(() => resolveAppiumUrl({ serverUrl: 'http://169.254.169.254/latest', capabilities: {} }, env)).toThrow(/not allowed/);
  expect(sessionCapabilities({ platform: 'ios', app: { capabilities: { deviceName: 'iPhone 15', 'appium:bundleId': 'com.x' } } })).toEqual({
    platformName: 'iOS', 'appium:deviceName': 'iPhone 15', 'appium:bundleId': 'com.x', 'appium:automationName': 'XCUITest', 'appium:newCommandTimeout': 300,
  });
  let seen: { url: string; auth?: string } | undefined;
  const wd = new WebDriverClient('https://user:s3cr%40t@hub.devicecloud.example/wd/hub', {
    fetch: (async (url: string, init: RequestInit) => { seen = { url, auth: (init.headers as Record<string, string>).Authorization }; return new Response(JSON.stringify({ value: { sessionId: 'x', capabilities: {} } })); }) as unknown as typeof fetch,
  });
  await wd.newSession({});
  expect(seen!.url).toBe('https://hub.devicecloud.example/wd/hub/session');
  expect(seen!.auth).toBe('Basic ' + Buffer.from('user:s3cr@t').toString('base64'));
  expect(wd.displayUrl).not.toContain('s3cr');
  const down = new WebDriverClient('http://127.0.0.1:9', { timeoutMs: 2000 });
  await expect(down.newSession({})).rejects.toThrow(/Cannot reach the app driver.*Is Appium running/);
});

test('native replay: login, swipe carousel, cart, checkbox, back button', async () => {
  const fake = await startFakeAppium();
  try {
    const vault = new SecretVault();
    vault.set('TEST_APP_PASSWORD', 'pw123');
    const t = loginTest();
    const engine = createEngine(t, { stepTimeoutMs: 2000, stepRetries: 0 }, { artifactsDir, vault, env: { APPIUM_URL: fake.url } });
    const ex = await engine.run();
    expect(ex.steps.map((s) => `${s.index + 1}:${s.status}${s.error ? ' ' + s.error : ''}`)).toEqual(t.actions.map((_, i) => `${i + 1}:passed`));
    expect(ex.status).toBe('passed');
    expect(ex.device).toBe('Android Fake Pixel 15');
    expect(ex.steps.every((s) => s.screenshot?.endsWith('.png'))).toBe(true);
    expect(fake.caps[0]).toMatchObject({ platformName: 'Android', 'appium:automationName': 'UiAutomator2', 'appium:appPackage': 'com.demo', 'appium:deviceName': 'Pixel 8' });
    expect(fake.app.log.some((l) => l.startsWith('swipe'))).toBe(true);
    // The password never reaches logs.
    expect(JSON.stringify(ex)).not.toContain('pw123');
  } finally { await fake.close(); }
});

test('native replay heals a renamed accessibility id with the recorded fallback', async () => {
  const fake = await startFakeAppium();
  fake.app.renamedLogin = true;
  try {
    const t = loginTest();
    t.actions = t.actions.slice(0, 4);
    const ex = await createEngine(t, { stepTimeoutMs: 1500, stepRetries: 0 }, { artifactsDir, env: { APPIUM_URL: fake.url, TEST_APP_PASSWORD: 'pw123' } }).run();
    expect(ex.status).toBe('passed');
    expect(ex.steps[2].healed).toBe(true);
    expect(ex.healProposals).toHaveLength(1);
    expect(ex.healProposals![0].selectors[0].value).toBe("//*[@text='LOG IN']");
  } finally { await fake.close(); }
});

test('native replay does not tap another element that took the position of a removed one', async () => {
  const fake = await startFakeAppium();
  try {
    const t = loginTest();
    const gone = target(sel('accessibilityId', 'help', 95), sel('xpath', "//*[@class='android.widget.Button']", 10));
    t.actions = [step({ type: 'tap', target: { ...gone, accessibleName: 'help', text: 'Help' } })];
    const ex = await createEngine(t, { stepTimeoutMs: 800, stepRetries: 0 }, { artifactsDir, env: { APPIUM_URL: fake.url } }).run();
    expect(ex.status).toBe('failed');
    expect(ex.steps[0].error).toContain('"login" instead of "help"');
  } finally { await fake.close(); }
});

test('native replay reports a clear failure and unsupported steps', async () => {
  const fake = await startFakeAppium();
  try {
    const t = loginTest();
    t.actions = [step({ type: 'hover', target: target(sel('accessibilityId', 'login')) }), step({ type: 'assert', assertion: { kind: 'url', expected: 'x' } }), step({ type: 'tap', target: target(sel('accessibilityId', 'nope')) })];
    const ex = await createEngine(t, { stepTimeoutMs: 800, stepRetries: 1, continueOnFailure: true }, { artifactsDir, env: { APPIUM_URL: fake.url } }).run();
    expect(ex.steps[0].status).toBe('passed'); // hover = long press on touch screens
    expect(ex.steps[1].error).toMatch(/url assertions are for web pages/);
    expect(ex.steps[1].attempts).toBe(1); // not retried
    expect(ex.steps[2].error).toMatch(/Element not found[\s\S]*accessibilityId=nope -> 0/);
    expect(ex.status).toBe('failed');
  } finally { await fake.close(); }
  // No Appium at all: one clear error.
  const t = loginTest();
  const ex = await createEngine(t, {}, { artifactsDir, env: { APPIUM_URL: 'http://127.0.0.1:9' } }).run();
  expect(ex.status).toBe('failed');
  expect(ex.logs.find((l) => l.level === 'error')!.message).toMatch(/Cannot reach the app driver/);
});

test('native recorder: taps, typing, secret field, swipe, assertion pick, back; the recording replays', async () => {
  const fake = await startFakeAppium();
  const s = new NativeRecorderSession({ artifactsDir, platform: 'android', app: { capabilities: { 'appium:appPackage': 'com.demo' } }, env: { APPIUM_URL: fake.url }, pollMs: 60_000, screenshots: false });
  const frames: string[] = [];
  s.on('frame', (f) => frames.push(f.mime));
  try {
    await s.start();
    await s.startScreencast();
    expect(s.viewport).toEqual({ width: 1080, height: 2340 });
    const tap = async (x: number, y: number) => { await s.input({ type: 'mousedown', x, y }); await s.input({ type: 'mouseup', x, y }); };
    await tap(500, 450);
    await s.input({ type: 'text', text: 'alicx' });
    await s.input({ type: 'keydown', key: 'Backspace' });
    await s.input({ type: 'text', text: 'e' });
    await tap(500, 600);
    await s.input({ type: 'text', text: 'pw123' });
    await tap(500, 800);
    expect(fake.app.screen).toBe('home');
    await s.input({ type: 'mousedown', x: 800, y: 700 });
    await s.input({ type: 'mousemove', x: 500, y: 705 });
    await s.input({ type: 'mouseup', x: 300, y: 705 });
    expect(fake.app.offer).toBe(2);
    await tap(500, 1050);
    expect(fake.app.cart).toBe(1);
    // assertion pick: no tap reaches the app
    await s.setMode('assert');
    const picked = new Promise<{ target: ElementTarget; snapshot: { text?: string } }>((r) => s.once('pick', r));
    await tap(150, 1250);
    const p = await picked;
    expect(fake.app.cart).toBe(1);
    expect(p.snapshot.text).toBe('Cart: 1');
    s.addAction(step({ type: 'assert', target: p.target, assertion: { kind: 'hasText', expected: p.snapshot.text } }));
    await s.setMode('record');
    await s.history('goBack');
    expect(fake.app.screen).toBe('login');
  } finally { await s.stop(); }
  await fake.close();

  expect(s.actions.map((a) => a.type)).toEqual(['fill', 'fill', 'tap', 'swipe', 'tap', 'assert', 'goBack']);
  const [user, pass, login, swipe] = s.actions as [Extract<Action, { type: 'fill' }>, Extract<Action, { type: 'fill' }>, Action, Extract<Action, { type: 'swipe' }>];
  expect(user.value).toBe('alice');
  expect(user.target.selectors[0]).toMatchObject({ strategy: 'id', value: 'com.demo:id/username' });
  expect(pass.secretVariable).toBe('TEST_PASSWORD');
  expect(user.target.selectors.some((x) => x.value.includes('@text'))).toBe(false); // typed text is no locator
  expect(pass.value).toBe('');
  expect(s.vault.get(pass.secretVariable!)).toBe('pw123');
  expect(login.target!.selectors[0]).toMatchObject({ strategy: 'accessibilityId', value: 'login' });
  expect(swipe).toMatchObject({ direction: 'left' });
  expect(swipe.target!.selectors[0]).toMatchObject({ strategy: 'id', value: 'com.demo:id/offers' });
  expect(frames.length).toBeGreaterThan(0);
  expect(frames[0]).toBe('image/png');

  // The recording replays on a fresh app.
  const fresh = await startFakeAppium();
  try {
    const t: TestCase = { ...loginTest(), actions: s.actions };
    const ex = await createEngine(t, { stepTimeoutMs: 2000, stepRetries: 0 }, { artifactsDir, vault: s.vault, env: { APPIUM_URL: fresh.url } }).run();
    expect(ex.steps.map((x) => `${x.status}${x.error ? ' ' + x.error : ''}`)).toEqual(s.actions.map(() => 'passed'));
    expect(fresh.app.cart).toBe(1);
  } finally { await fresh.close(); }
});

test('native tests generate a WebdriverIO (Appium) script', () => {
  const code = generateAppiumTest(loginTest());
  expect(code).toContain(`import { remote } from 'webdriverio';`);
  expect(code).toContain(`"appium:appPackage": "com.demo"`);
  expect(code).toContain(`await driver.$('id=com.demo:id/username').setValue(\`\${testData.user}\`);`);
  expect(code).toContain(`await driver.$('id=com.demo:id/password').setValue(process.env.TEST_APP_PASSWORD ?? '');`);
  expect(code).toContain(`await driver.$('~login').click();`);
  expect(code).toContain(`await driver.action('pointer'`);
  expect(code).toContain(`await driver.back();`);
  expect(code).toContain('Secrets are never recorded');
});
