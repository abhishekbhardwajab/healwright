import type { Assertion } from '../../model/actions.js';
import { jsString } from '../../selectors/locator.js';
import type { WdLocator } from '../webdriver-locators.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';

/**
 * WebdriverIO (v8/v9) test-runner spec: mocha `describe`/`it`, the global
 * `browser`, `$`/`$$` and expect-webdriverio matchers.
 */
const s = jsString;
/** WebdriverIO reads a selector that starts with "/" or "(" as XPath, anything else as CSS. */
const sel = (l: WdLocator) => s(l.using === 'xpath' && !/^[/(]/.test(l.value) ? `//${l.value}` : l.value);
const $el = (l: WdLocator) => (l.index ? `(await nth(${sel(l)}, ${l.index}))` : `$(${sel(l)})`);
const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `env(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || "''";
const W3C: Record<string, string> = {
  Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Space: 'Space',
  Control: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Meta: 'Command',
};
for (let i = 1; i <= 12; i++) W3C[`F${i}`] = `F${i}`;
const key = (k: string) => (W3C[k] ? `Key.${W3C[k]}` : s(k));
const keysOf = (k: KeySpec) => (k.modifiers.length ? `[${[...k.modifiers.map(key), key(k.key)].join(', ')}]` : key(k.key));
const inFrames = (el: El | undefined, lines: string[]) => {
  if (!el?.frames.length) return lines;
  // WebDriver Classic frame switching: needs 'wdio:enforceWebDriverClassic': true in the capabilities (see the header).
  return [...el.frames.map((f) => `await browser.switchToFrame(await ${$el(f)});`), ...lines, 'await browser.switchToFrame(null);'];
};
const int = (n: number) => Math.trunc(n) || 0;

export const webdriverio: Dialect = {
  indent: '  ',
  bodyDepth: 2,
  comment: (t) => (t ? `// ${oneLine(t)}` : ''),
  open(ctx: FileContext) {
    return [
      `// ${oneLine(ctx.testName)}: exported by healwright for WebdriverIO (test runner, mocha).`,
      `// Run: put this file in your specs folder (e.g. test/specs) and run "npx wdio run wdio.conf.js".`,
      ...(ctx.usesFrames ? ["// Frames: this spec switches frames the WebDriver Classic way. Set 'wdio:enforceWebDriverClassic': true in your capabilities."] : []),
      '// Grid: point wdio.conf.js at http://<healwright>/wd/hub (hostname, port, path: "/wd/hub") to run on a remote grid.',
      ...(ctx.secrets.length ? [`// Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
      ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
      "import { browser, $, $$, expect } from '@wdio/globals';",
      "import { Key } from 'webdriverio';",
      "import path from 'node:path';",
      '',
      'const env = (name, fallback) => process.env[name] ?? fallback;',
      '',
      '/** The n-th match (0-based), once there are that many. */',
      'async function nth(selector, index) {',
      '  await browser.waitUntil(async () => (await $$(selector)).length > index, { timeoutMsg: `element not found: ${selector} [${index}]` });',
      '  return (await $$(selector))[index];',
      '}',
      '',
      'async function selectOption(el, value) {',
      "  try { await el.selectByAttribute('value', value); } catch { await el.selectByVisibleText(value); }",
      '}',
      '',
      'async function setChecked(el, checked) {',
      '  if ((await el.isSelected()) !== checked) await el.click();',
      '}',
      '',
      'async function newTab(before) {',
      "  await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, { timeoutMsg: 'no new tab opened' });",
      '  const handle = (await browser.getWindowHandles()).find((h) => !before.includes(h));',
      '  await browser.switchToWindow(handle);',
      '  return handle;',
      '}',
      '',
      'async function alertOpen() {',
      '  try { await browser.getAlertText(); return true; } catch { return false; }',
      '}',
      '',
      `describe(${s(ctx.testName)}, () => {`,
      "  it('runs the recorded steps', async () => {",
      '    const tabs = { page: await browser.getWindowHandle() };',
    ];
  },
  close: () => ['  });', '});'],
  tryOpen: () => ['try {'],
  finallyOpen: () => ['} finally {'],
  tryClose: () => ['}'],
  goto: (u) => [`await browser.url(${val(u)});`],
  back: () => ['await browser.back();'],
  forward: () => ['await browser.forward();'],
  refresh: () => ['await browser.refresh();'],
  click: (el, o) => inFrames(el, o.modifiers?.length
    ? [
      `await browser.action('key')${o.modifiers.map((m) => `.down(${key(m)})`).join('')}.perform(true);`,
      `await ${$el(el.loc)}.click();`,
      `await browser.action('key')${o.modifiers.map((m) => `.up(${key(m)})`).join('')}.perform();`,
    ]
    : [`await ${$el(el.loc)}.click();`]),
  dblclick: (el) => inFrames(el, [`await ${$el(el.loc)}.doubleClick();`]),
  rightClick: (el) => inFrames(el, [`await ${$el(el.loc)}.click({ button: 'right' });`]),
  hover: (el) => inFrames(el, [`await ${$el(el.loc)}.moveTo();`]),
  type: (el, v) => inFrames(el, [`await ${$el(el.loc)}.setValue(${val(v)});`]),
  clear: (el) => inFrames(el, [`await ${$el(el.loc)}.clearValue();`]),
  press(el, k) {
    if (el) return inFrames(el, [`await browser.execute((e) => e.focus(), await ${$el(el.loc)});`, `await browser.keys(${keysOf(k)});`]);
    return [`await browser.keys(${keysOf(k)});`];
  },
  select: (el, values) => inFrames(el, values.map((v) => `await selectOption(await ${$el(el.loc)}, ${val(v)});`)),
  setChecked: (el, c) => inFrames(el, [`await setChecked(await ${$el(el.loc)}, ${c});`]),
  upload: (el, files) => inFrames(el, [`await ${$el(el.loc)}.setValue(${files.map((f) => `path.resolve(${s(f)})`).join(" + '\\n' + ")}); // local browser; on a grid use browser.uploadFile() first`]),
  scroll: (el, x, y) => (el
    ? inFrames(el, [`await browser.execute((e, x, y) => e.scrollTo(x, y), await ${$el(el.loc)}, ${int(x)}, ${int(y)});`])
    : [`await browser.execute((x, y) => window.scrollTo(x, y), ${int(x)}, ${int(y)});`]),
  dragTo: (el, to) => inFrames(el, [`await ${$el(el.loc)}.dragAndDrop(await ${$el(to.loc)});`]),
  sleep: (ms) => [`await browser.pause(${Math.max(0, int(ms))}); // prefer a check over a fixed wait`],
  waitLoad: () => ["await browser.waitUntil(async () => (await browser.execute(() => document.readyState)) === 'complete');"],
  waitUrl: (p) => [`await browser.waitUntil(async () => new RegExp(${s(p)}).test(await browser.getUrl()));`],
  waitVisible: (el, v) => inFrames(el, [`await ${$el(el.loc)}.waitForDisplayed(${v ? '' : '{ reverse: true }'});`]),
  assert(a: Assertion, el, expected) {
    const e = val(expected);
    const x = a.regex ? `new RegExp(${e})` : e;
    const not = a.negate ? '.not' : '';
    const L = el ? $el(el.loc) : '';
    switch (a.kind) {
      case 'url': return [`await expect(browser)${not}.toHaveUrl(${x});`];
      case 'title': return [`await expect(browser)${not}.toHaveTitle(${x});`];
      case 'visible': return inFrames(el, [`await expect(${L})${not}.toBeDisplayed();`]);
      case 'hidden': return inFrames(el, [`await expect(${L})${a.negate ? '' : '.not'}.toBeDisplayed();`]);
      case 'enabled': return inFrames(el, [`await expect(${L})${not}.toBeEnabled();`]);
      case 'disabled': return inFrames(el, [`await expect(${L})${not}.toBeDisabled();`]);
      case 'checked': return inFrames(el, [`await expect(${L})${not}.toBeSelected();`]);
      case 'containsText': return inFrames(el, [`await expect(${L})${not}.toHaveText(${a.regex ? x : `expect.stringContaining(${e})`});`]);
      case 'hasText': return inFrames(el, [`await expect(${L})${not}.toHaveText(${x});`]);
      case 'value': return inFrames(el, [`await expect(${L})${not}.toHaveValue(${x});`]);
      case 'attribute': return inFrames(el, [`await expect(${L})${not}.toHaveAttribute(${s(a.attribute ?? '')}, ${x});`]);
      case 'count': return inFrames(el, [`await expect($$(${sel(el!.loc)}))${not}.toBeElementsArrayOfSize(${int(Number(a.expected))});`]);
    }
    return [];
  },
  beforePopup: (alias) => [`const before_${alias} = await browser.getWindowHandles();`],
  afterPopup: (alias) => [`tabs[${s(alias)}] = await newTab(before_${alias});`],
  switchTab: (alias) => [`await browser.switchToWindow(tabs[${s(alias)}]);`],
  closeTab: (alias) => [`await browser.switchToWindow(tabs[${s(alias)}]);`, 'await browser.closeWindow();', 'await browser.switchToWindow(tabs.page);'],
  dialog: (accept, text) => [
    "await browser.waitUntil(alertOpen, { timeoutMsg: 'no dialog opened' });",
    ...(accept && text !== undefined ? [`await browser.sendAlertText(${s(text)});`] : []),
    accept ? 'await browser.acceptAlert();' : 'await browser.dismissAlert();',
  ],
  screenshot: (file, el) => (el ? inFrames(el, [`await ${$el(el.loc)}.saveScreenshot(${s(file)});`]) : [`await browser.saveScreenshot(${s(file)});`]),
};
