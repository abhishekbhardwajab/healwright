import type { Assertion } from '../../model/actions.js';
import { jsString } from '../../selectors/locator.js';
import type { WdLocator } from '../webdriver-locators.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';
import { seleniumKey } from './keys.js';

/** Selenium 4 (selenium-webdriver) + node:test, as an ES module (Node 18+). */
const s = jsString;
const by = (l: WdLocator) => `${l.using === 'xpath' ? 'By.xpath' : 'By.css'}(${s(l.value)})`;
const locArgs = (l: WdLocator) => `${by(l)}${l.index ? `, ${l.index}` : ''}`;
const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `env(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || "''";
const key = (k: KeySpec) => (seleniumKey(k.key) ? `Key.${seleniumKey(k.key)}` : s(k.key));
const mod = (m: string) => `Key.${seleniumKey(m)}`;
const find = (el: El) => `await find(driver, ${locArgs(el.loc)})`;
const inFrames = (el: El | undefined, lines: string[]) => {
  if (!el?.frames.length) return lines;
  return [...el.frames.map((f) => `await driver.switchTo().frame(await find(driver, ${locArgs(f)}));`), ...lines, 'await driver.switchTo().defaultContent();'];
};
const int = (n: number) => Math.trunc(n) || 0;

export const seleniumJs: Dialect = {
  indent: '  ',
  bodyDepth: 2,
  comment: (t) => (t ? `// ${oneLine(t)}` : ''),
  open(ctx: FileContext) {
    return [
      `// ${oneLine(ctx.testName)}: exported by healwright for Selenium (JavaScript, selenium-webdriver + node:test).`,
      `// Run: npm i selenium-webdriver && node --test ${ctx.fileBase}.selenium.test.mjs`,
      '// Grid: SELENIUM_REMOTE_URL=http://<healwright>/wd/hub runs it on a remote grid instead of a local Chrome.',
      ...(ctx.secrets.length ? [`// Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
      ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
      "import { test } from 'node:test';",
      "import { writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "import { Builder, By, Key, until } from 'selenium-webdriver';",
      "import chrome from 'selenium-webdriver/chrome.js';",
      '',
      "const TIMEOUT = Number(process.env.HEALWRIGHT_TIMEOUT ?? 10) * 1000;",
      'const env = (name, fallback) => process.env[name] ?? fallback;',
      '',
      'async function newDriver() {',
      '  const options = new chrome.Options();',
      "  if (process.env.HEADLESS !== '0') options.addArguments('--headless=new');",
      "  for (const arg of (process.env.CHROME_ARGS ?? '').split(/\\s+/).filter(Boolean)) options.addArguments(arg);",
      '  if (process.env.CHROME_BIN) options.setChromeBinaryPath(process.env.CHROME_BIN);',
      "  const builder = new Builder().forBrowser('chrome').setChromeOptions(options);",
      '  if (process.env.SELENIUM_REMOTE_URL) builder.usingServer(process.env.SELENIUM_REMOTE_URL);',
      '  return builder.build();',
      '}',
      '',
      '/** Waits for the element (like an auto-waiting framework would), then returns it. */',
      'async function find(driver, by, index = 0) {',
      '  return driver.wait(async () => {',
      '    const els = await driver.findElements(by);',
      '    return els.length > index ? els[index] : null;',
      '  }, TIMEOUT, `element not found: ${by}`);',
      '}',
      '',
      'async function element(driver, by, index = 0) {',
      '  const els = await driver.findElements(by);',
      '  if (els.length <= index) throw new Error(`not found: ${by}`);',
      '  return els[index];',
      '}',
      '',
      'async function isVisible(driver, by, index = 0) {',
      '  const els = await driver.findElements(by);',
      '  return els.length > index && (await els[index].isDisplayed());',
      '}',
      '',
      "const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();",
      '',
      '/** Retries a check until it passes or the timeout ends (a retrying assertion). */',
      'async function eventually(check, message) {',
      '  const end = Date.now() + TIMEOUT;',
      '  for (;;) {',
      '    try { if (await check()) return; } catch { /* not there yet */ }',
      '    if (Date.now() > end) throw new Error(message);',
      '    await new Promise((r) => setTimeout(r, 100));',
      '  }',
      '}',
      '',
      'async function fill(el, value) {',
      '  await el.clear();',
      '  await el.sendKeys(value);',
      '}',
      '',
      'async function selectOption(driver, el, value) {',
      '  const ok = await driver.executeScript(',
      "    'const s = arguments[0], v = arguments[1]; const o = [...s.options].find((o) => o.value === v) || [...s.options].find((o) => o.text.trim() === v);' +",
      "    \"if (!o) return false; o.selected = true; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); return true;\",",
      '    el, value);',
      '  if (!ok) throw new Error(`no option ${value}`);',
      '}',
      '',
      'async function setChecked(el, checked) {',
      '  if ((await el.isSelected()) !== checked) await el.click();',
      '}',
      '',
      'async function newTab(driver, before) {',
      "  await driver.wait(async () => (await driver.getAllWindowHandles()).length > before.length, TIMEOUT, 'no new tab opened');",
      '  const handle = (await driver.getAllWindowHandles()).find((h) => !before.includes(h));',
      '  await driver.switchTo().window(handle);',
      '  return handle;',
      '}',
      '',
      `test(${s(ctx.testName)}, async () => {`,
      '  const driver = await newDriver();',
      '  const tabs = { page: await driver.getWindowHandle() };',
      '  try {',
    ];
  },
  close: () => ['  } finally {', '    await driver.quit();', '  }', '});'],
  tryOpen: () => ['try {'],
  finallyOpen: () => ['} finally {'],
  tryClose: () => ['}'],
  goto: (u) => [`await driver.get(${val(u)});`],
  back: () => ['await driver.navigate().back();'],
  forward: () => ['await driver.navigate().forward();'],
  refresh: () => ['await driver.navigate().refresh();'],
  click: (el, o) => inFrames(el, o.modifiers?.length
    ? [`await driver.actions()${o.modifiers.map((m) => `.keyDown(${mod(m)})`).join('')}.click(${find(el)})${o.modifiers.map((m) => `.keyUp(${mod(m)})`).join('')}.perform();`]
    : [`await (${find(el)}).click();`]),
  dblclick: (el) => inFrames(el, [`await driver.actions().doubleClick(${find(el)}).perform();`]),
  rightClick: (el) => inFrames(el, [`await driver.actions().contextClick(${find(el)}).perform();`]),
  hover: (el) => inFrames(el, [`await driver.actions().move({ origin: ${find(el)} }).perform();`]),
  type: (el, v) => inFrames(el, [`await fill(${find(el)}, ${val(v)});`]),
  clear: (el) => inFrames(el, [`await (${find(el)}).clear();`]),
  press(el, k) {
    if (el) return inFrames(el, [`await (${find(el)}).sendKeys(${k.modifiers.length ? `Key.chord(${[...k.modifiers.map(mod), key(k)].join(', ')})` : key(k)});`]);
    return [`await driver.actions()${k.modifiers.map((m) => `.keyDown(${mod(m)})`).join('')}.sendKeys(${key(k)})${k.modifiers.map((m) => `.keyUp(${mod(m)})`).join('')}.perform();`];
  },
  select: (el, values) => inFrames(el, values.map((v) => `await selectOption(driver, ${find(el)}, ${val(v)});`)),
  setChecked: (el, c) => inFrames(el, [`await setChecked(${find(el)}, ${c});`]),
  upload: (el, files) => inFrames(el, [`await (${find(el)}).sendKeys(${files.map((f) => `path.resolve(${s(f)})`).join(" + '\\n' + ")}); // files next to this script`]),
  scroll: (el, x, y) => (el
    ? inFrames(el, [`await driver.executeScript('arguments[0].scrollTo(arguments[1], arguments[2])', ${find(el)}, ${int(x)}, ${int(y)});`])
    : [`await driver.executeScript('window.scrollTo(arguments[0], arguments[1])', ${int(x)}, ${int(y)});`]),
  dragTo: (el, to) => inFrames(el, [`await driver.actions().dragAndDrop(${find(el)}, ${find(to)}).perform();`]),
  sleep: (ms) => [`await driver.sleep(${Math.max(0, int(ms))}); // prefer a check over a fixed wait`],
  waitLoad: () => [`await driver.wait(async () => (await driver.executeScript('return document.readyState')) === 'complete', TIMEOUT);`],
  waitUrl: (p) => [`await driver.wait(until.urlMatches(new RegExp(${s(p)})), TIMEOUT);`],
  waitVisible: (el, v) => inFrames(el, [`await eventually(async () => ${v ? '' : '!'}(await isVisible(driver, ${locArgs(el.loc)})), ${s(`${el.loc.value} to be ${v ? 'visible' : 'hidden'}`)});`]),
  assert(a: Assertion, el, expected) {
    const e = val(expected);
    const L = el ? locArgs(el.loc) : '';
    const elx = `(await element(driver, ${L}))`;
    const rx = (subject: string) => `new RegExp(${e}).test(${subject})`;
    let cond: string;
    switch (a.kind) {
      case 'url': cond = a.regex ? rx('await driver.getCurrentUrl()') : `(await driver.getCurrentUrl()) === ${e}`; break;
      case 'title': cond = a.regex ? rx('await driver.getTitle()') : `(await driver.getTitle()) === ${e}`; break;
      case 'visible': cond = `(await isVisible(driver, ${L}))`; break;
      case 'hidden': cond = `!(await isVisible(driver, ${L}))`; break;
      case 'enabled': cond = `(await ${elx}.isEnabled())`; break;
      case 'disabled': cond = `!(await ${elx}.isEnabled())`; break;
      case 'checked': cond = `(await ${elx}.isSelected())`; break;
      case 'containsText': cond = a.regex ? rx(`await ${elx}.getText()`) : `norm(await ${elx}.getText()).includes(${e})`; break;
      case 'hasText': cond = a.regex ? rx(`await ${elx}.getText()`) : `norm(await ${elx}.getText()) === norm(${e})`; break;
      case 'value': cond = a.regex ? rx(`await ${elx}.getProperty('value')`) : `(await ${elx}.getProperty('value')) === ${e}`; break;
      case 'attribute': cond = a.regex ? rx(`await ${elx}.getAttribute(${s(a.attribute ?? '')})`) : `(await ${elx}.getAttribute(${s(a.attribute ?? '')})) === ${e}`; break;
      case 'count': cond = `(await driver.findElements(${by(el!.loc)})).length === ${int(Number(a.expected))}`; break;
    }
    const msg = s(`expected ${a.negate ? 'not ' : ''}${a.kind}${a.expected !== undefined ? ` ${a.expected}` : ''}${el ? ` on ${el.loc.value}` : ''}`);
    return inFrames(el, [`await eventually(async () => ${a.negate ? `!(${cond})` : cond}, ${msg});`]);
  },
  beforePopup: (alias) => [`const before_${alias} = await driver.getAllWindowHandles();`],
  afterPopup: (alias) => [`tabs[${s(alias)}] = await newTab(driver, before_${alias});`],
  switchTab: (alias) => [`await driver.switchTo().window(tabs[${s(alias)}]);`],
  closeTab: (alias) => [`await driver.switchTo().window(tabs[${s(alias)}]);`, 'await driver.close();', 'await driver.switchTo().window(tabs.page);'],
  dialog: (accept, text) => [
    '{',
    '  const alert = await driver.wait(until.alertIsPresent(), TIMEOUT);',
    ...(accept && text !== undefined ? [`  await alert.sendKeys(${s(text)});`] : []),
    accept ? '  await alert.accept();' : '  await alert.dismiss();',
    '}',
  ],
  screenshot: (file, el) => (el
    ? inFrames(el, [`writeFileSync(${s(file)}, await (${find(el)}).takeScreenshot(), 'base64');`])
    : [`writeFileSync(${s(file)}, await driver.takeScreenshot(), 'base64');`]),
};
