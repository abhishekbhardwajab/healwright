/**
 * The one W3C WebDriver client (no dependencies, fetch-based): Appium for
 * native apps, Selenium-style servers for web tests, and, through the subclass
 * in src/desktop/webdriver.ts, the Windows desktop drivers. Only the commands
 * the replay engines and recorders need are implemented.
 *
 * Answers in the older JSON Wire shape (WinAppDriver) are read as well.
 */
import { stripUnsafeAppiumCaps } from '../mobile/settings.js';

export const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

export class WebDriverError extends Error {
  constructor(readonly status: number, readonly error: string, message: string) { super(message); }
  /** The driver does not implement the command (so a fallback may be tried). */
  get unsupported() { return this.status === 405 || this.status === 501 || /unknown (command|method)|not implemented/i.test(this.message); }
  get noSuchElement() { return this.error === 'no such element' || /no such element|could not be located|unable to find/i.test(this.message); }
}

export interface Rect { x: number; y: number; width: number; height: number }

/** W3C pointer action sequence for touch (tap, swipe, long press). */
export type PointerStep =
  | { type: 'pointerMove'; x: number; y: number; duration?: number; origin?: 'viewport' | 'pointer' }
  | { type: 'pointerDown'; button?: number }
  | { type: 'pointerUp'; button?: number }
  | { type: 'pause'; duration: number };

export interface WebDriverOptions {
  /** Per-request timeout. Session creation gets `sessionTimeoutMs` (app install and launch can be slow). */
  timeoutMs?: number;
  sessionTimeoutMs?: number;
  fetch?: typeof fetch;
  /** What the server is, for error messages (default "app driver"). */
  label?: string;
  /** Appended to the "cannot reach" error (default: a hint to start Appium). */
  hint?: string;
}

/** A W3C element reference, as scripts and pointer actions take it. */
export const elementRef = (id: string) => ({ [ELEMENT_KEY]: id });

export class WebDriverClient {
  sessionId?: string;
  capabilities: Record<string, unknown> = {};
  private readonly base: string;
  private readonly auth?: string;

  constructor(serverUrl: string, protected opts: WebDriverOptions = {}) {
    const u = new URL(serverUrl);
    // Credentials in the URL (device clouds) go into a header, never into logs or error messages.
    if (u.username || u.password) {
      this.auth = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
      u.username = ''; u.password = '';
    }
    this.base = u.toString().replace(/\/+$/, '');
  }

  /** Server URL without credentials, safe to show. */
  get displayUrl() { return this.base; }

  protected async call<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = this.opts.timeoutMs ?? 30_000): Promise<T> {
    const f = this.opts.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(this.base + path, {
        method,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...(this.auth ? { Authorization: this.auth } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = e as Error;
      const why = err.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : (err.cause as Error)?.message ?? err.message;
      throw new WebDriverError(0, 'unreachable', `Cannot reach the ${this.opts.label ?? 'app driver'} at ${this.base} (${why}).${this.opts.hint ?? ' Is Appium running?'}`);
    }
    const text = await res.text();
    let json: { value?: unknown; status?: number; sessionId?: string } = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
    const v = json.value as { error?: string; message?: string } | undefined;
    // JSON Wire reports errors as a non-zero status in the body, sometimes with HTTP 200.
    const wire = typeof json.status === 'number' ? json.status : 0;
    if (!res.ok || wire !== 0 || (v && typeof v === 'object' && typeof v.error === 'string')) {
      const error = v?.error ?? (wire === 7 ? 'no such element' : undefined);
      throw new WebDriverError(res.ok && wire ? (wire === 7 ? 404 : 500) : res.status, error ?? 'unknown error', `${error ?? `HTTP ${res.status}`}: ${(v?.message ?? text).split('\n')[0].slice(0, 300)}`);
    }
    if (json.sessionId && !this.sessionId) this.sessionId = json.sessionId;
    return json.value as T;
  }

  protected s(path = '') {
    if (!this.sessionId) throw new Error('No app session');
    return `/session/${this.sessionId}${path}`;
  }

  /** Body of the "new session" request. */
  protected sessionBody(capabilities: Record<string, unknown>): Record<string, unknown> {
    return { capabilities: { alwaysMatch: stripUnsafeAppiumCaps(capabilities), firstMatch: [{}] } };
  }

  async newSession(capabilities: Record<string, unknown>): Promise<string> {
    const value = await this.call<{ sessionId?: string; capabilities?: Record<string, unknown> } | null>('POST', '/session', this.sessionBody(capabilities), this.opts.sessionTimeoutMs ?? 300_000);
    if (value?.sessionId) this.sessionId = value.sessionId;
    this.capabilities = value?.capabilities ?? {};
    if (!this.sessionId) throw new WebDriverError(500, 'session not created', 'The driver did not return a session id');
    return this.sessionId;
  }

  async deleteSession(): Promise<void> {
    if (!this.sessionId) return;
    await this.call('DELETE', this.s()).catch(() => {});
    this.sessionId = undefined;
  }

  async findElements(using: string, value: string, from?: string): Promise<string[]> {
    const path = from ? this.s(`/element/${from}/elements`) : this.s('/elements');
    const list = await this.call<Array<Record<string, string>>>('POST', path, { using, value });
    return (list ?? []).map((e) => e?.[ELEMENT_KEY] ?? e?.ELEMENT).filter(Boolean);
  }

  click(el: string) { return this.call('POST', this.s(`/element/${el}/click`), {}); }
  clear(el: string) { return this.call('POST', this.s(`/element/${el}/clear`), {}); }
  sendKeys(el: string, text: string) { return this.call('POST', this.s(`/element/${el}/value`), { text, value: [...text] }); }
  text(el: string) { return this.call<string>('GET', this.s(`/element/${el}/text`)); }
  attribute(el: string, name: string) { return this.call<string | null>('GET', this.s(`/element/${el}/attribute/${encodeURIComponent(name)}`)); }
  displayed(el: string) { return this.call<boolean>('GET', this.s(`/element/${el}/displayed`)); }
  enabled(el: string) { return this.call<boolean>('GET', this.s(`/element/${el}/enabled`)); }
  selected(el: string) { return this.call<boolean>('GET', this.s(`/element/${el}/selected`)); }
  rect(el: string) { return this.call<Rect>('GET', this.s(`/element/${el}/rect`)); }
  /** Base64 PNG of the whole screen. */
  screenshot() { return this.call<string>('GET', this.s('/screenshot')); }
  /** UI hierarchy XML (UiAutomator2 / XCUITest page source). */
  source() { return this.call<string>('GET', this.s('/source')); }
  back() { return this.call('POST', this.s('/back'), {}); }
  /** Deep link / URL (Appium opens it in the app that handles it). */
  openUrl(url: string) { return this.call('POST', this.s('/url'), { url }); }
  windowRect() { return this.call<Rect>('GET', this.s('/window/rect')); }
  setWindowRect(r: Partial<Rect>) { return this.call<Rect>('POST', this.s('/window/rect'), r); }
  forward() { return this.call('POST', this.s('/forward'), {}); }
  refresh() { return this.call('POST', this.s('/refresh'), {}); }
  url() { return this.call<string>('GET', this.s('/url')); }
  title() { return this.call<string>('GET', this.s('/title')); }
  property(el: string, name: string) { return this.call<unknown>('GET', this.s(`/element/${el}/property/${encodeURIComponent(name)}`)); }
  windowHandle() { return this.call<string>('GET', this.s('/window')); }
  windowHandles() { return this.call<string[]>('GET', this.s('/window/handles')); }
  switchWindow(handle: string) { return this.call('POST', this.s('/window'), { handle }); }
  /** Closes the current window; returns the handles still open. */
  closeWindow(): Promise<string[]> { return this.call<string[]>('DELETE', this.s('/window')); }
  /** Into an iframe element, or back to the top document with null. */
  switchFrame(el: string | null) { return this.call('POST', this.s('/frame'), { id: el === null ? null : elementRef(el) }); }
  alertText() { return this.call<string>('GET', this.s('/alert/text')); }
  acceptAlert() { return this.call('POST', this.s('/alert/accept'), {}); }
  dismissAlert() { return this.call('POST', this.s('/alert/dismiss'), {}); }
  sendAlertText(text: string) { return this.call('POST', this.s('/alert/text'), { text }); }
  /** Raw W3C input sources (key, pointer, wheel), then released. */
  async performActions(actions: unknown[]) {
    try { await this.call('POST', this.s('/actions'), { actions }); }
    finally { await this.call('DELETE', this.s('/actions')).catch(() => {}); }
  }
  execute<T = unknown>(script: string, args: unknown[] = []) { return this.call<T>('POST', this.s('/execute/sync'), { script, args }); }
  async activeElement(): Promise<string | undefined> {
    const v = await this.call<Record<string, string> | null>('GET', this.s('/element/active')).catch(() => null);
    return v ? v[ELEMENT_KEY] ?? v.ELEMENT : undefined;
  }

  /** One finger: a W3C pointer action sequence with pointerType "touch". */
  async touch(steps: PointerStep[]) {
    const actions = steps.map((s) => (s.type === 'pointerMove' ? { origin: 'viewport', duration: 0, ...s, x: Math.round(s.x), y: Math.round(s.y) } : s.type === 'pause' ? s : { button: 0, ...s }));
    await this.call('POST', this.s('/actions'), { actions: [{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions }] });
    await this.call('DELETE', this.s('/actions')).catch(() => {});
  }

  tap(x: number, y: number) {
    return this.touch([{ type: 'pointerMove', x, y }, { type: 'pointerDown' }, { type: 'pause', duration: 60 }, { type: 'pointerUp' }]);
  }

  longPress(x: number, y: number, ms = 800) {
    return this.touch([{ type: 'pointerMove', x, y }, { type: 'pointerDown' }, { type: 'pause', duration: ms }, { type: 'pointerUp' }]);
  }

  swipe(from: { x: number; y: number }, to: { x: number; y: number }, durationMs = 400) {
    return this.touch([
      { type: 'pointerMove', x: from.x, y: from.y }, { type: 'pointerDown' }, { type: 'pause', duration: 80 },
      { type: 'pointerMove', x: to.x, y: to.y, duration: durationMs }, { type: 'pause', duration: 80 }, { type: 'pointerUp' },
    ]);
  }

  /** W3C key actions: types characters / special keys (e.g.  Enter) into the focused element. */
  async keys(text: string) {
    const actions = [...text].flatMap((c) => [{ type: 'keyDown', value: c }, { type: 'keyUp', value: c }]);
    await this.call('POST', this.s('/actions'), { actions: [{ type: 'key', id: 'keyboard', actions }] });
  }
}
