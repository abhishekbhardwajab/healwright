import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
//#if selenium
import { Browser, Builder, type By, error, Key, type WebDriver, type WebElement } from 'selenium-webdriver';
import { Options as ChromeOptions } from 'selenium-webdriver/chrome';
import { Options as EdgeOptions } from 'selenium-webdriver/edge';
import { Options as FirefoxOptions } from 'selenium-webdriver/firefox';
import { Command, Name } from 'selenium-webdriver/lib/command';
import { FileDetector } from 'selenium-webdriver/remote';
//#else
import { Key, remote } from 'webdriverio';
//#endif
import type { Element } from './element';
import { isOn, setting } from './settings';

//#if selenium
type Found = WebElement;
//#else
/** An element as the WebDriver protocol names it. */
type Found = string;
type Reference = { 'element-6066-11e4-a52e-4f735466cecf': string };
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
//#endif
interface Point { x: number; y: number }

const KEYS: Record<string, string> = {
//#if selenium
  Enter: Key.ENTER, Tab: Key.TAB, Escape: Key.ESCAPE, Backspace: Key.BACK_SPACE, Delete: Key.DELETE, Insert: Key.INSERT,
  ArrowUp: Key.ARROW_UP, ArrowDown: Key.ARROW_DOWN, ArrowLeft: Key.ARROW_LEFT, ArrowRight: Key.ARROW_RIGHT,
  Home: Key.HOME, End: Key.END, PageUp: Key.PAGE_UP, PageDown: Key.PAGE_DOWN, Space: Key.SPACE,
  Control: Key.CONTROL, ControlOrMeta: process.platform === 'darwin' ? Key.META : Key.CONTROL, Shift: Key.SHIFT, Alt: Key.ALT, Meta: Key.META,
  F1: Key.F1, F2: Key.F2, F3: Key.F3, F4: Key.F4, F5: Key.F5, F6: Key.F6, F7: Key.F7, F8: Key.F8, F9: Key.F9, F10: Key.F10, F11: Key.F11, F12: Key.F12,
//#else
  Enter: Key.Enter, Tab: Key.Tab, Escape: Key.Escape, Backspace: Key.Backspace, Delete: Key.Delete, Insert: Key.Insert,
  ArrowUp: Key.ArrowUp, ArrowDown: Key.ArrowDown, ArrowLeft: Key.ArrowLeft, ArrowRight: Key.ArrowRight,
  Home: Key.Home, End: Key.End, PageUp: Key.PageUp, PageDown: Key.PageDown, Space: Key.Space,
  Control: Key.Control, ControlOrMeta: Key.Control, Shift: Key.Shift, Alt: Key.Alt, Meta: Key.Command,
  F1: Key.F1, F2: Key.F2, F3: Key.F3, F4: Key.F4, F5: Key.F5, F6: Key.F6, F7: Key.F7, F8: Key.F8, F9: Key.F9, F10: Key.F10, F11: Key.F11, F12: Key.F12,
//#endif
};
//#if appium
const ANDROID_KEYS: Record<string, number> = { Home: 3, Enter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: 111, AppSwitch: 187, VolumeUp: 24, VolumeDown: 25, Search: 84 };
//#endif
/** Inputs whose value cannot be typed key by key in every browser. */
const SET_BY_SCRIPT = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'];
const SET_VALUE = `const [e, v] = arguments; const p = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value'); if (p && p.set) p.set.call(e, v); else e.textContent = v;
  e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));`;
const CHOOSE = `const [e, wanted] = arguments; const hits = new Set(); const all = [...e.options]; const norm = (s) => s.replace(/\\s+/g, ' ').trim();
  for (const w of wanted) { const o = all.find((o) => o.value === w) || all.find((o) => norm(o.label) === norm(w) || norm(o.text) === norm(w)); if (!o) return w; hits.add(o); }
  for (const o of all) if (e.multiple) o.selected = hits.has(o); else if (hits.has(o)) o.selected = true;
  e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return null;`;
/** Finds elements inside web components (open shadow DOM). */
const IN_SHADOW = `const [css, xpath] = arguments; const out = new Set(); const walk = (root) => { if (css) root.querySelectorAll(css).forEach((e) => out.add(e));
  else if (root.host) for (const c of root.children) { const r = document.evaluate(xpath.replace(/^\\/\\//, 'descendant-or-self::'), c, null, 7, null); for (let i = 0; i < r.snapshotLength; i++) out.add(r.snapshotItem(i)); }
  root.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) walk(e.shadowRoot); }); }; walk(document); return [...out];`;

/** Not there yet, covered, moving or just redrawn: worth another try. */
//#if selenium
const isPassing = (e: unknown) => [error.NoSuchElementError, error.NoSuchFrameError, error.StaleElementReferenceError, error.ElementNotInteractableError, error.ElementClickInterceptedError, error.InvalidElementStateError, error.NoSuchAlertError].some((type) => e instanceof type);
class NotReady extends error.NoSuchElementError {}
//#else
const isPassing = (e: unknown) => e instanceof NotReady || /no such (element|frame|alert)|stale element|not interactable|click intercepted|invalid element state/i.test(`${(e as Error).name} ${(e as Error).message}`);
class NotReady extends Error {}
//#endif

/**
 * Everything the steps do, in one place: finding elements, waiting for them,
 * clicking, typing, checking. Every action waits until the element is ready
 * and every check is repeated until it holds, for UI_TIMEOUT seconds at most.
 * The __WHAT__ starts with the first step that needs it.
 */
export class Ui {
//#if selenium
  private browser?: WebDriver;
  private window = { width: 1280, height: 800 };
  private device?: { width: number; height: number; scale: number; userAgent: string };
  private downloads = '';
  private downloadsSeen = 0;
//#else
  private browser?: WebdriverIO.Browser;
//#endif
  private nativeApp = false;
  private timeout = Number(setting('UI_TIMEOUT', '10')) * 1000;
  private readonly tabs = new Map<number, string>();
  private readonly cleanUp: Array<() => Promise<void>> = [];
  private cookiesToAdd: Array<{ name: string; value: string; path: string; httpOnly: boolean; secure: boolean; gone: boolean }> = [];
  private cookieHost = '';
  /** What to do with the next dialog; undefined = none expected. */
  private nextDialog?: { accept: boolean; answer?: string };
  private lastAction = 0;

  // ---------------------------------------------------------------- start and stop

  private async driver() {
    if (!this.browser) {
      this.browser = await this.start();
//#if selenium
      this.tabs.set(1, await this.browser.getWindowHandle());
//#else
      if (!this.nativeApp) this.tabs.set(1, await this.browser.getWindowHandle());
//#endif
    }
    return this.browser;
  }

//#if selenium
  private async start(): Promise<WebDriver> {
    const name = setting('BROWSER', 'chrome').toLowerCase();
    const builder = new Builder().forBrowser(name === 'firefox' ? Browser.FIREFOX : name === 'edge' ? Browser.EDGE : Browser.CHROME);
    if (name === 'firefox') {
      const o = new FirefoxOptions();
      if (isOn('HEADLESS', true)) o.addArguments('-headless');
      builder.setFirefoxOptions(o);
    } else if (name === 'edge') builder.setEdgeOptions(this.chromium(new EdgeOptions()));
    else builder.setChromeOptions(this.chromium(new ChromeOptions()));
    const remote = setting('SELENIUM_REMOTE_URL');
    if (remote) builder.usingServer(remote);
    const browser = await builder.build();
    if (remote) browser.setFileDetector(new FileDetector());
    if (!this.device) {
      // The size of the page, not of the window around it.
      const { width, height } = this.window;
      await browser.manage().window().setRect({ width, height });
      const [w, h] = await browser.executeScript<number[]>('return [innerWidth, innerHeight];');
      await browser.manage().window().setRect({ width: 2 * width - w, height: 2 * height - h });
    }
    return browser;
  }

  private chromium<T extends ChromeOptions | EdgeOptions>(options: T): T {
    if (isOn('HEADLESS', true)) options.addArguments('--headless=new');
    options.addArguments(...setting('CHROME_ARGS', '').split(/\s+/).filter(Boolean));
    const binary = setting('CHROME_BIN');
    if (binary) (options as ChromeOptions).setChromeBinaryPath(binary);
    mkdirSync('reports', { recursive: true });
    this.downloads = mkdtempSync(resolve('reports', 'downloads-'));
    options.setUserPreferences({ 'download.default_directory': this.downloads, 'download.prompt_for_download': false, 'profile.password_manager_leak_detection': false });
    if (this.device) {
      const { width, height, scale, userAgent } = this.device;
      // The published types only know device names; the driver takes metrics too.
      options.setMobileEmulation({ deviceMetrics: { width, height, pixelRatio: scale, touch: true, mobile: true }, userAgent } as never);
    }
    return options;
  }

  /** The size of the page. Before the first page opens. */
  async setWindow(width: number, height: number): Promise<void> {
    this.window = { width, height };
  }

  /** Acts as a phone or tablet: screen size, touch and user agent. Before the first page opens. */
  async useDevice(width: number, height: number, scale: number, userAgent: string): Promise<void> {
    this.device = { width, height, scale, userAgent };
  }

  async close(): Promise<void> {
    await this.browser?.quit();
    this.browser = undefined;
  }
//#else
  private start(): Promise<WebdriverIO.Browser> {
    return this.connect('browser');
  }

  /** Starts the app described in capabilities/NAME.json. */
  async openApp(name: string): Promise<void> {
    this.nativeApp = true;
    this.browser = await this.connect(name);
  }

  private connect(name: string): Promise<WebdriverIO.Browser> {
    const server = new URL(setting('APPIUM_URL', 'http://127.0.0.1:4723'));
    return remote({
      protocol: server.protocol.replace(':', ''), hostname: server.hostname, port: Number(server.port) || (server.protocol === 'https:' ? 443 : 80), path: server.pathname,
      ...(server.username ? { user: decodeURIComponent(server.username), key: decodeURIComponent(server.password) } : {}),
      logLevel: 'error',
      // APPIUM_CAPABILITIES='{"appium:deviceName": "Pixel 9"}' changes some of them for one run.
      capabilities: { 'wdio:enforceWebDriverClassic': true, ...JSON.parse(readFileSync(join('capabilities', `${name}.json`), 'utf8')), ...JSON.parse(setting('APPIUM_CAPABILITIES', '{}')) },
    });
  }

  async close(): Promise<void> {
    await this.browser?.deleteSession();
    this.browser = undefined;
  }
//#endif

  async failurePicture(): Promise<Buffer | undefined> {
    return this.browser?.takeScreenshot().then((png) => Buffer.from(png, 'base64')).catch(() => undefined);
  }

  // ---------------------------------------------------------------- finding and waiting

  /** The elements that match now, in the right frame. */
  private async findAll(el: Element): Promise<Found[]> {
    const d = await this.driver();
//#if selenium
    await d.switchTo().defaultContent();
    for (const frame of el.frames) await d.switchTo().frame(await d.findElement(frame));
    let found = await d.findElements(el.by);
    if (!found.length && el.shadow) found = await this.inShadowDom(el.by);
//#else
    if (!this.nativeApp) {
      await d.switchFrame(null);
      for (const frame of el.frames) {
        const [found] = await this.query(frame);
        if (!found) throw new NotReady('its frame is not on the page');
        await d.switchFrame(reference(found) as never); // the protocol's way to name an element
      }
    }
    let found = await this.query(el.by);
    if (!found.length && el.shadow) found = await this.inShadowDom(el.by);
//#endif
    if (el.index !== undefined) return found.slice(el.index, el.index + 1);
    return found;
  }

//#if selenium
  private async inShadowDom(by: By): Promise<Found[]> {
    const { using, value } = by as unknown as { using: string; value: string };
    return this.script(IN_SHADOW, using === 'css selector' ? value : null, using === 'css selector' ? null : value);
  }
//#else
  private async query(selector: string): Promise<Found[]> {
    const [using, value] = strategy(selector);
    return ((await (await this.driver()).findElements(using, value)) as unknown as Reference[]).map((r) => r[ELEMENT]);
  }

  private async inShadowDom(selector: string): Promise<Found[]> {
    const [using, value] = strategy(selector);
    return (await this.script<Reference[]>(IN_SHADOW, using === 'css selector' ? value : null, using === 'css selector' ? null : value)).map((r) => r[ELEMENT]);
  }
//#endif

  /**
   * The element, or, when its locator has found nothing for a while, what its
   * backup locator finds: a small change in the page does not break the test.
   */
  private async find(el: Element, since = Date.now()): Promise<Found> {
    let found = await this.findAll(el);
    if (!found.length && el.backup && Date.now() - since > this.timeout / 3) {
//#if selenium
      found = await (await this.driver()).findElements(el.backup);
//#else
      found = await this.query(el.backup);
//#endif
      if (found.length) console.log(`Please check the locator of ${el}: it finds nothing. Used its backup ${el.backup}`);
    }
    if (!found.length) throw new NotReady(`not on the ${this.nativeApp ? 'screen' : 'page'}`);
    if (found.length > 1) for (const e of found) if (await this.isShown(e)) return e;
    return found[0];
  }

  private async isShown(e: Found): Promise<boolean> {
//#if selenium
    return e.isDisplayed();
//#else
    return (await this.driver()).isElementDisplayed(e);
//#endif
  }

  /** Does something with an element as soon as it is ready for it. */
  private async with(el: Element, what: string, action: (e: Found) => Promise<unknown>): Promise<void> {
    const start = Date.now();
    for (;;) {
      try {
        await action(await this.find(el, start));
        break;
      } catch (e) {
        if (!isPassing(e)) throw e;
        if (Date.now() - start > this.timeout) throw new Error(`Could not ${what} ${el} within ${this.timeout / 1000} s: ${(e as Error).message.split(/\n|;? For documentation on this error/)[0]}`, { cause: e });
        await sleep(100);
      }
    }
    this.lastAction = Date.now();
    await this.answerDialog();
  }

  /** Repeats a check until it holds. */
  private async eventually(what: string, check: () => Promise<boolean>, actual?: () => string | undefined): Promise<void> {
    const end = Date.now() + this.timeout;
    for (;;) {
      try {
        if (await check()) return;
      } catch (e) {
        if (!isPassing(e) && !/javascript error/i.test(String(e))) throw e;
      }
      if (Date.now() > end) {
        const last = actual?.();
        throw new Error(`${what} (waited ${this.timeout / 1000} s)${last === undefined ? '' : `; it was: ${last}`}`);
      }
      await sleep(100);
    }
  }

  private async script<T>(js: string, ...args: unknown[]): Promise<T> {
//#if selenium
    return (await this.driver()).executeScript<T>(js, ...args);
//#else
    return (await (await this.driver()).executeScript(js, args as object[])) as T;
//#endif
  }

  /** An element as an argument for script(). */
  private arg(e: Found): unknown {
//#if selenium
    return e;
//#else
    return reference(e);
//#endif
  }

  /** Runs steps with a longer (or shorter) wait. */
  async withTimeout(ms: number, steps: () => Promise<void>): Promise<void> {
    const before = this.timeout;
    this.timeout = ms;
    try {
      await steps();
    } finally {
      this.timeout = before;
    }
  }

  /** Runs steps that may fail, such as closing a banner that is not always there. */
  async optionally(steps: () => Promise<void>): Promise<void> {
    try {
      await steps();
    } catch (e) {
      console.log(`Skipped an optional step: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  /** Runs steps when the scenario ends, even after a failure. */
  async atTheEnd(steps: () => Promise<void>): Promise<void> {
    this.cleanUp.push(steps);
  }

  async runCleanUp(): Promise<void> {
    while (this.cleanUp.length) await this.cleanUp.pop()!();
  }

  // ---------------------------------------------------------------- pages

  /** Opens an address. "/login" is a page of BASE_URL. */
  async open(address: string): Promise<void> {
    const url = this.fullAddress(address);
    await this.settle();
//#if selenium
    await (await this.driver()).get(url);
    if (await this.addWaitingCookies()) await (await this.driver()).get(url);
//#else
    await (await this.driver()).navigateTo(url);
    if (await this.addWaitingCookies()) await (await this.driver()).navigateTo(url);
//#endif
  }

  /** A click may just have started to load a page (signing in, for example): let that finish first. */
  private async settle(): Promise<void> {
    const since = Date.now() - this.lastAction;
    if (since > 300) return;
    await sleep(300 - since);
    await this.waitForPage();
  }

  fullAddress(address: string): string {
    if (!address.startsWith('/')) return address;
    const base = setting('BASE_URL');
    if (!base) throw new Error('BASE_URL is not set (settings.env)');
    return base.replace(/\/+$/, '') + address;
  }

  async goBack(): Promise<void> {
//#if selenium
    await (await this.driver()).navigate().back();
//#else
    await (await this.driver()).back();
//#endif
  }

  async goForward(): Promise<void> {
//#if selenium
    await (await this.driver()).navigate().forward();
//#else
    await (await this.driver()).forward();
//#endif
  }

  async reload(): Promise<void> {
//#if selenium
    await (await this.driver()).navigate().refresh();
//#else
    await (await this.driver()).refresh();
//#endif
  }

  async waitForPage(): Promise<void> {
    await this.eventually('The page did not finish loading', async () => (await this.script('return document.readyState;')) === 'complete');
  }

  async pause(ms: number): Promise<void> {
    await sleep(ms);
  }

  // ---------------------------------------------------------------- mouse and touch

  async click(el: Element): Promise<void> {
    await this.with(el, 'click', (e) => this.clickOn(e));
  }

  private async clickOn(e: Found): Promise<void> {
//#if selenium
    await e.click();
//#else
    await (await this.driver()).elementClick(e);
//#endif
  }

  async clickHolding(el: Element, keys: string[]): Promise<void> {
    await this.with(el, 'click', async (e) => {
      const at = await this.center(e, true);
      const held = keys.map((k) => KEYS[k]);
      await this.keys(held.map((value) => ({ type: 'keyDown', value })));
      await this.mouse([{ type: 'pointerMove', duration: 0, ...at }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]);
      await this.keys(held.map((value) => ({ type: 'keyUp', value })));
    });
  }

  async tap(el: Element): Promise<void> {
    await this.click(el);
  }

  async doubleClick(el: Element): Promise<void> {
    await this.with(el, 'double-click', async (e) => {
      const at = await this.center(e, true);
      if (this.nativeApp) {
        await this.touch(at, at, 50);
        await this.touch(at, at, 50);
      } else await this.mouse([{ type: 'pointerMove', duration: 0, ...at }, ...[1, 2].flatMap(() => [{ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }])]);
    });
  }

  /** In an app: press and hold. */
  async rightClick(el: Element): Promise<void> {
    await this.with(el, 'right-click', async (e) => {
      const at = await this.center(e, true);
      if (this.nativeApp) await this.touch(at, at, 1000);
      else await this.mouse([{ type: 'pointerMove', duration: 0, ...at }, { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 }]);
    });
  }

  async hover(el: Element): Promise<void> {
    await this.with(el, 'hover over', async (e) => this.mouse([{ type: 'pointerMove', duration: 100, ...(await this.center(e, true)) }]));
  }

  async drag(el: Element, onto: Element): Promise<void> {
    await this.with(el, 'drag', async (e) => {
      const from = await this.center(e, true);
      const to = await this.center(await this.find(onto));
      await this.mouse([
        { type: 'pointerMove', duration: 0, ...from }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 100 },
        { type: 'pointerMove', duration: 250, x: to.x + 2, y: to.y + 2 }, { type: 'pointerMove', duration: 100, ...to }, { type: 'pause', duration: 100 }, { type: 'pointerUp', button: 0 },
      ]);
    });
  }

  async scrollTo(x: number, y: number): Promise<void> {
    await this.script('window.scrollTo(arguments[0], arguments[1]);', x, y);
  }

  async scrollInside(el: Element, x: number, y: number): Promise<void> {
    await this.with(el, 'scroll', (e) => this.script('arguments[0].scrollTo(arguments[1], arguments[2]);', this.arg(e), x, y));
  }

  /** Moves a finger over the middle of the screen: up, down, left or right. */
  async swipe(direction: string, distance: number): Promise<void> {
    const d = await this.driver();
//#if selenium
    const [width, height] = await this.script<number[]>('return [innerWidth, innerHeight];');
//#else
    const { width, height } = this.nativeApp ? await d.getWindowRect() : await this.script<{ width: number; height: number }>('return { width: innerWidth, height: innerHeight };');
//#endif
    const middle = { x: Math.round(width / 2), y: Math.round(height / 2) };
    await this.touch(middle, moved(middle, direction, distance), 400);
  }

  async swipeOn(el: Element, direction: string, distance: number): Promise<void> {
    await this.with(el, 'swipe on', async (e) => {
      const from = await this.center(e, true);
      await this.touch(from, moved(from, direction, distance), 400);
    });
  }

  private async touch(from: Point, to: Point, ms: number): Promise<void> {
    await this.perform({
      type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' },
      actions: [{ type: 'pointerMove', duration: 0, ...from }, { type: 'pointerDown', button: 0 }, { type: 'pointerMove', duration: ms, ...to }, { type: 'pointerUp', button: 0 }],
    });
  }

  private mouse(actions: object[]): Promise<void> {
    return this.perform({ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions });
  }

  private keys(actions: object[]): Promise<void> {
    return this.perform({ type: 'key', id: 'keyboard', actions });
  }

  private async perform(source: { type: string; id: string; actions: object[]; parameters?: object }): Promise<void> {
//#if selenium
    await (await this.driver()).execute(new Command(Name.ACTIONS).setParameter('actions', [source]));
//#else
    await (await this.driver()).performActions([source]);
//#endif
  }

  private async center(e: Found, scroll = false): Promise<Point> {
//#if appium
    if (this.nativeApp) {
      const r = await (await this.driver()).getElementRect(e);
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }
//#endif
    // Counted from the top left of the frame it is in, as the driver expects.
    const [x, y] = await this.script<number[]>(`const [e, scroll] = arguments; if (scroll) e.scrollIntoView({ block: 'center', inline: 'center' });
      const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];`, this.arg(e), scroll);
    return { x: Math.round(x), y: Math.round(y) };
  }

  // ---------------------------------------------------------------- keyboard and forms

  /** Replaces what is in a field. */
  async fill(el: Element, text: string): Promise<void> {
    await this.with(el, 'type into', async (e) => {
      const type = this.nativeApp ? '' : String(await this.property(e, 'type')).toLowerCase();
      if (SET_BY_SCRIPT.includes(type) || (!this.nativeApp && /[\t\u{10000}-\u{10ffff}]/u.test(text))) {
        await this.script(SET_VALUE, this.arg(e), text);
        return;
      }
      await this.empty(e);
      if (text) await this.type(e, text);
    });
  }

  async clear(el: Element): Promise<void> {
    await this.with(el, 'clear', (e) => this.empty(e));
  }

//#if selenium
  private async empty(e: Found): Promise<void> {
    await e.clear();
  }

  private async type(e: Found, text: string): Promise<void> {
    await e.sendKeys(text);
  }

  private async property(e: Found, name: string): Promise<string | null> {
    return e.getProperty(name);
  }

  private async attribute(e: Found, name: string): Promise<string | null> {
    return e.getDomAttribute(name);
  }

  private async shownText(e: Found): Promise<string> {
    return e.getText();
  }
//#else
  private async empty(e: Found): Promise<void> {
    await (await this.driver()).elementClear(e);
  }

  private async type(e: Found, text: string): Promise<void> {
    await (await this.driver()).elementSendKeys(e, text);
  }

  private async property(e: Found, name: string): Promise<string | null> {
    return (await (await this.driver()).getElementProperty(e, name)) as string | null;
  }

  private async attribute(e: Found, name: string): Promise<string | null> {
    return (await this.driver()).getElementAttribute(e, name).catch((problem) => {
      if (this.nativeApp) return null; // this kind of element does not have it
      throw problem;
    });
  }

  private async shownText(e: Found): Promise<string> {
    return (await this.driver()).getElementText(e);
  }
//#endif

  /** Presses a key or a combination: Enter, Control+A, Shift+ArrowDown. */
  async press(keys: string): Promise<void> {
//#if appium
    if (this.nativeApp) {
      const d = await this.driver();
      if (['Back', 'GoBack', 'BrowserBack'].includes(keys)) return d.back();
      if (d.isAndroid && ANDROID_KEYS[keys]) {
        await d.executeScript('mobile: pressKey', [{ keycode: ANDROID_KEYS[keys] }]);
        return;
      }
    }
//#endif
    const all = keysOf(keys);
    await this.keys([...all.map((value) => ({ type: 'keyDown', value })), ...all.reverse().map((value) => ({ type: 'keyUp', value }))]);
    await this.answerDialog();
  }

  async pressIn(el: Element, keys: string): Promise<void> {
    const all = keysOf(keys);
    await this.with(el, `press ${keys} in`, (e) => this.type(e, all.length === 1 ? all[0] : all.join('') + '\uE000'));
  }

  /** Chooses an option of a dropdown, by its text or its value. */
  async choose(el: Element, option: string): Promise<void> {
    await this.chooseAll(el, [option]);
  }

  async chooseAll(el: Element, options: string[]): Promise<void> {
    await this.with(el, 'choose in', async (e) => {
      const problem = await this.script<string | null>(CHOOSE, this.arg(e), options);
      if (problem !== null) throw new NotReady(`there is no option "${problem}"`);
    });
  }

  async tick(el: Element): Promise<void> {
    await this.setTicked(el, true);
  }

  async untick(el: Element): Promise<void> {
    await this.setTicked(el, false);
  }

  private async setTicked(el: Element, on: boolean): Promise<void> {
    await this.with(el, on ? 'tick' : 'untick', async (e) => {
      if ((await this.isTicked(e)) === on) return;
      try {
        await this.clickOn(e);
      } catch (problem) {
        // A styled checkbox often hides the real one.
        if (this.nativeApp || !/interactable|intercepted/i.test(`${(problem as Error).name} ${(problem as Error).message}`)) throw problem;
        await this.script('arguments[0].click();', this.arg(e));
      }
      if ((await this.isTicked(e)) !== on) throw new NotReady('clicking it did not change it');
    });
  }

  private async isTicked(e: Found): Promise<boolean> {
    if (this.nativeApp) return (await this.attribute(e, 'checked')) === 'true' || (await this.attribute(e, 'value')) === '1';
    return this.script("const e = arguments[0]; return e.checked === true || e.getAttribute('aria-checked') === 'true';", this.arg(e));
  }

  /** Attaches a file from the test-files folder. */
  async attach(el: Element, file: string): Promise<void> {
    await this.attachAll(el, [file]);
  }

  async attachAll(el: Element, files: string[]): Promise<void> {
    for (const f of files) if (!existsSync(join('test-files', f))) throw new Error(`Put the file ${f} in the test-files folder`);
    await this.with(el, 'attach a file to', (e) => this.type(e, files.map((f) => resolve('test-files', f)).join('\n')));
  }

  // ---------------------------------------------------------------- tabs and dialogs

  /** Waits for the tab the last step opened, and works in it from now on. */
  async newTab(number: number): Promise<void> {
    const d = await this.driver();
    await this.eventually('No new tab opened', async () => {
//#if selenium
      const all = await d.getAllWindowHandles();
//#else
      const all = await d.getWindowHandles();
//#endif
      const fresh = all.find((h) => ![...this.tabs.values()].includes(h));
      if (fresh) this.tabs.set(number, fresh);
      return !!fresh;
    });
    await this.switchToTab(number);
  }

  async switchToTab(number: number): Promise<void> {
    if (!this.tabs.has(number) && number > 1) return this.newTab(number);
    const d = await this.driver();
//#if selenium
    await d.switchTo().window(this.tabs.get(number)!);
//#else
    await d.switchToWindow(this.tabs.get(number)!);
//#endif
  }

  async closeTab(number: number): Promise<void> {
    await this.switchToTab(number);
//#if selenium
    await (await this.driver()).close();
//#else
    await (await this.driver()).closeWindow();
//#endif
    this.tabs.delete(number);
    await this.switchToTab(this.tabs.has(1) ? 1 : [...this.tabs.keys()][0]);
  }

  async acceptNextDialog(): Promise<void> {
    this.nextDialog = { accept: true };
  }

  async answerNextDialog(answer: string): Promise<void> {
    this.nextDialog = { accept: true, answer };
  }

  async dismissNextDialog(): Promise<void> {
    this.nextDialog = { accept: false };
  }

  /** After an action: answers the dialog that a step announced. */
  private async answerDialog(): Promise<void> {
    const next = this.nextDialog;
    if (!next) return;
    this.nextDialog = undefined;
    const d = await this.driver();
//#if selenium
    await this.eventually('No dialog opened', async () => !!(await d.switchTo().alert()));
    const dialog = await d.switchTo().alert();
    if (next.accept && next.answer !== undefined) await dialog.sendKeys(next.answer);
    await (next.accept ? dialog.accept() : dialog.dismiss());
//#else
    await this.eventually('No dialog opened', async () => (await d.getAlertText()) !== undefined);
    if (next.accept && next.answer !== undefined) await d.sendAlertText(next.answer);
    await (next.accept ? d.acceptAlert() : d.dismissAlert());
//#endif
  }

  // ---------------------------------------------------------------- checks

  private async anyShown(el: Element): Promise<boolean> {
    for (const e of await this.findAll(el)) if (await this.isShown(e)) return true;
    return false;
  }

  async checkVisible(el: Element): Promise<void> {
    const start = Date.now();
    await this.eventually(`Expected to see ${el}`, async () => (await this.anyShown(el)) || this.isShown(await this.find(el, start)));
  }

  async checkHidden(el: Element): Promise<void> {
    await this.eventually(`Expected not to see ${el}`, async () => {
      try {
        return !(await this.anyShown(el));
      } catch (e) {
        if (/frame/i.test(String(e))) return true; // its frame is gone
        throw e;
      }
    });
  }

  async checkEnabled(el: Element, enabled: boolean): Promise<void> {
    const start = Date.now();
//#if selenium
    await this.eventually(`Expected ${el} to be ${enabled ? 'enabled' : 'disabled'}`, async () => (await (await this.find(el, start)).isEnabled()) === enabled);
//#else
    await this.eventually(`Expected ${el} to be ${enabled ? 'enabled' : 'disabled'}`, async () => (await (await this.driver()).isElementEnabled(await this.find(el, start))) === enabled);
//#endif
  }

  async checkTicked(el: Element, ticked: boolean): Promise<void> {
    const start = Date.now();
    await this.eventually(`Expected ${el}${ticked ? '' : ' not'} to be ticked`, async () => (await this.isTicked(await this.find(el, start))) === ticked);
  }

  /** how: is, contains, matches (a regular expression), and "is not", "does not contain", "does not match". */
  async checkText(el: Element, how: string, expected: string): Promise<void> {
    const start = Date.now();
    await this.check(`the text of ${el}`, how, normal(expected), async () => {
      const e = await this.find(el, start);
      // What is on the screen (CSS may change capitals), and what is in the page.
      const shown = normal(await this.shownText(e));
      return this.nativeApp ? [shown] : [normal(await this.script<string>('return arguments[0].textContent;', this.arg(e))), shown];
    });
  }

  async checkValue(el: Element, how: string, expected: string): Promise<void> {
    const start = Date.now();
    await this.check(`the value of ${el}`, how, expected, async () => {
      const e = await this.find(el, start);
      return [this.nativeApp ? (await this.attribute(e, 'value')) ?? (await this.shownText(e)) : String((await this.property(e, 'value')) ?? '')];
    });
  }

  async checkAttribute(el: Element, name: string, how: string, expected: string): Promise<void> {
    const start = Date.now();
    await this.check(`the ${name} attribute of ${el}`, how, expected, async () => [(await this.attribute(await this.find(el, start), name)) ?? '']);
  }

  async checkAddress(how: string, expected: string): Promise<void> {
//#if selenium
    await this.check('the address', how, how.includes('match') ? expected : this.fullAddress(expected), async () => [await (await this.driver()).getCurrentUrl()]);
//#else
    await this.check('the address', how, how.includes('match') ? expected : this.fullAddress(expected), async () => [await (await this.driver()).getUrl()]);
//#endif
  }

  async checkTitle(how: string, expected: string): Promise<void> {
    await this.check('the page title', how, normal(expected), async () => [normal(await (await this.driver()).getTitle())]);
  }

  async checkCount(el: Element, equal: boolean, count: number): Promise<void> {
    let last = 0;
    await this.eventually(`Expected the number of ${el}${equal ? '' : ' not'} to be ${count}`, async () => {
      last = (await this.findAll(el)).length;
      return (last === count) === equal;
    }, () => String(last));
  }

  private async check(what: string, how: string, expected: string, read: () => Promise<string[]>): Promise<void> {
    let last = 'not found';
    await this.eventually(`Expected that ${what} ${how} "${expected}"`, async () => {
      const actual = await read();
      last = `"${actual[0]}"`;
      return actual.some((a) => (how.includes('contain') ? a.includes(expected) : how.includes('match') ? new RegExp(expected).test(a) : a === expected)) !== how.includes('not');
    }, () => last);
  }

//#if selenium
  /** A file finished downloading since the last check. */
  async checkDownload(): Promise<void> {
    const finished = () => readdirSync(this.downloads).filter((f) => !/\.(crdownload|tmp|part)$/.test(f)).length;
    await this.eventually('No file was downloaded', async () => finished() > this.downloadsSeen);
    this.downloadsSeen = finished();
  }

//#endif
  // ---------------------------------------------------------------- pictures

  /** Saves reports/screenshots/NAME.png. */
  async screenshot(name: string): Promise<void> {
    save(name, await (await this.driver()).takeScreenshot());
  }

  async screenshotOf(el: Element, name: string): Promise<void> {
//#if selenium
    await this.with(el, 'take a picture of', async (e) => save(name, await e.takeScreenshot(true)));
//#else
    await this.with(el, 'take a picture of', async (e) => save(name, await (await this.driver()).takeElementScreenshot(e)));
//#endif
  }

  // ---------------------------------------------------------------- cookies (shared with Api)

  private async host(): Promise<string> {
    if (!this.browser || this.nativeApp) return '';
//#if selenium
    return new URL(await this.browser.getCurrentUrl()).hostname;
//#else
    return new URL(await this.browser.getUrl()).hostname;
//#endif
  }

  async cookiesFor(url: string): Promise<string> {
//#if selenium
    const cookies = (await this.host()) === new URL(url).hostname ? await this.browser!.manage().getCookies() : this.cookiesToAdd;
//#else
    const cookies = (await this.host()) === new URL(url).hostname ? await this.browser!.getAllCookies() : this.cookiesToAdd;
//#endif
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /** Cookies an API answer set: a sign-in through the API signs in the browser too. */
  async addCookies(url: string, setCookie: string[]): Promise<void> {
    if (!setCookie.length) return;
    this.cookieHost = new URL(url).hostname;
    for (const line of setCookie) {
      const pair = line.split(';')[0];
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const age = /;\s*max-age=(-?\d+)/i.exec(line)?.[1];
      const expires = /;\s*expires=([^;]+)/i.exec(line)?.[1];
      this.cookiesToAdd = this.cookiesToAdd.filter((c) => c.name !== name);
      this.cookiesToAdd.push({
        name, value: pair.slice(pair.indexOf('=') + 1).trim(), path: /;\s*path=([^;]+)/i.exec(line)?.[1] ?? '/', httpOnly: /;\s*httponly/i.test(line), secure: /;\s*secure/i.test(line),
        gone: age !== undefined ? Number(age) <= 0 : expires !== undefined && Date.parse(expires) < Date.now(),
      });
    }
    await this.addWaitingCookies();
  }

  /** A browser only takes cookies for the site it is on, so they may have to wait for the next page. */
  private async addWaitingCookies(): Promise<boolean> {
    if (!this.browser || !this.cookiesToAdd.length || (await this.host()) !== this.cookieHost) return false;
    for (const { gone, ...cookie } of this.cookiesToAdd) {
//#if selenium
      await this.browser.manage().deleteCookie(cookie.name);
      if (!gone) await this.browser.manage().addCookie(cookie);
//#else
      await this.browser.deleteCookie(cookie.name);
      if (!gone) await this.browser.addCookie(cookie);
//#endif
    }
    this.cookiesToAdd = [];
    return true;
  }
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const normal = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();
/** "Control+A" -> its keys; "Shift++" is Shift and the plus key. */
const keysOf = (keys: string) => (keys === '+' ? ['+'] : keys.split(/\+(?!$)/).filter(Boolean).map((k) => KEYS[k] ?? k));
//#if appium
const reference = (id: string): Reference => ({ [ELEMENT]: id }) as Reference;
/** The WebDriver strategy and value of a selector. */
function strategy(selector: string): [string, string] {
  const named = /^(id|name|class name|xpath|-ios predicate string|-ios class chain):([\s\S]*)$/.exec(selector);
  if (named) return [named[1], named[2]];
  if (selector.startsWith('~')) return ['accessibility id', selector.slice(1)];
  if (selector.startsWith('android=')) return ['-android uiautomator', selector.slice(8)];
  return /^[/(]/.test(selector) ? ['xpath', selector] : ['css selector', selector];
}
//#endif

function moved(from: Point, direction: string, by: number): Point {
  const x = direction === 'left' ? -by : direction === 'right' ? by : 0;
  const y = direction === 'up' ? -by : direction === 'down' ? by : 0;
  return { x: Math.max(1, from.x + x), y: Math.max(1, from.y + y) };
}

function save(name: string, png: string): void {
  mkdirSync(join('reports', 'screenshots'), { recursive: true });
  writeFileSync(join('reports', 'screenshots', `${name.replace(/[^\w.-]+/g, '-')}.png`), png, 'base64');
}
