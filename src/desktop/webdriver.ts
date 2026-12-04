/**
 * Minimal, dependency-free W3C WebDriver client for Windows desktop drivers:
 * WinAppDriver, Appium's Windows driver and the NovaWindows driver. They all
 * speak (mostly) W3C WebDriver over HTTP; WinAppDriver still answers some
 * calls in the older JSON Wire shape, so responses are read in both shapes and
 * a few commands fall back to their JSON Wire form.
 *
 * Method names mirror the mobile (Appium) client so the two can merge later.
 */

/** W3C element reference key, and the JSON Wire one WinAppDriver also uses. */
const W3C_ELEMENT = 'element-6066-11e4-a07c-4d3352a0b1bb';

/** W3C "using" values the Windows drivers understand. */
export type Using = 'accessibility id' | 'name' | 'class name' | 'xpath' | 'tag name' | 'id';

export class WebDriverError extends Error {
  constructor(message: string, readonly status: number, readonly error?: string) { super(message); }
  /** The driver does not implement the command (so a fallback may be tried). */
  get unsupported() {
    return this.status === 404 && /unknown (command|method)|not implemented|unsupported/i.test(`${this.error} ${this.message}`)
      || this.status === 405 || this.status === 501 || /unknown command|not implemented/i.test(this.message);
  }
  get noSuchElement() { return this.error === 'no such element' || /no such element|could not be located|unable to find/i.test(this.message); }
}

export interface WebDriverOptions {
  /** Per-request timeout. */
  requestTimeoutMs?: number;
  /** Test seam: replaces global fetch. */
  fetch?: typeof fetch;
}

export class WebDriverClient {
  sessionId?: string;
  /** Capabilities the driver returned for the session. */
  capabilities: Record<string, unknown> = {};
  private readonly base: string;

  constructor(serverUrl: string, private opts: WebDriverOptions = {}) {
    this.base = serverUrl.replace(/\/+$/, '');
  }

  // ---------------------------------------------------------------- transport

  async request<T = unknown>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const f = this.opts.fetch ?? fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.requestTimeoutMs ?? 60_000);
    let res: Response;
    try {
      res = await f(this.base + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json; charset=utf-8' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      const why = (e as Error).name === 'AbortError' ? 'timed out' : [(e as Error).message, cause?.code ?? cause?.message].filter(Boolean).join(': ');
      throw new WebDriverError(`Windows driver at ${this.base} is not reachable (${why}). Is WinAppDriver or Appium running?`, 0, 'connection');
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json: { value?: unknown; status?: number; sessionId?: string } = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
    const value = json.value as { error?: string; message?: string } | undefined;
    // JSON Wire reports errors with HTTP 200 and a non-zero status.
    const legacyStatus = typeof json.status === 'number' ? json.status : 0;
    if (!res.ok || legacyStatus !== 0 || (value && typeof value === 'object' && 'error' in value && value.error)) {
      const msg = (value && typeof value === 'object' && value.message) || text.slice(0, 300) || res.statusText;
      const err = (value && typeof value === 'object' && value.error) || (legacyStatus === 7 ? 'no such element' : undefined);
      throw new WebDriverError(String(msg), res.ok ? (legacyStatus === 7 ? 404 : 500) : res.status, err);
    }
    if (json.sessionId && !this.sessionId) this.sessionId = json.sessionId;
    return json.value as T;
  }

  private s(path = '') {
    if (!this.sessionId) throw new Error('No WebDriver session');
    return `/session/${this.sessionId}${path}`;
  }

  // ---------------------------------------------------------------- session

  async newSession(capabilities: Record<string, unknown>): Promise<string> {
    // W3C first-match for Appium; desiredCapabilities for WinAppDriver (it ignores the W3C block).
    const v = await this.request<{ sessionId?: string; capabilities?: Record<string, unknown> } & Record<string, unknown>>('POST', '/session', {
      capabilities: { alwaysMatch: w3cCaps(capabilities) },
      desiredCapabilities: legacyCaps(capabilities),
    });
    if (v?.sessionId) this.sessionId = v.sessionId;
    this.capabilities = (v?.capabilities as Record<string, unknown>) ?? v ?? {};
    if (!this.sessionId) throw new WebDriverError('Driver did not return a session id', 500);
    return this.sessionId;
  }

  async deleteSession(): Promise<void> {
    if (!this.sessionId) return;
    try { await this.request('DELETE', this.s()); } finally { this.sessionId = undefined; }
  }

  async setImplicitWait(ms: number) {
    await this.request('POST', this.s('/timeouts'), { implicit: ms }).catch(() => this.request('POST', this.s('/timeouts/implicit_wait'), { ms }).catch(() => {}));
  }

  // ---------------------------------------------------------------- elements

  async findElements(using: Using, value: string, from?: string): Promise<string[]> {
    const path = from ? this.s(`/element/${from}/elements`) : this.s('/elements');
    try {
      const v = await this.request<unknown[]>('POST', path, { using, value });
      return (v ?? []).map(elementId).filter((x): x is string => !!x);
    } catch (e) {
      if (e instanceof WebDriverError && e.noSuchElement) return [];
      throw e;
    }
  }

  async findElement(using: Using, value: string): Promise<string | undefined> {
    return (await this.findElements(using, value))[0];
  }

  click(id: string) { return this.request('POST', this.s(`/element/${id}/click`), {}); }
  clear(id: string) { return this.request('POST', this.s(`/element/${id}/clear`), {}); }

  async sendKeys(id: string, text: string) {
    // `text` is W3C; `value` (array of characters) is what WinAppDriver reads.
    await this.request('POST', this.s(`/element/${id}/value`), { text, value: [...text] });
  }

  async getText(id: string): Promise<string> { return String((await this.request('GET', this.s(`/element/${id}/text`))) ?? ''); }
  async getAttribute(id: string, name: string): Promise<string | null> {
    const v = await this.request('GET', this.s(`/element/${id}/attribute/${encodeURIComponent(name)}`)).catch((e) => {
      if (e instanceof WebDriverError && e.status < 500) return null;
      throw e;
    });
    return v === null || v === undefined ? null : String(v);
  }
  /** UIA control type of an element ("Edit"); WinAppDriver answers "ControlType.Edit". */
  async getTagName(id: string): Promise<string> {
    return String((await this.request('GET', this.s(`/element/${id}/name`))) ?? '').replace(/^ControlType\./, '');
  }
  async isDisplayed(id: string): Promise<boolean> { return toBool(await this.request('GET', this.s(`/element/${id}/displayed`))); }
  async isEnabled(id: string): Promise<boolean> { return toBool(await this.request('GET', this.s(`/element/${id}/enabled`))); }
  async isSelected(id: string): Promise<boolean> { return toBool(await this.request('GET', this.s(`/element/${id}/selected`))); }
  async getRect(id: string): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
    return this.request<{ x: number; y: number; width: number; height: number }>('GET', this.s(`/element/${id}/rect`)).catch(() => undefined);
  }

  // ---------------------------------------------------------------- input

  performActions(actions: unknown[]) { return this.request('POST', this.s('/actions'), { actions }); }
  releaseActions() { return this.request('DELETE', this.s('/actions')).catch(() => {}); }

  /** Double click / right click on an element: W3C actions, else the JSON Wire mouse commands WinAppDriver has. */
  async pointer(id: string, kind: 'double' | 'right' | 'hover') {
    const origin = { [W3C_ELEMENT]: id, ELEMENT: id };
    const down = kind === 'right' ? 2 : 0;
    const steps: unknown[] = [{ type: 'pointerMove', duration: 0, origin, x: 0, y: 0 }];
    if (kind === 'double') steps.push(...[0, 1].flatMap(() => [{ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]));
    if (kind === 'right') steps.push({ type: 'pointerDown', button: down }, { type: 'pointerUp', button: down });
    try {
      await this.performActions([{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: steps }]);
      await this.releaseActions();
    } catch (e) {
      if (!(e instanceof WebDriverError) || !(e.unsupported || e.status === 404 || e.status === 400)) throw e;
      await this.request('POST', this.s('/moveto'), { element: id });
      if (kind === 'double') await this.request('POST', this.s('/doubleclick'), {});
      else if (kind === 'right') await this.request('POST', this.s('/click'), { button: 2 });
    }
  }

  /** Drag one element onto another. */
  async dragTo(from: string, to: string) {
    const o = (id: string) => ({ [W3C_ELEMENT]: id, ELEMENT: id });
    try {
      await this.performActions([{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
        { type: 'pointerMove', duration: 0, origin: o(from), x: 0, y: 0 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 200 },
        { type: 'pointerMove', duration: 500, origin: o(to), x: 0, y: 0 },
        { type: 'pointerUp', button: 0 },
      ] }]);
      await this.releaseActions();
    } catch (e) {
      if (!(e instanceof WebDriverError) || !(e.unsupported || e.status === 404 || e.status === 400)) throw e;
      await this.request('POST', this.s('/moveto'), { element: from });
      await this.request('POST', this.s('/buttondown'), { button: 0 });
      await this.request('POST', this.s('/moveto'), { element: to });
      await this.request('POST', this.s('/buttonup'), { button: 0 });
    }
  }

  /** Keys to the focused element (W3C key actions, else JSON Wire /keys). */
  async keys(text: string) {
    const actions: unknown[] = [];
    for (const ch of text) actions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
    try {
      await this.performActions([{ type: 'key', id: 'keyboard', actions }]);
      await this.releaseActions();
    } catch (e) {
      if (!(e instanceof WebDriverError) || !(e.unsupported || e.status === 404 || e.status === 400)) throw e;
      await this.request('POST', this.s('/keys'), { value: [...text] });
    }
  }

  // ---------------------------------------------------------------- windows & page

  async title(): Promise<string> { return String((await this.request('GET', this.s('/title'))) ?? ''); }
  async pageSource(): Promise<string> { return String((await this.request('GET', this.s('/source'))) ?? ''); }
  async screenshot(): Promise<Buffer> { return Buffer.from(String(await this.request('GET', this.s('/screenshot'))), 'base64'); }
  async windowHandles(): Promise<string[]> {
    return (await this.request<string[]>('GET', this.s('/window/handles')).catch(() => this.request<string[]>('GET', this.s('/window_handles')))) ?? [];
  }
  async switchToWindow(handle: string) { await this.request('POST', this.s('/window'), { handle, name: handle }); }
  async closeWindow() { await this.request('DELETE', this.s('/window')).catch(() => {}); }
}

export function elementId(v: unknown): string | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  return (o[W3C_ELEMENT] ?? o.ELEMENT) as string | undefined;
}

function toBool(v: unknown) { return v === true || v === 'true' || v === 'True'; }

/** Unprefixed W3C names stay; vendor caps get the appium: prefix Appium expects. */
const W3C_STANDARD = new Set(['platformName', 'browserName', 'browserVersion', 'acceptInsecureCerts', 'pageLoadStrategy', 'proxy', 'timeouts', 'unhandledPromptBehavior']);
export function w3cCaps(caps: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(caps)) {
    if (k.startsWith('healwright:')) continue;
    out[W3C_STANDARD.has(k) || k.includes(':') ? k : `appium:${k}`] = v;
  }
  return out;
}
/** WinAppDriver reads plain names (app, appArguments, appTopLevelWindow…). */
export function legacyCaps(caps: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(caps)) {
    if (k.startsWith('healwright:')) continue;
    out[k.startsWith('appium:') ? k.slice(7) : k] = v;
  }
  return out;
}
