import type { Assertion } from '../../model/actions.js';
import type { WdLocator } from '../webdriver-locators.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';
import { seleniumKey } from './keys.js';

/** Selenium 4 + pytest (Python 3.9+). */
const s = (v: string) => JSON.stringify(String(v ?? ''));
const by = (l: WdLocator) => (l.using === 'xpath' ? 'By.XPATH' : 'By.CSS_SELECTOR');
const locArgs = (l: WdLocator) => `${by(l)}, ${s(l.value)}${l.index ? `, ${l.index}` : ''}`;
const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `os.environ.get(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || '""';
const key = (k: KeySpec) => seleniumKey(k.key) ? `Keys.${seleniumKey(k.key)}` : s(k.key);
const mod = (m: string) => `Keys.${seleniumKey(m)}`;

/** Frames are entered before and left after each step that needs them. */
const inFrames = (el: El | undefined, lines: string[]) => {
  if (!el?.frames.length) return lines;
  return [...el.frames.map((f) => `driver.switch_to.frame(find(driver, ${locArgs(f)}))`), ...lines, 'driver.switch_to.default_content()'];
};
const find = (el: El) => `find(driver, ${locArgs(el.loc)})`;

export const seleniumPython: Dialect = {
  indent: '    ',
  bodyDepth: 1,
  comment: (t) => (t ? `# ${oneLine(t)}` : ''),
  open(ctx: FileContext) {
    const out = [
      `"""${oneLine(ctx.testName).replace(/"""/g, "'''").replace(/\\/g, '/')}: exported by healwright for Selenium (Python + pytest).`,
      '',
      'Run:   pip install selenium pytest && pytest ' + `test_${ctx.snakeName}.py`,
      'Grid:  SELENIUM_REMOTE_URL=http://<healwright>/wd/hub runs it on a remote grid instead of a local Chrome.',
      ...(ctx.secrets.length ? [`Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
      ...(ctx.variables.length ? [`Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
      '"""',
      'import os',
      'import re',
      'import time',
      '',
      'import pytest',
      'from selenium import webdriver',
      'from selenium.webdriver.common.action_chains import ActionChains',
      'from selenium.webdriver.common.by import By',
      'from selenium.webdriver.common.keys import Keys',
      'from selenium.webdriver.support import expected_conditions as EC',
      'from selenium.webdriver.support.ui import Select, WebDriverWait',
      '',
      'TIMEOUT = float(os.environ.get("HEALWRIGHT_TIMEOUT", "10"))',
      '',
      '',
      '@pytest.fixture',
      'def driver():',
      '    options = webdriver.ChromeOptions()',
      '    if os.environ.get("HEADLESS", "1") != "0":',
      '        options.add_argument("--headless=new")',
      '    for arg in os.environ.get("CHROME_ARGS", "").split():',
      '        options.add_argument(arg)',
      '    if os.environ.get("CHROME_BIN"):',
      '        options.binary_location = os.environ["CHROME_BIN"]',
      '    remote = os.environ.get("SELENIUM_REMOTE_URL")',
      '    d = webdriver.Remote(command_executor=remote, options=options) if remote else webdriver.Chrome(options=options)',
      '    yield d',
      '    d.quit()',
      '',
      '',
      'def find(driver, by, value, index=0):',
      '    """Waits for the element (like an auto-waiting framework would), then returns it."""',
      '    def get(d):',
      '        els = d.find_elements(by, value)',
      '        return els[index] if len(els) > index else False',
      '    return WebDriverWait(driver, TIMEOUT).until(get, f"element not found: {value}")',
      '',
      '',
      'def element(driver, by, value, index=0):',
      '    els = driver.find_elements(by, value)',
      '    return els[index] if len(els) > index else None',
      '',
      '',
      'def is_visible(driver, by, value, index=0):',
      '    el = element(driver, by, value, index)',
      '    return el is not None and el.is_displayed()',
      '',
      '',
      'def norm(text):',
      '    return " ".join((text or "").split())',
      '',
      '',
      'def eventually(check, message):',
      '    """Retries a check until it passes or the timeout ends (a retrying assertion)."""',
      '    end = time.time() + TIMEOUT',
      '    while True:',
      '        try:',
      '            if check():',
      '                return',
      '        except Exception:',
      '            pass',
      '        if time.time() > end:',
      '            raise AssertionError(message)',
      '        time.sleep(0.1)',
      '',
      '',
      'def fill(el, value):',
      '    el.clear()',
      '    el.send_keys(value)',
      '',
      '',
      'def select_option(el, value):',
      '    sel = Select(el)',
      '    try:',
      '        sel.select_by_value(value)',
      '    except Exception:',
      '        sel.select_by_visible_text(value)',
      '',
      '',
      'def set_checked(el, checked):',
      '    if el.is_selected() != checked:',
      '        el.click()',
      '',
      '',
    ];
    if (ctx.usesTabs) out.push(
      'def new_tab(driver, before):',
      '    WebDriverWait(driver, TIMEOUT).until(lambda d: len(set(d.window_handles) - before) > 0, "no new tab opened")',
      '    handle = (set(driver.window_handles) - before).pop()',
      '    driver.switch_to.window(handle)',
      '    return handle',
      '',
      '',
    );
    out.push(`def test_${ctx.snakeName}(driver):`);
    if (ctx.usesTabs) out.push('    tabs = {"page": driver.current_window_handle}');
    return out;
  },
  close: () => [],
  tryOpen: () => ['try:'],
  finallyOpen: () => ['finally:'],
  tryClose: () => [],
  goto: (u) => [`driver.get(${val(u)})`],
  back: () => ['driver.back()'],
  forward: () => ['driver.forward()'],
  refresh: () => ['driver.refresh()'],
  click: (el, o) => inFrames(el, o.modifiers?.length
    ? [`ActionChains(driver)${o.modifiers.map((m) => `.key_down(${mod(m)})`).join('')}.click(${find(el)})${o.modifiers.map((m) => `.key_up(${mod(m)})`).join('')}.perform()`]
    : [`${find(el)}.click()`]),
  dblclick: (el) => inFrames(el, [`ActionChains(driver).double_click(${find(el)}).perform()`]),
  rightClick: (el) => inFrames(el, [`ActionChains(driver).context_click(${find(el)}).perform()`]),
  hover: (el) => inFrames(el, [`ActionChains(driver).move_to_element(${find(el)}).perform()`]),
  type: (el, v) => inFrames(el, [`fill(${find(el)}, ${val(v)})`]),
  clear: (el) => inFrames(el, [`${find(el)}.clear()`]),
  press(el, k) {
    if (el) return inFrames(el, [`${find(el)}.send_keys(${[...k.modifiers.map(mod), key(k)].join(', ')})`]);
    return [`ActionChains(driver)${k.modifiers.map((m) => `.key_down(${mod(m)})`).join('')}.send_keys(${key(k)})${k.modifiers.map((m) => `.key_up(${mod(m)})`).join('')}.perform()`];
  },
  select: (el, values) => inFrames(el, values.map((v) => `select_option(${find(el)}, ${val(v)})`)),
  setChecked: (el, c) => inFrames(el, [`set_checked(${find(el)}, ${c ? 'True' : 'False'})`]),
  upload: (el, files) => inFrames(el, [`${find(el)}.send_keys(${files.length === 1 ? `os.path.abspath(${s(files[0])})` : `"\\n".join(os.path.abspath(f) for f in [${files.map(s).join(', ')}])`})  # files next to this script`]),
  scroll: (el, x, y) => (el
    ? inFrames(el, [`driver.execute_script("arguments[0].scrollTo(arguments[1], arguments[2])", ${find(el)}, ${Math.trunc(x) || 0}, ${Math.trunc(y) || 0})`])
    : [`driver.execute_script("window.scrollTo(arguments[0], arguments[1])", ${Math.trunc(x) || 0}, ${Math.trunc(y) || 0})`]),
  dragTo: (el, to) => inFrames(el, [`ActionChains(driver).drag_and_drop(${find(el)}, ${find(to)}).perform()`]),
  sleep: (ms) => [`time.sleep(${(Math.max(0, Math.trunc(ms) || 0) / 1000).toFixed(3).replace(/\.?0+$/, '') || '0'})  # prefer a check over a fixed wait`],
  waitLoad: () => ['WebDriverWait(driver, TIMEOUT).until(lambda d: d.execute_script("return document.readyState") == "complete")'],
  waitUrl: (p) => [`WebDriverWait(driver, TIMEOUT).until(lambda d: re.search(${s(p)}, d.current_url))`],
  waitVisible: (el, v) => inFrames(el, [`eventually(lambda: ${v ? '' : 'not '}is_visible(driver, ${locArgs(el.loc)}), ${s(`${el.loc.value} to be ${v ? 'visible' : 'hidden'}`)})`]),
  assert(a: Assertion, el, expected) {
    const e = val(expected);
    const L = el ? locArgs(el.loc) : '';
    const elx = `element(driver, ${L})`;
    let cond: string;
    switch (a.kind) {
      case 'url': cond = a.regex ? `re.search(${e}, driver.current_url)` : `driver.current_url == ${e}`; break;
      case 'title': cond = a.regex ? `re.search(${e}, driver.title)` : `driver.title == ${e}`; break;
      case 'visible': cond = `is_visible(driver, ${L})`; break;
      case 'hidden': cond = `not is_visible(driver, ${L})`; break;
      case 'enabled': cond = `${elx}.is_enabled()`; break;
      case 'disabled': cond = `not ${elx}.is_enabled()`; break;
      case 'checked': cond = `${elx}.is_selected()`; break;
      case 'containsText': cond = a.regex ? `re.search(${e}, ${elx}.text)` : `${e} in norm(${elx}.text)`; break;
      case 'hasText': cond = a.regex ? `re.search(${e}, ${elx}.text)` : `norm(${elx}.text) == norm(${e})`; break;
      case 'value': cond = a.regex ? `re.search(${e}, ${elx}.get_property("value"))` : `${elx}.get_property("value") == ${e}`; break;
      case 'attribute': cond = a.regex ? `re.search(${e}, ${elx}.get_attribute(${s(a.attribute ?? '')}) or "")` : `${elx}.get_attribute(${s(a.attribute ?? '')}) == ${e}`; break;
      case 'count': cond = `len(driver.find_elements(${by(el!.loc)}, ${s(el!.loc.value)})) == ${Math.trunc(Number(a.expected)) || 0}`; break;
    }
    const negate = a.negate ? `not (${cond})` : cond;
    const msg = s(`expected ${a.negate ? 'not ' : ''}${a.kind}${a.expected !== undefined ? ` ${a.expected}` : ''}${el ? ` on ${el.loc.value}` : ''}`);
    return inFrames(el, [`eventually(lambda: ${negate}, ${msg})`]);
  },
  beforePopup: (alias) => [`before_${alias} = set(driver.window_handles)`],
  afterPopup: (alias) => [`tabs[${s(alias)}] = new_tab(driver, before_${alias})`],
  switchTab: (alias) => [`driver.switch_to.window(tabs[${s(alias)}])`],
  closeTab: (alias) => [`driver.switch_to.window(tabs[${s(alias)}])`, 'driver.close()', 'driver.switch_to.window(tabs["page"])'],
  dialog: (accept, text) => [
    'alert = WebDriverWait(driver, TIMEOUT).until(EC.alert_is_present())',
    ...(accept && text !== undefined ? [`alert.send_keys(${s(text)})`] : []),
    accept ? 'alert.accept()' : 'alert.dismiss()',
  ],
  screenshot: (file, el) => (el ? inFrames(el, [`${find(el)}.screenshot(${s(file)})`]) : [`driver.save_screenshot(${s(file)})`]),
};
