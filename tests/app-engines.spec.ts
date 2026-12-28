/**
 * What every engine shares (src/replay/BaseReplayEngine.ts), checked on the
 * app engines: Android over a fake Appium server and Windows over a fake
 * Windows driver. Clean-up steps, generated data, data rows, shared steps and
 * failure triage must work there as they do for web tests.
 */
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { startFakeAppium } from './fake-appium.js';
import { FakeWindowsDriver } from './fake-windows-driver.js';
import { TMP } from './helpers.js';
import { createEngine } from '../src/replay/engines.js';
import { SecretVault } from '../src/recorder/secrets.js';
import type { Action, ElementTarget, Execution, ExecutionOptions, TestCase } from '../src/model/actions.js';

let seq = 0;
const step = (a: Partial<Action> & { type: Action['type'] }) => ({ id: `s${++seq}`, timestamp: 0, pageAlias: 'page', metadata: { url: '' }, ...a }) as Action;
const target = (strategy: ElementTarget['selectors'][0]['strategy'], value: string): ElementTarget => ({ tagName: 'View', selectors: [{ strategy, value, score: 90 }] });

/** One text box and one missing element per app, so the same test bodies run on both. */
interface App {
  box: ElementTarget;
  missing: ElementTarget;
  typed(): string;
  run(actions: Action[], extra?: Partial<TestCase>, options?: ExecutionOptions, vault?: SecretVault): Promise<Execution>;
  stop(): Promise<unknown> | void;
}

const base = { id: 'app', name: 'App test', projectId: 'tests', createdAt: 0, updatedAt: 0, viewport: { width: 1080, height: 2340 }, variables: {} };
const quick: ExecutionOptions = { stepTimeoutMs: 600, stepRetries: 0, screenshots: 'off' };
const artifactsDir = path.join(TMP, 'app-engines');

const APPS: Record<string, () => Promise<App>> = {
  android: async () => {
    const srv = await startFakeAppium();
    const env = { APPIUM_URL: srv.url };
    return {
      box: target('id', 'com.demo:id/username'), missing: target('id', 'com.demo:id/nothing'), typed: () => srv.app.username, stop: () => srv.close(),
      run: (actions, extra, options, vault = new SecretVault()) => createEngine({ ...base, platform: 'android', app: { capabilities: { 'appium:appPackage': 'com.demo', deviceName: 'Pixel 8' } }, actions, ...extra }, { ...quick, ...options }, { artifactsDir, vault, env }).run(),
    };
  },
  windows: async () => {
    const driver = await new FakeWindowsDriver().start();
    return {
      box: target('accessibilityId', 'userName'), missing: target('accessibilityId', 'nothing'), typed: () => driver.value('userName'), stop: () => driver.stop(),
      run: (actions, extra, options, vault = new SecretVault()) => createEngine({ ...base, platform: 'windows', app: { capabilities: { app: 'C:\\demo.exe' } }, actions, ...extra }, { ...quick, ...options }, { artifactsDir, vault, desktop: { driverUrl: driver.url } }).run(),
    };
  },
};

for (const [name, start] of Object.entries(APPS)) {
  test.describe(name, () => {
    let app: App;
    test.beforeEach(async () => { app = await start(); });
    test.afterEach(async () => { await app.stop(); });

    test('clean-up steps run after a failure, and the failure is explained', async () => {
      const ex = await app.run([
        step({ type: 'click', target: app.missing }),
        step({ type: 'fill', target: app.box, value: 'not typed' }),
        step({ type: 'fill', target: app.box, value: 'cleaned up', always: true }),
      ]);
      expect(ex.status).toBe('failed');
      expect(ex.steps.map((s) => s.status)).toEqual(['failed', 'skipped', 'passed']);
      expect(app.typed()).toBe('cleaned up');
      expect(ex.triage).toMatchObject({ category: 'test-maintenance' });
      expect(ex.triage!.headline).toMatch(/^Element not found: /);
    });

    test('generated data and data rows are filled in, the same for a seed', async () => {
      const actions = [step({ type: 'clear', target: app.box }), step({ type: 'fill', target: app.box, value: '${who}-${fake.firstName}-${unique}' })];
      const extra = { dataRows: [{ who: 'ann' }, { who: 'bob' }] };
      const ex = await app.run(actions, extra, { dataRow: 1, seed: 'fixed' });
      expect(ex.status).toBe('passed');
      const first = app.typed();
      expect(first).toMatch(/^bob-\p{L}+-[a-z0-9]{8}$/u);
      expect(ex.data).toMatchObject({ seed: 'fixed', row: 1 });
      await app.run(actions, extra, { dataRow: 1, seed: 'fixed' });
      expect(app.typed()).toBe(first);
      const none = await app.run(actions, extra, { dataRow: 5 });
      expect(none.status).toBe('failed');
      expect(none.logs.at(-1)!.message).toMatch(/Data row 6 does not exist/);
    });

    test('shared steps run in place, with their own clean-up', async () => {
      const flow = (steps: Action[]) => step({ type: 'useFlow', flowId: 'f1', flowName: 'Sign in', steps } as never);
      const ok = await app.run([flow([step({ type: 'fill', target: app.box, value: 'shared' })])]);
      expect(ok.status).toBe('passed');
      expect(ok.steps[0].children!.map((c) => c.status)).toEqual(['passed']);
      expect(app.typed()).toBe('shared');
      const bad = await app.run([flow([step({ type: 'click', target: app.missing }), step({ type: 'fill', target: app.box, value: 'x' }), step({ type: 'fill', target: app.box, value: 'tidy', always: true })])]);
      expect(bad.status).toBe('failed');
      expect(bad.steps[0].children!.map((c) => c.status)).toEqual(['failed', 'skipped', 'passed']);
      expect(bad.steps[0].error).toMatch(/^Shared step 1\.1 failed: Element not found/);
    });

    test('a secret read from the environment is typed and masked', async () => {
      process.env.HW_APP_SECRET = 's3cret-from-env';
      try {
        const ex = await app.run([
          step({ type: 'clear', target: app.box }), step({ type: 'fill', target: app.box, value: '', secretVariable: 'HW_APP_SECRET' }),
          step({ type: 'assert', target: app.box, assertion: { kind: 'hasText', expected: 'something else' } }),
        ]);
        expect(app.typed()).toBe('s3cret-from-env');
        expect(ex.steps[2].status).toBe('failed');
        expect(JSON.stringify(ex)).not.toContain('s3cret-from-env');
      } finally { delete process.env.HW_APP_SECRET; }
    });
  });
}

test('the Windows driver answers with the standard W3C element id', async () => {
  // The id is fixed by the WebDriver standard, and NovaWindows sends nothing else. A wrong one, copied into the fake driver, once hid that.
  const driver = await new FakeWindowsDriver().start();
  try {
    const post = async (p: string, body: unknown) => (await (await fetch(driver.url + p, { method: 'POST', body: JSON.stringify(body) })).json()).value;
    const { sessionId } = await post('/session', { capabilities: { alwaysMatch: { 'appium:app': 'demo.exe' } } });
    const [el] = await post(`/session/${sessionId}/elements`, { using: 'accessibility id', value: 'userName' });
    expect(Object.keys(el)).toEqual(['element-6066-11e4-a52e-4f735466cecf']);
  } finally { await driver.stop(); }
});
