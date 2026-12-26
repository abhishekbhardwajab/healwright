import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type Dialog, type Locator, type Page, type Route } from 'playwright';
import { expect } from 'playwright/test';
import type { Element } from './element';
import { isOn, setting } from './settings';

/**
 * Everything the steps do, in one place: opening pages, clicking, typing,
 * checking. Playwright waits until an element is ready and repeats a check
 * until it holds, for UI_TIMEOUT seconds at most. The browser starts with the
 * first step that needs it.
 */
export class Ui {
  private browser?: Browser;
  private context?: BrowserContext;
  private readonly options: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
  private timeout = Number(setting('UI_TIMEOUT', '10')) * 1000;
  private readonly tabs = new Map<number, Page>();
  private current = 1;
  private readonly cleanUp: Array<() => Promise<void>> = [];
  private readonly networkRules: Array<(c: BrowserContext) => Promise<unknown>> = [];
  private readonly requests = new Map<string, number>();
  private downloads = 0;
  /** What to do with the next dialog; undefined = none expected. */
  private nextDialog?: { accept: boolean; answer?: string };

  // ---------------------------------------------------------------- start and stop

  private async start(): Promise<BrowserContext> {
    if (this.context) return this.context;
    const name = setting('BROWSER', 'chromium').toLowerCase();
    const headless = isOn('HEADLESS', true);
    if (name === 'firefox' || name === 'webkit') this.browser = await (name === 'firefox' ? firefox : webkit).launch({ headless });
    else {
      this.browser = await chromium.launch({
        headless,
        // An installed browser instead of the one Playwright downloads: BROWSER=chrome or edge, or CHROME_BIN=/path/to/chrome.
        channel: name === 'chrome' ? 'chrome' : name === 'edge' ? 'msedge' : undefined,
        executablePath: setting('CHROME_BIN'),
        args: setting('CHROME_ARGS', '').split(/\s+/).filter(Boolean),
      });
    }
    if (name === 'firefox') delete this.options.isMobile; // Firefox does not know it
    const context = await this.browser.newContext(this.options);
    this.context = context;
    context.setDefaultTimeout(this.timeout);
    for (const rule of this.networkRules) await rule(context);
    context.on('page', (page) => {
      page.on('download', () => this.downloads++);
      page.on('dialog', (dialog) => this.answerDialog(dialog));
    });
    this.tabs.set(1, await context.newPage());
    return context;
  }

  private async page(): Promise<Page> {
    await this.start();
    return this.tabs.get(this.current)!;
  }

  /**
   * The element, or, when its locator finds nothing for a while, what its
   * backup locator finds: a small change in the page does not break the test.
   */
  private async at(el: Element): Promise<Locator> {
    const page = await this.page();
    const main = el.locator(page);
    if (!el.backup || (await main.count())) return main;
    const found = await main.first().waitFor({ state: 'attached', timeout: this.timeout / 3 }).then(() => true, () => false);
    const backup = el.backup(page);
    if (found || (await backup.count()) !== 1) return main;
    console.log(`Please check the locator of ${el.name}: it finds nothing. Used its backup ${backup}`);
    return backup;
  }

  /** The size of the page. Before the first page opens. */
  async setWindow(width: number, height: number): Promise<void> {
    this.options.viewport = { width, height };
  }

  /** Acts as a phone or tablet: screen size, touch and user agent. Before the first page opens. */
  async useDevice(width: number, height: number, scale: number, userAgent: string): Promise<void> {
    Object.assign(this.options, { viewport: { width, height }, deviceScaleFactor: scale, userAgent, isMobile: true, hasTouch: true });
  }

  async close(): Promise<void> {
    await this.browser?.close();
  }

  async failurePicture(): Promise<Buffer | undefined> {
    return this.context ? (await this.page()).screenshot().catch(() => undefined) : undefined;
  }

  // ---------------------------------------------------------------- waiting

  private async eventually(what: string, check: () => boolean): Promise<void> {
    const end = Date.now() + this.timeout;
    while (!check()) {
      if (Date.now() > end) throw new Error(`${what} (waited ${this.timeout / 1000} s)`);
      await (await this.page()).waitForTimeout(100);
    }
  }

  /** Runs steps with a longer (or shorter) wait. */
  async withTimeout(ms: number, steps: () => Promise<void>): Promise<void> {
    const before = this.timeout;
    this.timeout = ms;
    (await this.start()).setDefaultTimeout(ms);
    try {
      await steps();
    } finally {
      this.timeout = before;
      this.context?.setDefaultTimeout(before);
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
    await (await this.page()).goto(this.fullAddress(address));
  }

  fullAddress(address: string): string {
    if (!address.startsWith('/')) return address;
    const base = setting('BASE_URL');
    if (!base) throw new Error('BASE_URL is not set (settings.env)');
    return base.replace(/\/+$/, '') + address;
  }

  async goBack(): Promise<void> {
    await (await this.page()).goBack();
  }

  async goForward(): Promise<void> {
    await (await this.page()).goForward();
  }

  async reload(): Promise<void> {
    await (await this.page()).reload();
  }

  async waitForPage(): Promise<void> {
    await (await this.page()).waitForLoadState();
  }

  async pause(ms: number): Promise<void> {
    await (await this.page()).waitForTimeout(ms);
  }

  // ---------------------------------------------------------------- mouse and touch

  async click(el: Element): Promise<void> {
    await (await this.at(el)).click();
  }

  async clickHolding(el: Element, keys: string[]): Promise<void> {
    await (await this.at(el)).click({ modifiers: keys as Array<'Alt' | 'Control' | 'Meta' | 'Shift'> });
  }

  async tap(el: Element): Promise<void> {
    if (this.options.hasTouch) await (await this.at(el)).tap();
    else await this.click(el);
  }

  async doubleClick(el: Element): Promise<void> {
    await (await this.at(el)).dblclick();
  }

  async rightClick(el: Element): Promise<void> {
    await (await this.at(el)).click({ button: 'right' });
  }

  async hover(el: Element): Promise<void> {
    await (await this.at(el)).hover();
  }

  async drag(el: Element, onto: Element): Promise<void> {
    await (await this.at(el)).dragTo(await this.at(onto));
  }

  async scrollTo(x: number, y: number): Promise<void> {
    await (await this.page()).evaluate(([x, y]) => window.scrollTo(x, y), [x, y]);
  }

  async scrollInside(el: Element, x: number, y: number): Promise<void> {
    await (await this.at(el)).evaluate((e, [x, y]) => e.scrollTo(x, y), [x, y]);
  }

  /** Moves a finger over the middle of the screen: up, down, left or right. */
  async swipe(direction: string, distance: number): Promise<void> {
    const [w, h] = await (await this.page()).evaluate(() => [innerWidth, innerHeight]);
    await this.moveFinger(w / 2, h / 2, direction, distance);
  }

  async swipeOn(el: Element, direction: string, distance: number): Promise<void> {
    const at = await this.at(el);
    await at.scrollIntoViewIfNeeded();
    const b = (await at.boundingBox())!;
    await this.moveFinger(b.x + b.width / 2, b.y + b.height / 2, direction, distance);
  }

  /** Real touch input, sent the way a phone does (Chromium only). */
  private async moveFinger(x: number, y: number, direction: string, distance: number): Promise<void> {
    const page = await this.page();
    const dx = direction === 'left' ? -distance : direction === 'right' ? distance : 0;
    const dy = direction === 'up' ? -distance : direction === 'down' ? distance : 0;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(x), y: Math.round(y) }] });
    for (let i = 1; i <= 15; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.max(1, Math.round(x + (dx * i) / 15)), y: Math.max(1, Math.round(y + (dy * i) / 15)) }] });
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(120); // hold still before lifting, or the page keeps sliding
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  }

  // ---------------------------------------------------------------- keyboard and forms

  /** Replaces what is in a field. */
  async fill(el: Element, text: string): Promise<void> {
    await (await this.at(el)).fill(text);
  }

  async clear(el: Element): Promise<void> {
    await (await this.at(el)).clear();
  }

  /** Presses a key or a combination: Enter, Control+A, Shift+ArrowDown. */
  async press(keys: string): Promise<void> {
    await (await this.page()).keyboard.press(keys);
  }

  async pressIn(el: Element, keys: string): Promise<void> {
    await (await this.at(el)).press(keys);
  }

  /** Chooses an option of a dropdown, by its text or its value. */
  async choose(el: Element, option: string): Promise<void> {
    await (await this.at(el)).selectOption(option);
  }

  async chooseAll(el: Element, options: string[]): Promise<void> {
    await (await this.at(el)).selectOption(options);
  }

  async tick(el: Element): Promise<void> {
    await this.setTicked(el, true);
  }

  async untick(el: Element): Promise<void> {
    await this.setTicked(el, false);
  }

  private async setTicked(el: Element, on: boolean): Promise<void> {
    const box = await this.at(el);
    await box.waitFor({ state: 'attached' });
    if (await box.isVisible()) await box.setChecked(on);
    else if ((await box.isChecked()) !== on) await box.evaluate((e) => (e as HTMLElement).click()); // a styled checkbox often hides the real one
  }

  /** Attaches a file from the test-files folder. */
  async attach(el: Element, file: string): Promise<void> {
    await this.attachAll(el, [file]);
  }

  async attachAll(el: Element, files: string[]): Promise<void> {
    for (const f of files) if (!existsSync(join('test-files', f))) throw new Error(`Put the file ${f} in the test-files folder`);
    await (await this.at(el)).setInputFiles(files.map((f) => join('test-files', f)));
  }

  // ---------------------------------------------------------------- tabs and dialogs

  /** Waits for the tab the last step opened, and works in it from now on. */
  async newTab(number: number): Promise<void> {
    const known = [...this.tabs.values()];
    const fresh = () => this.context?.pages().find((p) => !known.includes(p));
    await this.eventually('No new tab opened', () => !!fresh());
    this.tabs.set(number, fresh()!);
    this.current = number;
    await (await this.page()).waitForLoadState('domcontentloaded');
  }

  async switchToTab(number: number): Promise<void> {
    if (!this.tabs.has(number) && number > 1) return this.newTab(number);
    this.current = number;
    await (await this.page()).bringToFront();
  }

  async closeTab(number: number): Promise<void> {
    await this.tabs.get(number)?.close();
    this.tabs.delete(number);
    this.current = this.tabs.has(1) ? 1 : [...this.tabs.keys()][0];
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

  /** A dialog nobody announced is dismissed, so the page does not hang. */
  private async answerDialog(dialog: Dialog): Promise<void> {
    const next = this.nextDialog;
    this.nextDialog = undefined;
    if (next?.accept) await dialog.accept(next.answer);
    else await dialog.dismiss();
  }

  // ---------------------------------------------------------------- checks

  private async expect(el: Element, how = 'is') {
    const e = expect(await this.at(el), el.name);
    return how.includes('not') ? e.not : e;
  }

  async checkVisible(el: Element): Promise<void> {
    await (await this.expect(el)).toBeVisible({ timeout: this.timeout });
  }

  async checkHidden(el: Element): Promise<void> {
    await expect(el.locator(await this.page()), el.name).toBeHidden({ timeout: this.timeout });
  }

  async checkEnabled(el: Element, enabled: boolean): Promise<void> {
    await (await this.expect(el)).toBeEnabled({ enabled, timeout: this.timeout });
  }

  async checkTicked(el: Element, ticked: boolean): Promise<void> {
    await (await this.expect(el)).toBeChecked({ checked: ticked, timeout: this.timeout });
  }

  /** how: is, contains, matches (a regular expression), and "is not", "does not contain", "does not match". */
  async checkText(el: Element, how: string, expected: string): Promise<void> {
    const e = await this.expect(el, how);
    if (how.includes('contain')) await e.toContainText(expected, { timeout: this.timeout });
    else await e.toHaveText(pattern(how, expected), { timeout: this.timeout });
  }

  async checkValue(el: Element, how: string, expected: string): Promise<void> {
    await (await this.expect(el, how)).toHaveValue(pattern(how, expected), { timeout: this.timeout });
  }

  async checkAttribute(el: Element, name: string, how: string, expected: string): Promise<void> {
    await (await this.expect(el, how)).toHaveAttribute(name, pattern(how, expected), { timeout: this.timeout });
  }

  async checkCount(el: Element, equal: boolean, count: number): Promise<void> {
    const e = expect(el.locator(await this.page()), el.name);
    await (equal ? e : e.not).toHaveCount(count, { timeout: this.timeout });
  }

  async checkAddress(how: string, expected: string): Promise<void> {
    const e = expect(await this.page());
    await (how.includes('not') ? e.not : e).toHaveURL(how.includes('match') ? new RegExp(expected) : this.fullAddress(expected), { timeout: this.timeout });
  }

  async checkTitle(how: string, expected: string): Promise<void> {
    const e = expect(await this.page());
    await (how.includes('not') ? e.not : e).toHaveTitle(pattern(how, expected), { timeout: this.timeout });
  }

  /** A file was downloaded since the last check. */
  async checkDownload(): Promise<void> {
    await this.eventually('No file was downloaded', () => this.downloads > 0);
    this.downloads--;
  }

  // ---------------------------------------------------------------- pictures

  /** Saves reports/screenshots/NAME.png. */
  async screenshot(name: string): Promise<void> {
    await (await this.page()).screenshot({ path: picture(name) });
  }

  async screenshotOf(el: Element, name: string): Promise<void> {
    await (await this.at(el)).screenshot({ path: picture(name) });
  }

  // ---------------------------------------------------------------- network
  // address: a pattern such as **/api/orders*, or /a regular expression/. method: GET, POST..., or empty for all.

  async blockRequests(address: string, method: string): Promise<void> {
    await this.rule(address, method, (r) => r.abort());
  }

  async answerRequests(address: string, method: string, status: number, contentType: string, body: string): Promise<void> {
    await this.rule(address, method, (r) => r.fulfill({ status, contentType, body }));
  }

  async delayRequests(address: string, method: string, ms: number): Promise<void> {
    await this.rule(address, method, async (r) => {
      await new Promise((done) => setTimeout(done, ms));
      await r.fallback();
    });
  }

  async watchRequests(address: string, method: string): Promise<void> {
    await this.rule(address, method, (r) => r.fallback());
  }

  async checkRequested(address: string): Promise<void> {
    await this.eventually(`No request to ${address} was made`, () => (this.requests.get(address) ?? 0) > 0);
  }

  private async rule(address: string, method: string, then: (r: Route) => Promise<void>): Promise<void> {
    const regex = /^\/(.+)\/([a-z]*)$/.exec(address);
    const install = (c: BrowserContext) => c.route(regex ? new RegExp(regex[1], regex[2]) : address, async (route) => {
      if (method && route.request().method() !== method) return route.fallback();
      this.requests.set(address, (this.requests.get(address) ?? 0) + 1);
      await then(route);
    });
    if (this.context) await install(this.context);
    else this.networkRules.push(install);
  }

  // ---------------------------------------------------------------- cookies (shared with Api)

  async cookiesFor(url: string): Promise<string> {
    return (await (await this.start()).cookies(url)).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /** Cookies an API answer set: a sign-in through the API signs in the browser too. */
  async addCookies(url: string, setCookie: string[]): Promise<void> {
    for (const line of setCookie) {
      const [pair, ...attributes] = line.split(';').map((x) => x.trim());
      const get = (name: string) => attributes.find((a) => a.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1);
      const age = get('max-age');
      const expires = age !== undefined ? Date.now() + Number(age) * 1000 : get('expires') ? Date.parse(get('expires')!) : NaN;
      await (await this.start()).addCookies([{
        name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1), domain: new URL(url).hostname, path: get('path') ?? '/',
        httpOnly: /;\s*httponly/i.test(line), secure: /;\s*secure/i.test(line), ...(Number.isNaN(expires) ? {} : { expires: Math.max(1, Math.round(expires / 1000)) }),
      }]);
    }
  }
}

const pattern = (how: string, expected: string) => (how.includes('match') ? new RegExp(expected) : expected);
const picture = (name: string) => join('reports', 'screenshots', `${name.replace(/[^\w.-]+/g, '-')}.png`);
