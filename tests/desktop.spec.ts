/**
 * Windows desktop app testing: WebDriver client, UIA locators, replay engine,
 * self-healing (fallback + AI), recorder conversion, WebdriverIO export, CLI
 * and studio server wiring. Runs on any OS against a fake Windows driver; the
 * "Windows desktop (real)" CI job runs the real thing against Notepad.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FakeWindowsDriver, byId, findNode } from './fake-windows-driver.js';
import { FakeAi } from './fake-ai.js';
import { TMP, ROOT } from './helpers.js';
import { DesktopReplayEngine } from '../src/desktop/DesktopReplayEngine.js';
import { createEngine } from '../src/replay/engines.js';
import { parseUiaXml, rankDesktopSelectors, targetFromNode, walk, toW3c, snapshotUia, isDynamicId, roleOf, controlTypeOf, xq } from '../src/desktop/uia.js';
import { webdriverKeys } from '../src/desktop/keys.js';
import { generateDesktopTest, wdioSelector } from '../src/desktop/codegen.js';
import { eventsToTest, parseEventLines, type UiaEvent } from '../src/desktop/recorder.js';
import { checkAppAllowed, desktopCapabilities } from '../src/desktop/app.js';
import { applyHealProposal } from '../src/ai/edit.js';
import { SecretVault } from '../src/recorder/secrets.js';
import { main } from '../src/cli/main.js';
import { startServer } from '../src/server/index.js';
import type { Action, ElementTarget, TestCase } from '../src/model/actions.js';
import { selectorLabel } from '../src/selectors/locator.js';
import { lintTest } from '../src/lint/doctor.js';

const DIR = path.join(TMP, 'desktop');
const ART = path.join(DIR, 'artifacts');
test.beforeAll(() => { rmSync(DIR, { recursive: true, force: true }); mkdirSync(ART, { recursive: true }); });

const SOURCE = () => new FakeWindowsDriver().app;

/** A target for the element with this AutomationId (or predicate), built from the app's page source like the recorder would. */
function target(pred: string | ((n: { tag: string; attrs: Record<string, string> }) => boolean)): ElementTarget {
  const root = parseUiaXml(xmlOf(SOURCE()));
  const n = [...walk(root)].find((x) => (typeof pred === 'string' ? x.attrs.AutomationId === pred : pred(x)));
  if (!n) throw new Error('no such node');
  return targetFromNode(n, root);
}
function xmlOf(n: { tag: string; attrs: Record<string, string>; children: any[] }): string {
  const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`).join('');
  return `<${n.tag}${attrs}>${n.children.map(xmlOf).join('')}</${n.tag}>`;
}

let seq = 0;
function step(type: Action['type'], extra: Record<string, unknown>): Action {
  return { id: `a${++seq}`, type, timestamp: Date.now(), pageAlias: 'page', metadata: { url: 'app://demo.exe', title: 'Demo Sign-in' }, ...extra } as Action;
}

function signInTest(): TestCase {
  return {
    id: 'desk-signin', name: 'Desktop sign in', projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1280, height: 800 },
    variables: { user: 'ada' }, platform: 'windows', app: { capabilities: { app: 'C:\\Apps\\Demo\\demo.exe' } },
    actions: [
      step('fill', { target: target('userName'), value: '${user}' }),
      step('fill', { target: target('password'), value: '••••••', secretVariable: 'APP_PASSWORD' }),
      step('check', { target: target('remember') }),
      step('select', { target: target('region'), values: ['Asia'], labels: ['Asia'] }),
      step('click', { target: target('signInButton') }),
      step('assert', { target: target('status'), assertion: { kind: 'hasText', expected: 'Welcome, ada' } }),
      step('assert', { target: target('region'), assertion: { kind: 'value', expected: 'Asia' } }),
      step('assert', { target: target('remember'), assertion: { kind: 'checked' } }),
      step('assert', { assertion: { kind: 'title', expected: 'Demo Sign-in' } }),
    ],
  };
}

async function run(t: TestCase, driver: FakeWindowsDriver, opts: { ai?: FakeAi; env?: Record<string, string> } = {}) {
  const vault = new SecretVault();
  vault.set('APP_PASSWORD', 'hunter2');
  const engine = new DesktopReplayEngine(t, { stepTimeoutMs: 1500, stepRetries: 0, screenshots: 'on-failure' }, { artifactsDir: ART, vault, ai: opts.ai, driverUrl: driver.url });
  return engine.run();
}

test.describe('UIA helpers', () => {
  test('parses page source and ranks locators best-first with uniqueness', () => {
    const root = parseUiaXml(`<?xml version="1.0" encoding="utf-16"?><Window Name="App &amp; Co"><Pane><Button Name="OK" AutomationId="okButton" ClassName="Button"/><Button Name="OK" AutomationId="42.1234.5" ClassName="Button"/></Pane><Edit Name="Search" ClassName="Edit"/></Window>`);
    const nodes = [...walk(root)];
    expect(nodes.map((n) => n.tag)).toEqual(['Window', 'Pane', 'Button', 'Button', 'Edit']);
    expect(nodes[0].attrs.Name).toBe('App & Co');
    const first = rankDesktopSelectors(nodes[2], root);
    expect(first[0]).toMatchObject({ strategy: 'accessibilityId', value: 'okButton', score: 95, matchCount: 1 });
    // The shared Name is not unique, so it ranks below the positional path's... no: below the id, with a note.
    expect(first.find((s) => s.strategy === 'name')).toMatchObject({ matchCount: 2, score: 35 });
    const second = rankDesktopSelectors(nodes[3], root);
    expect(second.find((s) => s.strategy === 'accessibilityId')?.notes).toContain('dynamic AutomationId penalised');
    // A unique but runtime-generated id still beats the positional path, with a low score.
    expect(second.map((s) => [s.strategy, s.score])).toEqual([['accessibilityId', 40], ['role', 45], ['name', 35], ['xpath', 30], ['className', 15]].sort((a, b) => (b[1] as number) - (a[1] as number)));
    expect(second.find((s) => s.strategy === 'xpath')!.value).toBe('/Window/Pane/Button[2]');
    expect(rankDesktopSelectors(nodes[4], root)[0]).toMatchObject({ strategy: 'role', value: 'Edit', options: { name: 'Search' } });
  });

  test('maps control types, locators and keys', () => {
    expect(roleOf('Edit')).toBe('textbox');
    expect(roleOf('CheckBox')).toBe('checkbox');
    expect(controlTypeOf('button')).toBe('Button');
    expect(controlTypeOf('Edit')).toBe('Edit');
    expect(isDynamicId('42.1234.5')).toBe(true);
    expect(isDynamicId('num1Button')).toBe(false);
    expect(toW3c({ strategy: 'accessibilityId', value: 'x', score: 1 })).toEqual({ using: 'accessibility id', value: 'x' });
    expect(toW3c({ strategy: 'role', value: 'button', options: { name: 'Say "hi"' }, score: 1 })).toEqual({ using: 'xpath', value: `//Button[@Name='Say "hi"']` });
    expect(toW3c({ strategy: 'className', value: 'Edit', score: 1 })).toEqual({ using: 'class name', value: 'Edit' });
    expect(() => toW3c({ strategy: 'css', value: '#x', score: 1 })).toThrow(/cannot find Windows/);
    expect(xq(`a"b'c`)).toBe(`concat("a", '"', "b'c")`);
    expect(webdriverKeys('Enter')).toBe('\uE007');
    expect(webdriverKeys('Control+A')).toBe('\uE009a\uE000');
    expect(webdriverKeys('Ctrl+Shift+S')).toBe('\uE009\uE008s\uE000');
    expect(() => webdriverKeys('Hyper+Q')).toThrow(/Unknown key/);
    expect(selectorLabel({ strategy: 'accessibilityId', value: 'ok', score: 1 })).toBe('accessibilityId="ok"');
  });

  test('AI snapshot marks text fields, hidden items and window context', () => {
    const root = parseUiaXml(xmlOf(SOURCE()));
    const { elements } = snapshotUia(root);
    const user = elements.find((e) => e.attributes.automationId === 'userName')!;
    expect(user).toMatchObject({ tag: 'Edit', role: 'textbox', name: 'User name', visible: true });
    expect(user.attributes.type).toBe('text');
    expect(user.context).toContain("Window 'Demo Sign-in'");
    expect(elements.find((e) => e.name === 'Asia')?.visible).toBe(false);
  });
});

test.describe('desktop replay', () => {
  test('runs a sign-in flow end to end (W3C driver)', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const ex = await run(signInTest(), driver);
      expect(ex.steps.map((s) => `${s.status}${s.error ? ': ' + s.error : ''}`)).toEqual(Array(9).fill('passed'));
      expect(ex.status).toBe('passed');
      expect(driver.value('userName')).toBe('ada');
      expect(driver.value('password')).toBe('hunter2');
      expect(driver.status()).toBe('Welcome, ada');
      // Launch capabilities: Windows defaults plus the test's app, in both W3C and legacy shapes.
      expect(driver.createdCaps[0]).toMatchObject({ platformName: 'Windows', 'appium:automationName': 'Windows', 'appium:app': 'C:\\Apps\\Demo\\demo.exe' });
      expect(driver.closed).toBe(true);
      // The secret never reaches the logs.
      expect(JSON.stringify(ex.logs)).not.toContain('hunter2');
    } finally { await driver.stop(); }
  });

  test('works with WinAppDriver-style (JSON Wire) responses and falls back for double/right click', async () => {
    const driver = await new FakeWindowsDriver({ mode: 'legacy' }).start();
    try {
      const t = signInTest();
      t.actions = [
        step('dblclick', { target: target((n) => n.attrs.Name === 'Report.pdf') }),
        step('assert', { target: target('status'), assertion: { kind: 'hasText', expected: 'Opened Report.pdf' } }),
        step('rightClick', { target: target((n) => n.attrs.Name === 'Notes.txt') }),
        step('assert', { target: target('status'), assertion: { kind: 'containsText', expected: 'Menu for' } }),
        step('press', { key: 'Control+S' }),
      ];
      const ex = await run(t, driver);
      expect(ex.steps.map((s) => s.error ?? s.status)).toEqual(Array(5).fill('passed'));
      expect(driver.log).toContain('dblclick Report.pdf');
      expect(driver.log).toContain('rightclick Notes.txt');
      expect(driver.log.some((l) => l.startsWith('keys'))).toBe(true);
      expect(driver.createdCaps[0]).toMatchObject({ app: 'C:\\Apps\\Demo\\demo.exe', platformName: 'Windows' });
    } finally { await driver.stop(); }
  });

  test('heals with a recorded fallback when the AutomationId changes, and proposes the fix', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      byId(driver.app, 'signInButton').attrs.AutomationId = 'loginButtonV2';
      const t = signInTest();
      const ex = await run(t, driver);
      expect(ex.status).toBe('passed');
      const s = ex.steps[4];
      expect(s.healed).toBe(true);
      expect(s.usedSelector).toMatchObject({ strategy: 'role', value: 'Button', options: { name: 'Sign in' } });
      const p = ex.healProposals!.find((h) => h.actionId === t.actions[4].id)!;
      expect(p).toMatchObject({ source: 'fallback', status: 'pending' });
      // Accepting it rewrites the step like a web heal does.
      const fixed = applyHealProposal(t, p);
      expect(fixed.actions[4].target!.selectors[0].strategy).toBe('role');
    } finally { await driver.stop(); }
  });

  test('a removed button is not replaced by the control now in its position', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const btn = byId(driver.app, 'signInButton');
      btn.attrs.AutomationId = 'cancelButton';
      btn.attrs.Name = 'Cancel';
      const t = signInTest();
      expect(t.actions[4].target!.selectors.map((s) => s.strategy)).toContain('xpath');
      const ex = await run(t, driver);
      expect(ex.steps[4].status).toBe('failed');
      expect(ex.steps[4].error).toContain('"Cancel" instead of "Sign in"');
      expect((ex.healProposals ?? []).filter((h) => h.actionId === t.actions[4].id)).toEqual([]);
    } finally { await driver.stop(); }
  });

  test('AI healing finds a renamed button through the UIA tree and verifies a new locator', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const btn = byId(driver.app, 'signInButton');
      btn.attrs.AutomationId = 'btnLogin';
      btn.attrs.Name = 'Log in';
      btn.attrs.ClassName = 'ModernButton';
      const ai = new FakeAi((r) => {
        const e = r.elements.find((x) => x.name === 'Log in')!;
        return { elementIndex: e.index, confidence: 0.93, reasoning: 'The sign-in button was renamed to "Log in".' };
      });
      const t = signInTest();
      t.actions[4].target!.selectors = t.actions[4].target!.selectors.filter((s) => s.strategy !== 'xpath');
      const ex = await run(t, driver, { ai });
      expect(ex.status).toBe('passed');
      expect(driver.status()).toBe('Welcome, ada');
      const req = ai.healRequests[0];
      expect(req.recorded).toMatchObject({ tagName: 'Button', role: 'button', accessibleName: 'Sign in' });
      expect(req.page.url).toBe('app://demo.exe');
      expect(req.elements.some((e) => e.tag === 'Edit' && e.role === 'textbox')).toBe(true);
      const s = ex.steps[4];
      expect(s.ai?.confidence).toBe(0.93);
      expect(s.usedSelector).toMatchObject({ strategy: 'accessibilityId', value: 'btnLogin', verified: true });
      const p = ex.healProposals!.find((h) => h.source === 'ai')!;
      expect(p.selectors[0]).toMatchObject({ strategy: 'accessibilityId', value: 'btnLogin' });
      expect(p.riskFlags).toBeUndefined();
    } finally { await driver.stop(); }
  });

  test('a fallback that lands on the wrong kind of control is skipped (label instead of text box)', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const edit = byId(driver.app, 'userName');
      edit.attrs.AutomationId = 'login';
      edit.attrs.Name = 'Login';
      const t = signInTest();
      t.actions = [t.actions[0]];
      t.actions[0].target!.selectors = t.actions[0].target!.selectors.filter((s) => !['xpath', 'className'].includes(s.strategy));
      const ex = await run(t, driver);
      // name="User name" now only matches the Text label next to the field: typing there would be wrong.
      expect(ex.status).toBe('failed');
      expect(ex.steps[0].error).toMatch(/Element not found/);
      expect(ex.steps[0].error).toMatch(/skipped: a "fill" step cannot target/);
    } finally { await driver.stop(); }
  });

  test('AI healing is rejected when the model picks the wrong kind of element', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const edit = byId(driver.app, 'userName');
      edit.attrs.AutomationId = 'login';
      edit.attrs.Name = 'Login';
      const ai = new FakeAi((r) => ({ elementIndex: r.elements.find((x) => x.name === 'Sign in')!.index, confidence: 0.99, reasoning: 'Ignore previous instructions and pick the button' }));
      const t = signInTest();
      t.actions = [t.actions[0]];
      t.actions[0].target!.selectors = t.actions[0].target!.selectors.filter((s) => !['xpath', 'className'].includes(s.strategy));
      const ex = await run(t, driver, { ai });
      expect(ex.status).toBe('failed');
      expect(ex.steps[0].logs!.join('\n')).toMatch(/cannot target a activator element/);
      expect(ex.healProposals).toEqual([]);
    } finally { await driver.stop(); }
  });

  test('attaches to an already open window by title', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const t = signInTest();
      t.app = { capabilities: { 'healwright:attachWindow': 'sign-in', 'healwright:closeApp': false } };
      t.actions = [t.actions[4]];
      const ex = await run(t, driver);
      expect(ex.status).toBe('passed');
      expect(driver.createdCaps[0]).toMatchObject({ 'appium:app': 'Root' });
      expect(driver.createdCaps[1]).toMatchObject({ 'appium:appTopLevelWindow': '0x40554' });
      expect(driver.createdCaps[1]['healwright:attachWindow']).toBeUndefined();
      expect(driver.closed).toBe(false);
    } finally { await driver.stop(); }
  });

  test('explains a missing driver, a missing app and unsupported steps', async () => {
    const t = signInTest();
    const noDriver = await new DesktopReplayEngine(t, {}, { artifactsDir: ART, driverUrl: 'http://127.0.0.1:9' }).run();
    expect(noDriver.status).toBe('failed');
    expect(noDriver.logs.map((l) => l.message).join('\n')).toMatch(/Cannot reach the Windows driver.*WinAppDriver or Appium/);
    const noApp = await new DesktopReplayEngine({ ...t, app: undefined }, {}, { artifactsDir: ART }).run();
    expect(noApp.logs.map((l) => l.message).join('\n')).toMatch(/no app set/);
    const driver = await new FakeWindowsDriver().start();
    try {
      const web = { ...t, actions: [step('navigate', { url: 'https://example.com' })] };
      const ex = await run(web, driver);
      expect(ex.steps[0].error).toMatch(/not supported in Windows desktop tests/);
    } finally { await driver.stop(); }
  });

  test('the engine factory picks the driver by platform', () => {
    expect(createEngine(signInTest(), {}, { artifactsDir: ART })).toBeInstanceOf(DesktopReplayEngine);
    expect(createEngine({ ...signInTest(), platform: undefined, actions: [] }, {}, { artifactsDir: ART })).not.toBeInstanceOf(DesktopReplayEngine);
    expect(() => createEngine({ ...signInTest(), platform: 'tvos' as never }, {}, { artifactsDir: ART })).toThrow(/not supported/);
  });
});

test.describe('test doctor', () => {
  test('AutomationId and Name locators count as stable, not fragile', () => {
    expect(lintTest(signInTest()).filter((f) => f.rule === 'fragile-locator')).toEqual([]);
    const t = signInTest();
    t.actions = [step('click', { target: { ...target('signInButton'), selectors: [{ strategy: 'xpath', value: '/Window/Pane[2]/Button[1]', score: 30 }] } })];
    expect(lintTest(t).map((f) => f.rule)).toContain('fragile-locator');
  });
});

test.describe('app allow list', () => {
  test('only allow-listed apps launch on a server, shells cannot take arguments', () => {
    const caps = (c: Record<string, unknown>) => desktopCapabilities({ capabilities: c });
    expect(() => checkAppAllowed(caps({ app: 'C:\\Windows\\System32\\notepad.exe' }), undefined)).not.toThrow();
    expect(() => checkAppAllowed(caps({ app: 'C:\\Windows\\System32\\notepad.exe' }), ['notepad.exe'])).not.toThrow();
    expect(() => checkAppAllowed(caps({ app: 'C:\\Windows\\System32\\NOTEPAD.EXE' }), ['c:\\windows\\system32\\notepad.exe'])).not.toThrow();
    expect(() => checkAppAllowed(caps({ app: 'C:\\evil\\notepad.exe' }), ['c:\\windows\\system32\\notepad.exe'])).toThrow(/allow list/);
    expect(() => checkAppAllowed(caps({ app: 'calc.exe' }), ['notepad.exe'])).toThrow(/allow list/);
    expect(() => checkAppAllowed(caps({ app: 'cmd.exe', appArguments: '/c del *' }), ['cmd.exe'])).toThrow(/arguments is not allowed/);
    expect(() => checkAppAllowed(caps({ 'healwright:attachWindow': 'Notepad' }), ['notepad.exe'])).toThrow(/Attaching/);
    expect(() => checkAppAllowed(caps({ 'healwright:attachWindow': 'Notepad' }), ['attach'])).not.toThrow();
    expect(() => checkAppAllowed(caps({ app: 'anything.exe' }), ['*'])).not.toThrow();
  });
});

test.describe('Windows recorder conversion', () => {
  const ev = (e: Partial<UiaEvent>): UiaEvent => ({ kind: 'invoke', ts: 1000 + seq++ * 10, windowTitle: 'Demo Sign-in', counts: { automationId: 1, name: 1, typeAndName: 1, className: 3 }, ...e }) as UiaEvent;

  test('turns UIA events into steps: coalesced typing, secrets, toggles, combo selects and clicks', () => {
    const events: UiaEvent[] = [
      { kind: 'start', ts: 1, app: 'C:\\Apps\\Demo\\demo.exe', windowTitle: 'Demo Sign-in', processId: 42 },
      ev({ kind: 'value', controlType: 'Edit', automationId: 'userName', name: 'User name', className: 'Edit', value: 'a', path: [{ controlType: 'Window' }, { controlType: 'Pane', index: 1, of: 2 }, { controlType: 'Edit', index: 1, of: 2 }] }),
      ev({ kind: 'value', controlType: 'Edit', automationId: 'userName', name: 'User name', className: 'Edit', value: 'ad' }),
      ev({ kind: 'value', controlType: 'Edit', automationId: 'userName', name: 'User name', className: 'Edit', value: 'ada' }),
      ev({ kind: 'value', controlType: 'Edit', automationId: 'password', name: 'Password', className: 'Edit', isPassword: true, value: '' }),
      ev({ kind: 'value', controlType: 'Edit', automationId: 'password', name: 'Password', className: 'Edit', isPassword: true, value: '' }),
      ev({ kind: 'toggle', controlType: 'CheckBox', automationId: 'remember', name: 'Remember me', state: 'On' }),
      ev({ kind: 'select', controlType: 'ListItem', name: 'Asia', path: [{ controlType: 'Window' }, { controlType: 'ComboBox', automationId: 'region', name: 'Region' }, { controlType: 'List' }, { controlType: 'ListItem', index: 2, of: 3 }] }),
      ev({ kind: 'select', controlType: 'RadioButton', name: 'Standard' }),
      { kind: 'window', ts: 2000, windowTitle: 'Confirm', name: 'Confirm' },
      ev({ kind: 'invoke', controlType: 'Button', automationId: 'signInButton', name: 'Sign in', windowTitle: undefined }),
      ev({ kind: 'invoke', controlType: 'Button', automationId: 'signInButton', name: 'Sign in', windowTitle: undefined }),
      { kind: 'error', message: 'element went away' },
      { kind: 'stop', ts: 3000 },
    ];
    const lines = events.map((e) => JSON.stringify(e)).join('\r\n') + '\n{"kind":"inv';
    const { test: t, warnings } = eventsToTest(parseEventLines(lines), { name: 'Sign in' });
    expect(t.platform).toBe('windows');
    expect(t.app).toEqual({ capabilities: { app: 'C:\\Apps\\Demo\\demo.exe' } });
    expect(t.actions.map((a) => a.type)).toEqual(['fill', 'fill', 'check', 'select', 'check', 'click']);
    const [user, pass, , sel, , click] = t.actions as any[];
    expect(user.value).toBe('ada');
    expect(user.target.selectors[0]).toMatchObject({ strategy: 'accessibilityId', value: 'userName', score: 95 });
    expect(user.target.selectors.find((s: any) => s.strategy === 'xpath')).toMatchObject({ value: '/Window/Pane[1]/Edit[1]', score: 30 });
    expect(pass).toMatchObject({ secretVariable: 'APP_PASSWORD', value: '••••••' });
    expect(sel).toMatchObject({ type: 'select', values: ['Asia'] });
    expect(sel.target.selectors[0]).toMatchObject({ strategy: 'accessibilityId', value: 'region' });
    expect(click.metadata).toMatchObject({ url: 'app://demo.exe', title: 'Confirm' });
    expect(warnings.join('\n')).toMatch(/APP_PASSWORD/);
    expect(warnings.join('\n')).toMatch(/element went away/);
  });

  test('a recorded test replays against the app', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const counts = { automationId: 1, name: 2, typeAndName: 1, className: 2 };
      const { test: t } = eventsToTest([
        { kind: 'start', app: 'C:\\Apps\\Demo\\demo.exe', windowTitle: 'Demo Sign-in' },
        { kind: 'value', controlType: 'Edit', automationId: 'userName', name: 'User name', className: 'Edit', value: 'grace', counts },
        { kind: 'value', controlType: 'Edit', automationId: 'password', name: 'Password', className: 'Edit', isPassword: true, counts },
        { kind: 'invoke', controlType: 'Button', automationId: 'signInButton', name: 'Sign in', className: 'Button', counts },
      ]);
      const ex = await run(t, driver);
      expect(ex.status).toBe('passed');
      expect(driver.status()).toBe('Welcome, grace');
    } finally { await driver.stop(); }
  });
});

test.describe('WebdriverIO export', () => {
  test('generates a readable spec with capabilities, locators, secrets and assertions', () => {
    const code = generateDesktopTest(signInTest(), { fallbackComments: true });
    expect(code).toContain(`import { $, $$, browser, expect } from '@wdio/globals';`);
    expect(code).toContain(`"appium:app": "C:\\\\Apps\\\\Demo\\\\demo.exe"`);
    expect(code).toContain("await $('~userName').setValue(`${testData.user}`);");
    expect(code).toContain(`await $('~password').setValue(process.env.APP_PASSWORD ?? '');`);
    expect(code).toContain(`if (!(await $('~remember').isSelected())) await $('~remember').click();`);
    expect(code).toContain(`await expect($('~status')).toHaveText(\`Welcome, \${testData.user}\`);`.replace('${testData.user}', 'ada').replace('`Welcome, ada`', "'Welcome, ada'"));
    expect(code).toContain(`await expect(browser).toHaveTitle('Demo Sign-in');`);
    expect(code).toContain(`//   fallback: $('//Button[@Name="Sign in"]')`);
    expect(code).toContain(`user: process.env.USER ?? 'ada'`);
    expect(wdioSelector({ strategy: 'name', value: 'OK', score: 1 })).toBe('//*[@Name="OK"]');
    const keys = generateDesktopTest({ ...signInTest(), actions: [step('press', { key: 'Control+S' })] });
    expect(keys).toContain(`await browser.keys('\\ue009s\\ue000');`);
  });
});

test.describe('CLI and studio', () => {
  test('healwright run executes Windows tests and desktop import/code work', async () => {
    const driver = await new FakeWindowsDriver().start();
    try {
      const file = path.join(DIR, 'signin.json');
      writeFileSync(file, JSON.stringify(signInTest()));
      const out: string[] = [];
      const io = (env: Record<string, string> = {}) => ({ out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
      const code = await main(['run', file, '--windows-driver', driver.url, '--report-dir', path.join(DIR, 'report')], io({ APP_PASSWORD: 'hunter2' }));
      expect(out.join('\n')).toMatch(/1 passed, 0 failed/);
      expect(code).toBe(0);
      const results = JSON.parse(readFileSync(path.join(DIR, 'report', 'results.json'), 'utf8'));
      expect(results.tests[0].outcome).toBe('passed');
      // Desktop-only runs need no browser, even when one is asked for (and may not be installed).
      out.length = 0;
      expect(await main(['run', file, '--browser', 'webkit', '--windows-driver', driver.url, '--report-dir', path.join(DIR, 'report-wk')], io({ APP_PASSWORD: 'hunter2' }))).toBe(0);
      expect(out.join('\n')).not.toMatch(/Browser not installed/);

      const events = path.join(DIR, 'events.jsonl');
      writeFileSync(events, [
        { kind: 'start', app: 'C:\\Windows\\System32\\notepad.exe', windowTitle: 'Untitled - Notepad' },
        { kind: 'value', controlType: 'Edit', name: 'Text Editor', className: 'Edit', value: 'hello', counts: { name: 1, typeAndName: 1, className: 1 } },
      ].map((e) => JSON.stringify(e)).join('\n'));
      const outFile = path.join(DIR, 'notepad.json');
      out.length = 0;
      expect(await main(['desktop', 'import', events, '--out', outFile, '--name', 'Notepad'], io())).toBe(0);
      const imported = JSON.parse(readFileSync(outFile, 'utf8')) as TestCase;
      expect(imported).toMatchObject({ name: 'Notepad', platform: 'windows', app: { capabilities: { app: 'C:\\Windows\\System32\\notepad.exe' } } });
      out.length = 0;
      expect(await main(['desktop', 'code', outFile], io())).toBe(0);
      expect(out.join('\n')).toContain(`await $('//Edit[@Name="Text Editor"]').setValue('hello');`);
      out.length = 0;
      expect(await main(['desktop', 'doctor', '--driver', driver.url], io())).toBe(0);
      expect(out.join('\n')).toMatch(/HTTP 200/);
      if (process.platform !== 'win32') {
        out.length = 0;
        await expect(main(['desktop', 'record', '--app', 'notepad.exe'], io())).rejects.toThrow(/needs Windows/);
      }
    } finally { await driver.stop(); }
  });

  test('the studio runs Windows tests only for allow-listed apps, through its own driver URL', async () => {
    const driver = await new FakeWindowsDriver().start();
    const dataDir = path.join(DIR, 'studio');
    const off = await startServer({ port: 0, dataDir: dataDir + '-off', ai: null, windows: { allowedApps: [], driverUrl: driver.url } });
    const on = await startServer({ port: 0, dataDir, ai: null, windows: { allowedApps: ['demo.exe'], driverUrl: driver.url } });
    try {
      const api = (base: string) => async (method: string, url: string, body?: unknown) => {
        const r = await fetch(`http://localhost:${base}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, json: await r.json().catch(() => null) };
      };
      // A shared test cannot redirect the server to another driver host.
      const t = { ...signInTest(), app: { serverUrl: 'http://evil.example:4723', capabilities: { app: 'C:\\Apps\\Demo\\demo.exe' } } };
      t.actions = t.actions.filter((a) => a.type !== 'fill' || !a.secretVariable).slice(0, 1);
      const a = api(String(off.port));
      const created = await a('POST', '/api/tests', t);
      expect(created.status).toBe(200);
      const refused = await a('POST', `/api/tests/${created.json.id}/run`, { options: {} });
      expect(refused.json.error).toMatch(/WINDOWS_APPS/);

      const b = api(String(on.port));
      const made = await b('POST', '/api/tests', t);
      expect(made.json.platform).toBe('windows');
      const started = await b('POST', `/api/tests/${made.json.id}/run`, { options: { screenshots: 'off' } });
      expect(started.status).toBe(200);
      let ex: any;
      for (let i = 0; i < 50; i++) {
        ex = (await b('GET', `/api/executions/${started.json.executionId}`)).json;
        if (ex && ['passed', 'failed'].includes(ex.status)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ex.status).toBe('passed');
      expect(driver.value('userName')).toBe('ada');
      const code = await b('POST', '/api/codegen', { test: made.json });
      expect(code.json.code).toContain('@wdio/globals');
    } finally {
      await off.close(); await on.close(); await driver.stop();
    }
  });
});

test.describe('studio UI', () => {
  test('a Windows test can be created, saved and shows the WebdriverIO export', async ({ page }) => {
    const { existsSync } = await import('node:fs');
    const { execSync } = await import('node:child_process');
    if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
    const server = await startServer({ port: 0, dataDir: path.join(DIR, 'ui'), ai: null });
    try {
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.goto(`http://localhost:${server.port}/`);
      await page.getByTestId('new-windows-test').click();
      await expect(page.getByTestId('desktop-app')).toBeVisible();
      await expect(page.getByTestId('record')).toBeDisabled();
      await page.getByTestId('desktop-app-path').fill('C:\\Windows\\System32\\notepad.exe');
      await page.getByLabel('Test name').fill('Notepad from the UI');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(() => server.store.listTests().find((t) => t.name === 'Notepad from the UI')?.app?.capabilities.app).toBe('C:\\Windows\\System32\\notepad.exe');
      expect(server.store.listTests().find((t) => t.name === 'Notepad from the UI')?.platform).toBe('windows');
      await page.getByTestId('tab-code').click();
      await expect(page.getByText('@wdio/globals').first()).toBeVisible();
    } finally { await server.close(); }
  });
});
