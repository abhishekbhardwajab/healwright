import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  assertKnownCheck, type Action, type ElementTarget, type ExecutionOptions, type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import { WebDriverClient, WebDriverError, elementRef } from '../webdriver/client.js';
import { swipeEnd } from '../mobile/touch.js';
import { toWebDriverLocator, framePathLocators, type WdLocator } from '../codegen/webdriver-locators.js';
import { assertNavigable } from '../net/navigation.js';
import { browserFamily, resolveWebDriverUrl, webDriverCapabilities } from './webdriverTarget.js';
import { checkIdentity, LIVE_ELEMENT_SOURCE, type LiveElement } from './identity.js';
import { BaseReplayEngine, UnsupportedStep, safeUrl, sleep, type BaseReplayDeps, type Field, type Look } from './BaseReplayEngine.js';
import { runMcpStep } from '../mcp/step.js';
import type { McpStepRunner } from '../mcp/service.js';

export interface WebDriverReplayDeps extends BaseReplayDeps {
  /** Servers this run may use (with credentials); the run's `webdriver.url` picks one. */
  webdriverUrls: string[];
  /** Tests inject a client. */
  driver?: (serverUrl: string) => WebDriverClient;
  /** Upload steps may only send files under these folders (the studio's uploads). */
  fileRoots?: string[];
  /** Company MCP servers for MCP tool steps. */
  mcp?: McpStepRunner;
}

/** Playwright key names -> WebDriver key codepoints. */
const KEYS: Record<string, string> = {
  Cancel: '', Help: '', Backspace: '', Tab: '', Clear: '', Enter: '',
  Shift: '', Control: '', Alt: '', Pause: '', Escape: '', Space: ' ', ' ': ' ',
  PageUp: '', PageDown: '', End: '', Home: '', ArrowLeft: '', ArrowUp: '',
  ArrowRight: '', ArrowDown: '', Insert: '', Delete: '', Meta: '', Command: '',
  ControlOrMeta: process.platform === 'darwin' ? '' : '',
  F1: '', F2: '', F3: '', F4: '', F5: '', F6: '',
  F7: '', F8: '', F9: '', F10: '', F11: '', F12: '',
};
const keyCode = (k: string) => KEYS[k] ?? (k.length === 1 ? k : undefined);

/** Errors worth waiting out inside one attempt (the element is not ready yet, or was re-rendered). */
const TRANSIENT = new Set(['element not interactable', 'element click intercepted', 'stale element reference', 'invalid element state', 'no such element']);

/** Inputs whose value cannot be typed key by key in every browser. */
const SET_BY_SCRIPT = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);

const SCRIPTS = {
  /** Deep CSS query through open shadow roots. */
  deepQuery: `const [css, root] = arguments; const out = []; const walk = (r) => { for (const e of r.querySelectorAll(css)) out.push(e); for (const e of r.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot); }; walk(root || document); return out;`,
  setValue: `const [el, v] = arguments; const proto = Object.getPrototypeOf(el); const d = Object.getOwnPropertyDescriptor(proto, 'value'); if (d && d.set) d.set.call(el, v); else el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));`,
  select: `const [el, wanted] = arguments; if (!el.options) return 'not a <select>'; let hit = 0; for (const o of el.options) { const on = wanted.includes(o.value) || wanted.includes(o.label) || wanted.includes(o.textContent.trim()); if (el.multiple) o.selected = on; else if (on && !hit) o.selected = true; if (on) hit++; } if (!hit) return 'no option matches ' + JSON.stringify(wanted); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return '';`,
  liveElement: `return (${LIVE_ELEMENT_SOURCE})(arguments[0]);`,
  textContent: `return (arguments[0].textContent || '').replace(/\\s+/g, ' ').trim();`,
  center: `const r = arguments[0].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`,
  scrollIntoView: `arguments[0].scrollIntoView({ block: 'center', inline: 'center' });`,
  focus: `arguments[0].focus();`,
  readyState: `return document.readyState;`,
  checked: `const e = arguments[0]; return e.checked === true || e.getAttribute('aria-checked') === 'true';`,
};

/**
 * Replays a recorded web test over W3C WebDriver: on healwright's grid, a
 * Selenium Grid, a device cloud or a bare chromedriver / geckodriver /
 * safaridriver. The run itself is in BaseReplayEngine, shared with the other
 * engines.
 *
 * Recorded locators are translated to CSS / XPath (src/codegen/webdriver-
 * locators.ts, the same translation the Selenium exports use); every recorded
 * candidate is tried in order, so a broken primary heals onto a fallback.
 * Frames, tabs and popups, prompts and shared steps are supported. Visual
 * snapshots, API steps, network rules, device emulation and accessibility
 * scans need the Playwright engine.
 */
export class WebDriverReplayEngine extends BaseReplayEngine<string, WebDriverReplayDeps> {
  private wd?: WebDriverClient;
  /** Tab alias -> window handle. */
  private windows = new Map<string, string>();
  private currentAlias = 'page';
  private inFrame = false;

  constructor(test: TestCase, options: ExecutionOptions, deps: WebDriverReplayDeps) {
    // Recovery steps that need Playwright (close popups, reload…) are skipped here; rules, retries, continue and fail all apply.
    super(test, options, deps, { platform: 'native', execution: { browser: browserFamily(options.webdriver?.browserName), engine: 'webdriver' } });
  }

  protected override get defaults() { return { settle: 'load' as const }; }

  protected async open(first: Action | undefined) {
    const ex = this.execution;
    const url = resolveWebDriverUrl(this.options.webdriver?.url, this.deps.webdriverUrls);
    const wd = this.wd = this.deps.driver ? this.deps.driver(url) : new WebDriverClient(url, { label: 'WebDriver server', hint: ' Is the grid or driver running?', sessionTimeoutMs: 600_000 });
    this.warnUnsupported();
    const caps = webDriverCapabilities(this.test, this.options.webdriver, this.options);
    this.log('info', `Starting a ${caps.browserName}${caps.browserVersion ? ` ${caps.browserVersion}` : ''} session on ${wd.displayUrl}`);
    await wd.newSession(caps);
    const c = wd.capabilities;
    ex.browserVersion = String(c.browserVersion ?? c.version ?? '') || undefined;
    ex.device = [`WebDriver: ${c.browserName ?? caps.browserName}`, ex.browserVersion, c.platformName].filter(Boolean).join(' ');
    this.log('info', `Session started (${ex.device})`);
    this.windows.set('page', await wd.windowHandle());
    if (this.test.viewport && this.options.headless !== true) {
      // Window size, not viewport: close enough for layouts, and grids may refuse it.
      await wd.setWindowRect({ width: this.test.viewport.width, height: this.test.viewport.height + 100 }).catch(() => {});
    }
    if (first && first.type !== 'navigate' && (this.options.fromStep !== undefined || this.options.onlyStep !== undefined) && first.metadata.url) {
      this.log('info', `Opening ${first.metadata.url} to start from step ${this.test.actions.indexOf(first) + 1}`);
      assertNavigable(first.metadata.url);
      await wd.openUrl(first.metadata.url);
    }
  }

  protected async close() { await this.wd?.deleteSession(); }

  protected async capture(_a: Action, file: string) {
    if (!this.wd?.sessionId) return undefined;
    writeFileSync(`${file}.png`, Buffer.from(await this.wd.screenshot(), 'base64'));
    return 'png';
  }

  /** Test settings this engine cannot honour: said once, up front. */
  private warnUnsupported() {
    if (this.test.device || this.options.device) this.log('warn', 'Device emulation is not applied over WebDriver; ask the grid for a mobile browser in the capabilities instead');
    if (this.test.network?.length || this.options.network?.length) this.log('warn', 'Network rules (mocks, blocks) are not applied over WebDriver; run on the Playwright engine for them');
    if (this.options.accessibility && this.options.accessibility.mode !== 'off') this.log('warn', 'Accessibility checks run on the Playwright engine only; skipped');
  }

  // --------------------------------------------------------- tabs, frames

  /** Puts the session on the tab the step was recorded in (new tabs are matched to aliases as they appear). */
  private async useTab(alias: string, timeout: number) {
    const wd = this.wd!;
    let handle = this.windows.get(alias);
    if (!handle) handle = await this.adoptNewWindow(alias, timeout);
    if (alias !== this.currentAlias || this.inFrame) {
      await wd.switchWindow(handle);
      this.currentAlias = alias;
      this.inFrame = false;
    }
  }

  private async adoptNewWindow(alias: string, timeout: number): Promise<string> {
    const wd = this.wd!;
    const known = new Set(this.windows.values());
    let found: string | undefined;
    await this.poll(timeout, async () => { found = (await wd.windowHandles()).find((h) => !known.has(h)); return !!found; }, () => `Tab "${alias}" did not open`);
    this.windows.set(alias, found!);
    return found!;
  }

  private async topFrame() {
    if (!this.inFrame) return;
    await this.wd!.switchFrame(null);
    this.inFrame = false;
  }

  /** Switches into the target's iframe chain, from the top document. */
  private async enterFrames(t: ElementTarget) {
    await this.topFrame();
    const hops = framePathLocators(t);
    for (let i = 0; i < hops.length; i++) {
      const loc = hops[i];
      if (!loc) throw new UnsupportedStep(`Frame ${i + 1} of the path to ${t.accessibleName ?? t.tagName} has no locator WebDriver can use`);
      const found = await this.find(loc, t);
      const el = found[loc.index ?? 0];
      if (!el) throw new WebDriverError(404, 'no such element', `Frame ${i + 1} not found (${loc.value})`);
      await this.wd!.switchFrame(el);
      this.inFrame = true;
    }
  }

  // -------------------------------------------------------------- locate

  private async find(loc: WdLocator, t: ElementTarget): Promise<string[]> {
    const wd = this.wd!;
    let found = await wd.findElements(loc.using, loc.value);
    if (!found.length && t.inShadowDom && loc.using === 'css selector') {
      const list = await wd.execute<Array<Record<string, string>>>(SCRIPTS.deepQuery, [loc.value, null]);
      found = (list ?? []).map((e) => Object.values(e)[0]).filter(Boolean);
    }
    return found;
  }

  /** The recorded locators as CSS / XPath, looked up inside the target's frame. */
  protected async looks(t: ElementTarget, primaryOnly: boolean): Promise<Array<Look<string>>> {
    const locs = t.selectors.map((sel) => ({ sel, loc: toWebDriverLocator(sel) }));
    if (!locs.some((l) => l.loc)) throw new UnsupportedStep(`None of the recorded locators of ${t.accessibleName ?? t.tagName} can be expressed as CSS or XPath`);
    await this.enterFrames(t);
    return (primaryOnly ? locs.slice(0, 1) : locs).map(({ sel, loc }, idx) => ({
      sel, idx,
      find: async () => {
        if (!loc) return { count: 0, note: 'no CSS/XPath form' };
        let els: string[];
        try { els = await this.find(loc, t); } catch (e) {
          if (e instanceof WebDriverError && e.error === 'invalid selector') return { count: 0, note: 'invalid' };
          throw e;
        }
        return { count: els.length, one: loc.index !== undefined ? els[loc.index] : els.length === 1 ? els[0] : undefined, nth: (i: number) => els[i] };
      },
    }));
  }

  /** A frame that is not there yet is like an element that is not there yet. */
  protected override waitsOut(e: unknown) {
    return e instanceof WebDriverError && (TRANSIENT.has(e.error) || e.error === 'no such frame');
  }

  protected async identity(t: ElementTarget, sel: SelectorCandidate, el: string) {
    return checkIdentity(t, sel, await this.wd!.execute<LiveElement>(SCRIPTS.liveElement, [elementRef(el)]));
  }

  /**
   * Resolves the element and runs `fn` on it, waiting out "not interactable",
   * "click intercepted" and re-renders (stale element) until the timeout,
   * the way Playwright's actionability checks do.
   */
  private async act<T>(t: ElementTarget, step: StepResult, timeout: number, a: Action, fn: (el: string) => Promise<T>, field: Field = 'target'): Promise<T> {
    const deadline = Date.now() + timeout;
    let delay = 100;
    while (true) {
      const el = await this.locate(t, step, Math.max(500, deadline - Date.now()), undefined, a, field);
      try { return await fn(el); } catch (e) {
        if (!(e instanceof WebDriverError) || !TRANSIENT.has(e.error) || Date.now() > deadline || this.stopped) throw e;
        if (e.error === 'element not interactable') await this.wd!.execute(SCRIPTS.scrollIntoView, [elementRef(el)]).catch(() => {});
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }

  // --------------------------------------------------------------- input

  private pointer(actions: unknown[], pointerType: 'mouse' | 'touch' = 'mouse') {
    return { type: 'pointer', id: pointerType === 'touch' ? 'finger1' : 'mouse', parameters: { pointerType }, actions };
  }

  private async click(el: string, opts: { button?: number; count?: number; modifiers?: string[] } = {}) {
    const wd = this.wd!;
    const mods = (opts.modifiers ?? []).map((m) => keyCode(m === 'Meta' ? 'Meta' : m)!).filter(Boolean);
    if (!opts.button && (opts.count ?? 1) === 1 && !mods.length) { await wd.click(el); return; }
    await wd.execute(SCRIPTS.scrollIntoView, [elementRef(el)]).catch(() => {});
    const button = opts.button ?? 0;
    const clicks = Array.from({ length: opts.count ?? 1 }, () => [{ type: 'pointerDown', button }, { type: 'pointerUp', button }]).flat();
    const moves = [{ type: 'pointerMove', origin: elementRef(el), x: 0, y: 0, duration: 0 }, ...clicks];
    const pause = { type: 'pause', duration: 0 };
    const sources: unknown[] = [this.pointer([...mods.map(() => pause), ...moves, ...mods.map(() => pause)])];
    if (mods.length) {
      sources.push({ type: 'key', id: 'keyboard', actions: [...mods.map((m) => ({ type: 'keyDown', value: m })), ...moves.map(() => pause), ...mods.reverse().map((m) => ({ type: 'keyUp', value: m }))] });
    }
    await wd.performActions(sources);
  }

  /** Playwright key syntax ("Enter", "Control+A", "Shift+ArrowDown") as W3C key actions. */
  private async press(key: string) {
    const parts = key.split('+').filter(Boolean);
    const codes = parts.map((p) => keyCode(p));
    const bad = parts.find((_, i) => codes[i] === undefined);
    if (bad) throw new UnsupportedStep(`Key "${bad}" has no WebDriver equivalent`);
    const down = codes.map((value) => ({ type: 'keyDown', value }));
    const up = [...codes].reverse().map((value) => ({ type: 'keyUp', value }));
    await this.wd!.performActions([{ type: 'key', id: 'keyboard', actions: [...down, ...up] }]);
  }

  private async center(el: string): Promise<{ x: number; y: number }> {
    return this.wd!.execute<{ x: number; y: number }>(SCRIPTS.center, [elementRef(el)]);
  }

  // ------------------------------------------------------------- prompts

  private async answerPrompt(a: Action, timeout: number) {
    const d = a.signals?.dialog;
    if (!d) return;
    const wd = this.wd!;
    await this.poll(Math.min(timeout, 3000), async () => { await wd.alertText(); return true; }, () => 'expected dialog did not open')
      .then(async () => {
        if (d.response === 'accept') {
          if (d.promptText !== undefined) await wd.sendAlertText(this.value(d.promptText)).catch(() => {});
          await wd.acceptAlert();
        } else await wd.dismissAlert();
      })
      .catch(() => {});
  }

  /** A prompt nobody expected blocks every later command: dismiss it, as the Playwright engine does. */
  protected override async attemptFailed(step: StepResult) {
    if (!this.wd?.sessionId) return;
    try {
      const text = await this.wd.alertText();
      await this.wd.dismissAlert();
      step.logs?.push(`dismissed dialog: ${this.mask(String(text).slice(0, 120))}`);
    } catch { /* none open */ }
  }

  // ------------------------------------------------------------- perform

  protected async perform(a: Action, step: StepResult) {
    const wd = this.wd!;
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    const act = <T>(t: ElementTarget, fn: (el: string) => Promise<T>) => this.act(t, step, timeout, a, fn);
    // MCP tool steps need no browser.
    if (a.type === 'mcp') {
      const fill = (v: string) => this.value(v.replace(/\$\{secret\.(\w+)\}/g, (_m, n: string) => this.secret(n)));
      await runMcpStep(a, { runner: this.deps.mcp, fill, mask: (v) => this.mask(v), vars: this.runVars, timeoutMs: timeout, step, log: (l) => step.logs?.push(l) });
      return;
    }
    if (a.type !== 'closeTab') await this.useTab(a.pageAlias || 'page', timeout);
    else if (!this.windows.has(a.pageAlias)) throw new Error(`Tab "${a.pageAlias}" is not open`);
    const knownWindows = a.signals?.popup ? new Set(await wd.windowHandles()) : undefined;
    if (!a.target && a.type !== 'assert' && a.type !== 'wait') await this.topFrame();

    switch (a.type) {
      case 'navigate': { const url = this.value(a.url); assertNavigable(url); await wd.openUrl(url); break; }
      case 'goBack': await wd.back(); break;
      case 'goForward': await wd.forward(); break;
      case 'reload': await wd.refresh(); break;
      case 'click': case 'tap': await act(a.target, (el) => this.click(el, { modifiers: a.type === 'click' ? a.modifiers : undefined })); break;
      case 'dblclick': await act(a.target, (el) => this.click(el, { count: 2 })); break;
      case 'rightClick': await act(a.target, (el) => this.click(el, { button: 2 })); break;
      case 'hover': await act(a.target, async (el) => {
        await wd.execute(SCRIPTS.scrollIntoView, [elementRef(el)]).catch(() => {});
        await wd.performActions([this.pointer([{ type: 'pointerMove', origin: elementRef(el), x: 0, y: 0, duration: 0 }])]);
      }); break;
      case 'fill': {
        const v = this.value(a.secretVariable ? this.secret(a.secretVariable) : a.value);
        await act(a.target, async (el) => {
          const type = String(await wd.property(el, 'type').catch(() => '') ?? '').toLowerCase();
          if (SET_BY_SCRIPT.has(type)) { await wd.execute(SCRIPTS.setValue, [elementRef(el), v]); return; }
          await wd.clear(el).catch(() => {});
          if (v) await wd.sendKeys(el, v);
        });
        break;
      }
      case 'clear': await act(a.target, (el) => wd.clear(el)); break;
      case 'press':
        if (a.target) await act(a.target, async (el) => { await wd.execute(SCRIPTS.focus, [elementRef(el)]); });
        await this.press(a.key);
        break;
      case 'select': {
        const wanted = [...a.values, ...(a.labels ?? [])].map((v) => this.value(v));
        await act(a.target, async (el) => {
          const err = await wd.execute<string>(SCRIPTS.select, [elementRef(el), wanted]);
          if (err) throw new Error(`Select: ${err}`);
        });
        break;
      }
      case 'check': case 'uncheck': {
        const want = a.type === 'check';
        await act(a.target, async (el) => {
          if ((await wd.execute<boolean>(SCRIPTS.checked, [elementRef(el)])) !== want) await wd.click(el);
          if ((await wd.execute<boolean>(SCRIPTS.checked, [elementRef(el)])) !== want) throw new Error(`Clicking did not ${a.type} the element`);
        });
        break;
      }
      case 'setInputFiles': {
        if (!a.filePaths?.length) throw new UnsupportedStep(`No server-side file stored for ${a.files.join(', ')}; re-attach the file in the step editor.`);
        if (this.deps.fileRoots) {
          const roots = this.deps.fileRoots.map((r) => path.resolve(r) + path.sep);
          const outside = a.filePaths.find((f) => !roots.some((r) => path.resolve(f).startsWith(r)));
          if (outside) throw new UnsupportedStep(`Upload file ${path.basename(outside)} is outside the studio's uploads folder; re-attach the file in the step editor.`);
        }
        // Paths on this machine: works when the browser runs here (a local grid node or driver).
        await act(a.target, (el) => wd.sendKeys(el, a.filePaths!.map((f) => path.resolve(f)).join('\n')));
        break;
      }
      case 'scroll':
        if (a.target) await act(a.target, (el) => wd.execute('arguments[0].scrollTo(arguments[1], arguments[2]);', [elementRef(el), a.x, a.y]));
        else await wd.execute('window.scrollTo(arguments[0], arguments[1]);', [a.x, a.y]);
        break;
      case 'dragTo': {
        const src = await this.locate(a.target, step, timeout, undefined, a);
        const dst = await this.locate(a.destination, step, timeout, undefined, a, 'destination');
        await wd.execute(SCRIPTS.scrollIntoView, [elementRef(src)]).catch(() => {});
        await wd.performActions([this.pointer([
          { type: 'pointerMove', origin: elementRef(src), x: 0, y: 0, duration: 0 }, { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 100 }, { type: 'pointerMove', origin: elementRef(dst), x: 0, y: 0, duration: 250 },
          { type: 'pointerUp', button: 0 },
        ])]);
        break;
      }
      case 'swipe': {
        const from = a.target ? await act(a.target, (el) => this.center(el)) : await wd.execute<{ x: number; y: number }>('return { x: innerWidth / 2, y: innerHeight / 2 };');
        const to = swipeEnd(from, a.direction, a.distance);
        const r = (p: { x: number; y: number }) => ({ x: Math.max(0, Math.round(p.x)), y: Math.max(0, Math.round(p.y)) });
        await wd.performActions([this.pointer([
          { type: 'pointerMove', origin: 'viewport', ...r(from), duration: 0 }, { type: 'pointerDown', button: 0 },
          { type: 'pointerMove', origin: 'viewport', ...r(to), duration: a.durationMs ?? 300 }, { type: 'pointerUp', button: 0 },
        ], 'touch')]);
        break;
      }
      case 'wait': await this.wait(a, step, timeout); break;
      case 'assert': await this.assert(a, step, timeout); break;
      case 'switchTab': break; // useTab above already moved there
      case 'closeTab': {
        await wd.switchWindow(this.windows.get(a.pageAlias)!);
        const left = await wd.closeWindow();
        this.windows.delete(a.pageAlias);
        const next = [...this.windows.entries()].find(([, h]) => left.includes(h));
        if (next) { await wd.switchWindow(next[1]); this.currentAlias = next[0]; } else this.currentAlias = '';
        this.inFrame = false;
        break;
      }
      case 'useFlow': throw new Error('Shared steps run through runFlow');
      case 'api': throw new UnsupportedStep('API steps run on the Playwright engine only (they share the browser\'s cookies)');
      case 'snapshot': throw new UnsupportedStep('Visual snapshots run on the Playwright engine only (baselines are per Playwright browser)');
      default: throw new UnsupportedStep(`"${(a as Action).type}" steps are not available over WebDriver`);
    }

    await this.answerPrompt(a, timeout);
    if (a.signals?.popup && knownWindows) {
      const alias = a.signals.popup;
      await this.poll(timeout, async () => {
        const h = (await wd.windowHandles()).find((x) => !knownWindows.has(x));
        if (h) this.windows.set(alias, h);
        return !!h;
      }, () => `Expected tab "${alias}" did not open`);
      this.log('info', `Popup opened as ${alias}`);
    }
    if (a.signals?.navigation && a.type !== 'navigate') {
      const want = safeUrl(a.signals.navigation.url);
      if (want) {
        await this.poll(timeout, async () => safeUrl(await wd.url())?.pathname === want.pathname, () => '')
          .catch(() => step.logs?.push(`expected navigation to ${want.pathname} did not happen`));
      }
    }
    if (this.o.settle !== 'none' && (a.signals?.navigation || ['navigate', 'goBack', 'goForward', 'reload'].includes(a.type))) {
      await this.topFrame();
      await this.poll(timeout, async () => {
        const s = await wd.execute<string>(SCRIPTS.readyState);
        return this.o.settle === 'domcontentloaded' ? s !== 'loading' : s === 'complete';
      }, () => '').catch(() => {});
    }
  }

  private async wait(a: Extract<Action, { type: 'wait' }>, step: StepResult, timeout: number) {
    const wd = this.wd!;
    switch (a.wait) {
      case 'timeout': await sleep(a.ms ?? 1000); return;
      case 'loadState':
        await this.topFrame();
        await this.poll(timeout, async () => (await wd.execute<string>(SCRIPTS.readyState)) === 'complete', () => 'Page did not finish loading');
        if (a.loadState === 'networkidle') await sleep(500);
        return;
      case 'url': {
        const re = new RegExp(a.urlPattern ?? '.*');
        await this.poll(timeout, async () => re.test(await wd.url()), () => `URL did not match ${a.urlPattern}`);
        return;
      }
      case 'elementVisible': case 'elementHidden':
        if (!a.target) throw new UnsupportedStep('Wait has no target element');
        step.usedSelector = a.target.selectors[0];
        await this.poll(timeout, async () => (await this.shown(a.target!)) === (a.wait === 'elementVisible'), () => `Element ${a.target!.accessibleName ?? a.target!.tagName} did not become ${a.wait === 'elementVisible' ? 'visible' : 'hidden'}`);
    }
  }

  /** Elements of the primary locator (in their frame); [] when the frame is gone. */
  private async primaryMatches(t: ElementTarget): Promise<string[]> {
    const loc = toWebDriverLocator(t.selectors[0]) ?? t.selectors.map(toWebDriverLocator).find(Boolean);
    if (!loc) throw new UnsupportedStep(`None of the recorded locators of ${t.accessibleName ?? t.tagName} can be expressed as CSS or XPath`);
    try { await this.enterFrames(t); } catch (e) { if (e instanceof UnsupportedStep) throw e; return []; }
    const found = await this.find(loc, t);
    return loc.index !== undefined ? (found[loc.index] ? [found[loc.index]] : []) : found;
  }

  private async shown(t: ElementTarget): Promise<boolean> {
    for (const el of await this.primaryMatches(t)) if (await this.wd!.displayed(el).catch(() => false)) return true;
    return false;
  }

  private async assert(a: Extract<Action, { type: 'assert' }>, step: StepResult, timeout: number) {
    const as = a.assertion;
    assertKnownCheck(as);
    const wd = this.wd!;
    const neg = !!as.negate;
    const expected = this.value(as.expected ?? '');
    const matches = (actual: string, contains = false) => (as.regex ? new RegExp(as.expected ?? '').test(actual) : contains ? actual.includes(expected) : actual === expected);
    let last = '';
    const fail = () => `Assertion ${neg ? 'not ' : ''}${as.kind}${as.expected !== undefined ? ` "${as.expected}"` : ''} failed${last ? `; actual: "${last.slice(0, 200)}"` : ''}`;
    if (as.kind === 'url' || as.kind === 'title') {
      await this.topFrame();
      return this.poll(timeout, async () => { last = as.kind === 'url' ? await wd.url() : await wd.title(); return matches(last) !== neg; }, fail);
    }
    if (!a.target) throw new UnsupportedStep('Assertion has no target element');
    const t = a.target;
    if (as.kind === 'visible' || as.kind === 'hidden') {
      step.usedSelector = t.selectors[0];
      const want = (as.kind === 'visible') !== neg;
      return this.poll(timeout, async () => (await this.shown(t)) === want, fail);
    }
    if (as.kind === 'count') {
      step.usedSelector = t.selectors[0];
      const n = Number(as.expected ?? 0);
      return this.poll(timeout, async () => { const c = (await this.primaryMatches(t)).length; last = String(c); return (c === n) !== neg; }, fail);
    }
    // Negated checks pass on a missing element too, as in Playwright.
    const el = neg ? (await this.primaryMatches(t))[0] : await this.locate(t, step, timeout, undefined, a);
    if (neg) step.usedSelector = t.selectors[0];
    if (!el) return;
    const ref = elementRef(el);
    const check = async (): Promise<boolean> => {
      switch (as.kind) {
        case 'containsText': last = await wd.execute<string>(SCRIPTS.textContent, [ref]); return matches(last, true) !== neg;
        case 'hasText': last = await wd.execute<string>(SCRIPTS.textContent, [ref]); return matches(last) !== neg;
        case 'value': last = String(await wd.property(el, 'value') ?? ''); return matches(last) !== neg;
        case 'attribute': last = String(await wd.attribute(el, as.attribute ?? '') ?? ''); return matches(last) !== neg;
        case 'enabled': return (await wd.enabled(el)) !== neg;
        case 'disabled': return !(await wd.enabled(el)) !== neg;
        case 'checked': return (await wd.execute<boolean>(SCRIPTS.checked, [ref])) !== neg;
        default: return false;
      }
    };
    await this.poll(timeout, check, fail);
  }
}
