import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  assertKnownCheck, newId, describeAction, type Action, type ElementTarget, type Execution, type ExecutionOptions, type HealProposal,
  type SelectorCandidate, type StepResult, type TestCase, type UseFlowAction,
} from '../model/actions.js';
import type { SecretVault } from '../recorder/secrets.js';
import { WebDriverClient, WebDriverError, elementRef } from '../mobile/webdriver.js';
import { swipeEnd } from '../mobile/touch.js';
import { toWebDriverLocator, framePathLocators, type WdLocator } from '../codegen/webdriver-locators.js';
import { selectorLabel } from '../selectors/locator.js';
import { assertNavigable } from '../net/navigation.js';
import { createDataContext, interpolate, type DataContext } from '../data/generators.js';
import { rowLabel } from '../data/csv.js';
import { triageExecution } from '../triage/classify.js';
import { browserFamily, resolveWebDriverUrl, webDriverCapabilities } from './webdriverTarget.js';
import { checkIdentity, healFlags, identifiesElement, LIVE_ELEMENT_SOURCE, type IdentityVerdict, type LiveElement } from './identity.js';
import { ExceptionHandler, type Counters } from '../exceptions/handler.js';
import { handleAppFailure } from '../exceptions/app.js';
import type { ExceptionPolicy } from '../exceptions/types.js';
import { runMcpStep } from '../mcp/step.js';
import type { McpStepRunner } from '../mcp/service.js';

export interface WebDriverReplayDeps {
  artifactsDir: string;
  vault?: SecretVault;
  /** Servers this run may use (with credentials); the run's `webdriver.url` picks one. */
  webdriverUrls: string[];
  /** Tests inject a client. */
  driver?: (serverUrl: string) => WebDriverClient;
  /** Upload steps may only send files under these folders (the studio's uploads). */
  fileRoots?: string[];
  env?: NodeJS.ProcessEnv;
  /** The workspace's exception rules (see src/exceptions). */
  exceptions?: ExceptionPolicy;
  /** Company MCP servers for MCP tool steps. */
  mcp?: McpStepRunner;
}

/** A step this engine cannot do: a retry would not help. */
class UnsupportedStep extends Error {}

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
 * safaridriver. Same contract as the Playwright ReplayEngine (one Execution
 * with per-step results, screenshots, fallback-locator heal proposals,
 * retries, 'update' events), so reports, run history and alerts treat both
 * alike.
 *
 * Recorded locators are translated to CSS / XPath (src/codegen/webdriver-
 * locators.ts, the same translation the Selenium exports use); every recorded
 * candidate is tried in order, so a broken primary heals onto a fallback.
 * Frames, tabs and popups, prompts and shared steps are supported. Visual
 * snapshots, API steps, network rules, device emulation and accessibility
 * scans need the Playwright engine.
 */
export class WebDriverReplayEngine extends EventEmitter {
  readonly execution: Execution;
  private stopped = false;
  private wd?: WebDriverClient;
  private data: DataContext;
  private row?: Record<string, string>;
  private runVars: Record<string, string> = {};
  /** Tab alias -> window handle. */
  private windows = new Map<string, string>();
  private currentAlias = 'page';
  private inFrame = false;

  constructor(private test: TestCase, private options: ExecutionOptions, private deps: WebDriverReplayDeps) {
    super();
    this.data = createDataContext(options.seed || undefined);
    const rowIndex = options.dataRow ?? 0;
    this.row = test.dataRows?.length ? test.dataRows[rowIndex] : undefined;
    this.execution = {
      id: newId('exec'), testId: test.id, status: 'queued', startedAt: Date.now(), options,
      steps: test.actions.map((a, i) => ({ actionId: a.id, index: i, status: 'pending' })), logs: [], healProposals: [],
      data: { seed: this.data.seed, generated: this.data.values, ...(this.row ? { row: rowIndex, rowLabel: rowLabel(this.row, rowIndex) } : {}) },
      browser: browserFamily(options.webdriver?.browserName),
      engine: 'webdriver',
    };
    // Recovery steps that need Playwright (close popups, reload…) are skipped here; rules, retries, continue and fail all apply.
    this.guard = new ExceptionHandler({ test, run: options.exceptions, workspace: deps.exceptions, builtinsOff: options.builtinHandlers === false, platform: 'native', defaultRetries: Math.max(0, options.stepRetries ?? 1) });
  }

  private guard: ExceptionHandler;
  private groupStack: UseFlowAction[] = [];

  private get o() {
    return { stepTimeoutMs: 10_000, stepRetries: 1, continueOnFailure: false, screenshots: 'every-step' as const, stepDelayMs: 0, settle: 'load' as const, ...this.options };
  }

  stop() {
    this.stopped = true;
    this.log('warn', 'Execution stopped by user');
  }

  private mask(s: string) { return this.deps.vault ? this.deps.vault.mask(s) : s; }

  private log(level: 'info' | 'warn' | 'error', message: string) {
    this.execution.logs.push({ ts: Date.now(), level, message: this.mask(message) });
    this.emit('update', this.execution);
  }

  async run(): Promise<Execution> {
    const ex = this.execution;
    const dir = path.join(this.deps.artifactsDir, ex.id);
    mkdirSync(dir, { recursive: true });
    ex.status = 'running';
    this.emit('update', ex);
    if (this.test.dataRows?.length && !this.row) {
      ex.status = 'failed';
      ex.finishedAt = Date.now();
      this.log('error', `Data row ${(this.options.dataRow ?? 0) + 1} does not exist; the test has ${this.test.dataRows.length} row(s)`);
      return ex;
    }
    if (this.row) this.log('info', `Using data ${ex.data!.rowLabel}`);
    const actions = this.test.actions;
    const indices = this.options.onlyStep !== undefined ? [this.options.onlyStep] : actions.map((_, i) => i).filter((i) => i >= (this.options.fromStep ?? 0));
    try {
      const url = resolveWebDriverUrl(this.options.webdriver?.url, this.deps.webdriverUrls);
      this.wd = this.deps.driver ? this.deps.driver(url) : new WebDriverClient(url, { label: 'WebDriver server', hint: ' Is the grid or driver running?', sessionTimeoutMs: 600_000 });
      this.warnUnsupported();
      const caps = webDriverCapabilities(this.test, this.options.webdriver, this.options);
      this.log('info', `Starting a ${caps.browserName}${caps.browserVersion ? ` ${caps.browserVersion}` : ''} session on ${this.wd.displayUrl}`);
      await this.wd.newSession(caps);
      const c = this.wd.capabilities;
      ex.browserVersion = String(c.browserVersion ?? c.version ?? '') || undefined;
      ex.device = [`WebDriver: ${c.browserName ?? caps.browserName}`, ex.browserVersion, c.platformName].filter(Boolean).join(' ');
      this.log('info', `Session started (${ex.device})`);
      this.windows.set('page', await this.wd.windowHandle());
      if (this.test.viewport && this.options.headless !== true) {
        // Window size, not viewport: close enough for layouts, and grids may refuse it.
        await this.wd.setWindowRect({ width: this.test.viewport.width, height: this.test.viewport.height + 100 }).catch(() => {});
      }
      const first = actions[indices[0]];
      if (first && first.type !== 'navigate' && (this.options.fromStep !== undefined || this.options.onlyStep !== undefined) && first.metadata.url) {
        this.log('info', `Opening ${first.metadata.url} to start from step ${indices[0] + 1}`);
        assertNavigable(first.metadata.url);
        await this.wd.openUrl(first.metadata.url);
      }
      let failed = false;
      for (let i = 0; i < actions.length; i++) {
        const step = ex.steps[i];
        const a = actions[i];
        if (!indices.includes(i) || a.disabled || this.stopped || (failed && !this.o.continueOnFailure && !a.always)) { step.status = 'skipped'; continue; }
        if (this.o.stepDelayMs > 0 && i !== indices[0]) await sleep(this.o.stepDelayMs);
        const ok = a.type === 'useFlow' ? await this.runFlow(a, step, dir, String(i + 1)) : await this.runStep(a, step, dir, String(i + 1));
        if (!ok && !a.optional) failed = true;
      }
      ex.status = this.stopped ? 'stopped' : failed ? 'failed' : 'passed';
      if (this.guard.handledCount) ex.exceptionsHandled = this.guard.handledCount;
    } catch (e) {
      ex.status = this.stopped ? 'stopped' : 'failed';
      this.log('error', `Execution error: ${(e as Error).message}`);
    } finally {
      ex.finishedAt = Date.now();
      await this.wd?.deleteSession();
      if (ex.status === 'failed') {
        try { ex.triage = triageExecution({ execution: ex, stepNames: this.test.actions.map((a) => a.name || describeAction(a)) }); } catch { /* best-effort */ }
      }
      this.log('info', `Execution ${ex.status} in ${ex.finishedAt - ex.startedAt}ms`);
    }
    return ex;
  }

  /** Test settings this engine cannot honour: said once, up front. */
  private warnUnsupported() {
    if (this.test.device || this.options.device) this.log('warn', 'Device emulation is not applied over WebDriver; ask the grid for a mobile browser in the capabilities instead');
    if (this.test.network?.length || this.options.network?.length) this.log('warn', 'Network rules (mocks, blocks) are not applied over WebDriver; run on the Playwright engine for them');
    if (this.options.accessibility && this.options.accessibility.mode !== 'off') this.log('warn', 'Accessibility checks run on the Playwright engine only; skipped');
  }

  private async runFlow(a: UseFlowAction, step: StepResult, dir: string, label: string): Promise<boolean> {
    step.status = 'running';
    step.startedAt = Date.now();
    step.logs = [];
    const children = a.steps ?? [];
    step.children = children.map((c, k) => ({ actionId: c.id, index: k, status: 'pending' }));
    this.emit('update', this.execution);
    if (!a.steps) {
      step.status = 'failed';
      step.error = `Shared steps "${a.flowName}" were not loaded for this run`;
      step.durationMs = 0;
      this.log('error', `Step ${label} failed: ${step.error}`);
      return false;
    }
    let failed = false;
    this.groupStack.push(a);
    try {
      for (let k = 0; k < children.length; k++) {
        const c = children[k];
        const cs = step.children[k];
        if (c.disabled || this.stopped || (failed && !c.always)) { cs.status = 'skipped'; continue; }
        const ok = c.type === 'useFlow' ? await this.runFlow(c, cs, dir, `${label}.${k + 1}`) : await this.runStep(c, cs, dir, `${label}.${k + 1}`);
        if (!ok && !c.optional) failed = true;
      }
    } finally { this.groupStack.pop(); }
    const bad = step.children.find((c) => c.status === 'failed' && !c.continued && !children[c.index]?.optional);
    step.status = failed ? 'failed' : 'passed';
    if (bad) { step.error = `Shared step ${label}.${bad.index + 1} failed: ${(bad.error ?? '').split('\n')[0]}`; step.screenshot = bad.screenshot; }
    step.healed = step.children.some((c) => c.healed) || undefined;
    step.durationMs = Date.now() - step.startedAt;
    this.log(failed ? 'error' : 'info', `Step ${label} ${step.status} (${step.durationMs}ms): ${describeAction(a)}`);
    return !failed;
  }

  private async runStep(a: Action, step: StepResult, dir: string, label: string): Promise<boolean> {
    step.status = 'running';
    step.startedAt = Date.now();
    step.logs = [];
    this.emit('update', this.execution);
    const counters: Counters = new Map();
    for (let attempt = 1; !this.stopped; attempt++) {
      step.attempts = attempt;
      try {
        await this.perform(a, step);
        step.status = 'passed';
        step.error = undefined;
        break;
      } catch (e) {
        const msg = String((e as Error).message ?? e).slice(0, 2000);
        step.error = this.mask(msg);
        step.logs.push(`attempt ${attempt} failed: ${step.error.split('\n')[0]}`);
        await this.answerStrayPrompt(step);
        if (e instanceof UnsupportedStep || this.stopped) break;
        const next = await handleAppFailure({
          guard: this.guard, a, step, attempt, counters, label, log: (l, m) => this.log(l, m),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)), groups: [...this.groupStack].reverse(),
        });
        if (next === 'retry') continue;
        if (next === 'continue') step.continued = true;
        break;
      }
    }
    if (step.status !== 'passed') step.status = 'failed';
    step.durationMs = Date.now() - step.startedAt;
    const shot = this.o.screenshots === 'every-step' || (this.o.screenshots === 'on-failure' && step.status === 'failed');
    if (shot && this.wd?.sessionId) {
      try {
        const png = await this.wd.screenshot();
        const file = `${label.replace(/\./g, '_')}.png`;
        writeFileSync(path.join(dir, file), Buffer.from(png, 'base64'));
        step.screenshot = `${this.execution.id}/${file}`;
      } catch { /* window gone, or a prompt is open */ }
    }
    this.log(step.status === 'passed' ? 'info' : step.continued ? 'warn' : 'error', `Step ${label} ${step.status}${step.continued ? ' (continuing: exception rule)' : ''} (${step.durationMs}ms): ${describeAction(a)}${step.healed ? ' [healed selector]' : ''}`);
    return step.status === 'passed' || !!step.continued;
  }

  // ---------------------------------------------------------------- values

  private value(v: string): string {
    return interpolate(v, { ...this.test.variables, ...this.row, ...this.options.variables, ...this.runVars }, this.data);
  }

  private secret(name: string): string {
    const s = this.deps.vault?.get(name) ?? (this.deps.env ?? process.env)[name];
    if (s === undefined) throw new UnsupportedStep(`Secret ${name} is not available. Set the environment variable ${name}.`);
    this.deps.vault?.set(name, s);
    return s;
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
    await poll(timeout, async () => { found = (await wd.windowHandles()).find((h) => !known.has(h)); return !!found; }, () => `Tab "${alias}" did not open`);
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

  /**
   * First recorded candidate that matches exactly one element (or the one at
   * its recorded index); polls until the timeout. Like the Playwright engine,
   * the primary alone gets a short grace period before fallbacks are tried.
   */
  async resolve(t: ElementTarget, step: StepResult, timeoutMs: number, a?: Action, field: 'target' | 'destination' = 'target'): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    const graceUntil = Date.now() + Math.min(2000, timeoutMs / 2);
    const locs: Array<{ sel: SelectorCandidate; loc: WdLocator | null }> = t.selectors.map((sel) => ({ sel, loc: toWebDriverLocator(sel) }));
    if (!locs.some((l) => l.loc)) throw new UnsupportedStep(`None of the recorded locators of ${t.accessibleName ?? t.tagName} can be expressed as CSS or XPath`);
    let delay = 100;
    while (true) {
      const tried: string[] = [];
      const ambiguous: Array<{ els: string[]; sel: SelectorCandidate; idx: number }> = [];
      const inGrace = Date.now() < graceUntil;
      try {
        await this.enterFrames(t);
        for (let idx = 0; idx < (inGrace ? 1 : locs.length); idx++) {
          const { sel, loc } = locs[idx];
          if (!loc) { tried.push(`${selectorLabel(sel)} -> no CSS/XPath form`); continue; }
          let found: string[];
          try { found = await this.find(loc, t); } catch (e) {
            if (e instanceof WebDriverError && e.error === 'invalid selector') { tried.push(`${selectorLabel(sel)} -> invalid`); continue; }
            throw e;
          }
          tried.push(`${selectorLabel(sel)} -> ${found.length}`);
          const unique = loc.index !== undefined ? found[loc.index] : found.length === 1 ? found[0] : undefined;
          if (unique) {
            const id = idx > 0 ? await this.identity(t, sel, unique) : { ok: true };
            if (!id.ok) { tried[tried.length - 1] += ` (not used: ${id.reason})`; continue; }
            step.usedSelector = sel;
            step.healed = idx > 0;
            if (step.healed && a) {
              step.logs?.push(`primary locator failed; healed with ${selectorLabel(sel)}`);
              this.propose({ actionId: a.id, stepIndex: step.index, field, source: 'fallback', selectors: [sel, ...t.selectors.filter((c) => c !== sel)], previousPrimary: t.selectors[0], reasoning: `Recorded fallback locator ${selectorLabel(sel)} still matches exactly one element; the primary did not.`, ...healFlags(a.type, id.flag) });
            }
            return unique;
          }
          if (found.length > 1) ambiguous.push({ els: found, sel, idx });
        }
      } catch (e) {
        // A frame that is not there yet is like an element that is not there yet.
        if (!(e instanceof WebDriverError) || !TRANSIENT.has(e.error) && e.error !== 'no such frame') throw e;
        tried.push((e as Error).message.split('\n')[0]);
      }
      if (Date.now() > deadline) {
        for (const c of ambiguous) {
          const first = c.idx === 0 && identifiesElement(c.sel) ? c.els[0] : await this.firstIdentified(t, c.sel, c.els);
          if (!first) { tried.push(`${selectorLabel(c.sel)} (not used: none of its matches is the recorded element)`); continue; }
          step.usedSelector = c.sel;
          step.healed = true;
          step.logs?.push(`no unique match; using first of ${selectorLabel(c.sel)}`);
          return first;
        }
        throw new Error(`Element not found: ${t.accessibleName ?? t.tagName}. Tried:\n  ${tried.join('\n  ')}`);
      }
      if (this.stopped) throw new Error('stopped');
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }

  /** Compares the element behind a fallback locator with the recorded one. */
  private async identity(t: ElementTarget, sel: SelectorCandidate, el: string): Promise<IdentityVerdict> {
    return checkIdentity(t, sel, await this.wd!.execute<LiveElement>(SCRIPTS.liveElement, [elementRef(el)]));
  }

  private async firstIdentified(t: ElementTarget, sel: SelectorCandidate, els: string[]): Promise<string | undefined> {
    const weak = { ...sel, matchCount: els.length };
    for (const el of els.slice(0, 25)) if ((await this.identity(t, weak, el).catch(() => ({ ok: false }))).ok) return el;
    return undefined;
  }

  private propose(p: Omit<HealProposal, 'id' | 'status'>) {
    const list = this.execution.healProposals!;
    if (list.some((x) => x.actionId === p.actionId && x.field === p.field)) return;
    list.push({ ...p, id: newId('heal'), status: 'pending' });
  }

  /**
   * Resolves the element and runs `fn` on it, waiting out "not interactable",
   * "click intercepted" and re-renders (stale element) until the timeout,
   * the way Playwright's actionability checks do.
   */
  private async act<T>(t: ElementTarget, step: StepResult, timeout: number, a: Action, fn: (el: string) => Promise<T>, field: 'target' | 'destination' = 'target'): Promise<T> {
    const deadline = Date.now() + timeout;
    let delay = 100;
    while (true) {
      const el = await this.resolve(t, step, Math.max(500, deadline - Date.now()), a, field);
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
    await poll(Math.min(timeout, 3000), async () => { await wd.alertText(); return true; }, () => 'expected dialog did not open')
      .then(async () => {
        if (d.response === 'accept') {
          if (d.promptText !== undefined) await wd.sendAlertText(this.value(d.promptText)).catch(() => {});
          await wd.acceptAlert();
        } else await wd.dismissAlert();
      })
      .catch(() => {});
  }

  /** A prompt nobody expected blocks every later command: dismiss it, as the Playwright engine does. */
  private async answerStrayPrompt(step: StepResult) {
    if (!this.wd?.sessionId) return;
    try {
      const text = await this.wd.alertText();
      await this.wd.dismissAlert();
      step.logs?.push(`dismissed dialog: ${this.mask(String(text).slice(0, 120))}`);
    } catch { /* none open */ }
  }

  // ------------------------------------------------------------- perform

  private async perform(a: Action, step: StepResult) {
    const wd = this.wd!;
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    const act = <T>(t: ElementTarget, fn: (el: string) => Promise<T>) => this.act(t, step, timeout, a, fn);
    // MCP tool steps need no browser.
    if (a.type === 'mcp') {
      const fill = (v: string) => this.value(v.replace(/\$\{secret\.(\w+)\}/g, (_m, n: string) => this.secret(n)));
      await runMcpStep(a, { runner: this.deps.mcp, fill, mask: (v) => (this.deps.vault ? this.deps.vault.mask(v) : v), vars: this.runVars, timeoutMs: timeout, step, log: (l) => step.logs?.push(l) });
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
        const src = await this.resolve(a.target, step, timeout, a);
        const dst = await this.resolve(a.destination, step, timeout, a, 'destination');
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
      await poll(timeout, async () => {
        const h = (await wd.windowHandles()).find((x) => !knownWindows.has(x));
        if (h) this.windows.set(alias, h);
        return !!h;
      }, () => `Expected tab "${alias}" did not open`);
      this.log('info', `Popup opened as ${alias}`);
    }
    if (a.signals?.navigation && a.type !== 'navigate') {
      const want = safeUrl(a.signals.navigation.url);
      if (want) {
        await poll(timeout, async () => safeUrl(await wd.url())?.pathname === want.pathname, () => '')
          .catch(() => step.logs?.push(`expected navigation to ${want.pathname} did not happen`));
      }
    }
    if (this.o.settle !== 'none' && (a.signals?.navigation || ['navigate', 'goBack', 'goForward', 'reload'].includes(a.type))) {
      await this.topFrame();
      await poll(timeout, async () => {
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
        await poll(timeout, async () => (await wd.execute<string>(SCRIPTS.readyState)) === 'complete', () => 'Page did not finish loading');
        if (a.loadState === 'networkidle') await sleep(500);
        return;
      case 'url': {
        const re = new RegExp(a.urlPattern ?? '.*');
        await poll(timeout, async () => re.test(await wd.url()), () => `URL did not match ${a.urlPattern}`);
        return;
      }
      case 'elementVisible': case 'elementHidden':
        if (!a.target) throw new UnsupportedStep('Wait has no target element');
        step.usedSelector = a.target.selectors[0];
        await poll(timeout, async () => (await this.shown(a.target!)) === (a.wait === 'elementVisible'), () => `Element ${a.target!.accessibleName ?? a.target!.tagName} did not become ${a.wait === 'elementVisible' ? 'visible' : 'hidden'}`);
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
      return poll(timeout, async () => { last = as.kind === 'url' ? await wd.url() : await wd.title(); return matches(last) !== neg; }, fail);
    }
    if (!a.target) throw new UnsupportedStep('Assertion has no target element');
    const t = a.target;
    if (as.kind === 'visible' || as.kind === 'hidden') {
      step.usedSelector = t.selectors[0];
      const want = (as.kind === 'visible') !== neg;
      return poll(timeout, async () => (await this.shown(t)) === want, fail);
    }
    if (as.kind === 'count') {
      step.usedSelector = t.selectors[0];
      const n = Number(as.expected ?? 0);
      return poll(timeout, async () => { const c = (await this.primaryMatches(t)).length; last = String(c); return (c === n) !== neg; }, fail);
    }
    // Negated checks pass on a missing element too, as in Playwright.
    const el = neg ? (await this.primaryMatches(t))[0] : await this.resolve(t, step, timeout, a);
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
    await poll(timeout, check, fail);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function safeUrl(u: string): URL | null {
  try { return new URL(u); } catch { return null; }
}

async function poll(timeout: number, ok: () => Promise<boolean>, message: () => string) {
  const until = Date.now() + timeout;
  let delay = 100;
  while (true) {
    try { if (await ok()) return; } catch { /* element went stale mid-check: try again */ }
    if (Date.now() > until) throw new Error(message());
    await sleep(delay);
    delay = Math.min(delay * 2, 500);
  }
}
