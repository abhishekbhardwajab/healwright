/**
 * What the Windows desktop drivers (WinAppDriver, Appium's Windows driver,
 * NovaWindows) need on top of the shared WebDriver client: WinAppDriver still
 * speaks parts of the older JSON Wire protocol, so the session is asked for in
 * both forms and some commands fall back to their JSON Wire version.
 */
import { WebDriverClient, WebDriverError, elementRef, type WebDriverOptions } from '../webdriver/client.js';

/** "using" values the Windows drivers understand. */
export type Using = 'accessibility id' | 'name' | 'class name' | 'xpath' | 'tag name' | 'id';

export class WindowsDriverClient extends WebDriverClient {
  constructor(serverUrl: string, opts: WebDriverOptions = {}) {
    super(serverUrl, { label: 'Windows driver', hint: ' Is WinAppDriver or Appium running?', timeoutMs: 60_000, sessionTimeoutMs: 60_000, ...opts });
  }

  /** W3C form for Appium; desiredCapabilities for WinAppDriver (it ignores the W3C block). */
  protected override sessionBody(capabilities: Record<string, unknown>) {
    return { capabilities: { alwaysMatch: w3cCaps(capabilities) }, desiredCapabilities: legacyCaps(capabilities) };
  }

  /** Runs the W3C command, or its JSON Wire form when the driver does not have it. */
  private async orWire<T>(w3c: () => Promise<T>, wire: () => Promise<T>): Promise<T> {
    try { return await w3c(); } catch (e) {
      if (!(e instanceof WebDriverError) || !(e.unsupported || e.status === 404 || e.status === 400)) throw e;
      return wire();
    }
  }

  async setImplicitWait(ms: number) {
    await this.call('POST', this.s('/timeouts'), { implicit: ms }).catch(() => this.call('POST', this.s('/timeouts/implicit_wait'), { ms }).catch(() => {}));
  }

  override async findElements(using: Using, value: string, from?: string): Promise<string[]> {
    try { return await super.findElements(using, value, from); } catch (e) {
      if (e instanceof WebDriverError && e.noSuchElement) return [];
      throw e;
    }
  }

  override async text(id: string) { return String((await super.text(id)) ?? ''); }
  override async title() { return String((await super.title()) ?? ''); }

  /** An attribute the control does not have is null, not an error. */
  override async attribute(id: string, name: string): Promise<string | null> {
    const v: unknown = await super.attribute(id, name).catch((e) => {
      if (e instanceof WebDriverError && e.status > 0 && e.status < 500) return null;
      throw e;
    });
    return v === null || v === undefined ? null : String(v);
  }

  /** Control type; WinAppDriver answers "ControlType.Edit" or the plain type. */
  async tagName(id: string): Promise<string> {
    return String((await this.call('GET', this.s(`/element/${id}/name`))) ?? '').replace(/^ControlType\./, '');
  }

  override async displayed(id: string) { return toBool(await super.displayed(id)); }
  override async enabled(id: string) { return toBool(await super.enabled(id)); }
  override async selected(id: string) { return toBool(await super.selected(id)); }

  /** Double click, right click or hover on an element. */
  async pointer(id: string, kind: 'double' | 'right' | 'hover') {
    const button = kind === 'right' ? 2 : 0;
    const press = [{ type: 'pointerDown', button }, { type: 'pointerUp', button }];
    const presses = kind === 'double' ? [...press, ...press] : kind === 'right' ? press : [];
    await this.orWire(() => this.mouse([{ type: 'pointerMove', duration: 0, origin: ref(id), x: 0, y: 0 }, ...presses]), async () => {
      await this.call('POST', this.s('/moveto'), { element: id });
      if (kind === 'double') await this.call('POST', this.s('/doubleclick'), {});
      else if (kind === 'right') await this.call('POST', this.s('/click'), { button: 2 });
    });
  }

  /** Drag one element onto another. */
  async dragTo(from: string, to: string) {
    await this.orWire(() => this.mouse([
      { type: 'pointerMove', duration: 0, origin: ref(from), x: 0, y: 0 },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: 200 },
      { type: 'pointerMove', duration: 500, origin: ref(to), x: 0, y: 0 },
      { type: 'pointerUp', button: 0 },
    ]), async () => {
      await this.call('POST', this.s('/moveto'), { element: from });
      await this.call('POST', this.s('/buttondown'), { button: 0 });
      await this.call('POST', this.s('/moveto'), { element: to });
      await this.call('POST', this.s('/buttonup'), { button: 0 });
    });
  }

  private mouse(actions: unknown[]) {
    return this.performActions([{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }]);
  }

  /** Keys to the focused element. */
  override async keys(text: string) {
    await this.orWire(() => super.keys(text), async () => { await this.call('POST', this.s('/keys'), { value: [...text] }); });
  }

  override async windowHandles(): Promise<string[]> {
    return (await super.windowHandles().catch(() => this.call<string[]>('GET', this.s('/window_handles')))) ?? [];
  }
  override switchWindow(handle: string) { return this.call('POST', this.s('/window'), { handle, name: handle }); }
  /** Closing the last window can end the session under the driver: that is fine. */
  override async closeWindow(): Promise<string[]> { return (await super.closeWindow().catch(() => [])) ?? []; }
}

/** Element reference with both the W3C key and the JSON Wire one. */
const ref = (id: string) => ({ ...elementRef(id), ELEMENT: id });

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
