import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  assertKnownCheck, newId, describeAction, type Action, type ElementTarget, type Execution, type ExecutionOptions, type HealProposal,
  type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import type { SecretVault } from '../recorder/secrets.js';
import { WebDriverClient } from './webdriver.js';
import { resolveAppiumUrl, sessionCapabilities } from './appium.js';
import { nativeSelectorLabel, toW3C } from './source.js';
import { swipeEnd } from './touch.js';
import { checkIdentity, healFlags, identifiesElement, type IdentityVerdict } from '../replay/identity.js';
import { ExceptionHandler, type Counters } from '../exceptions/handler.js';
import { handleAppFailure } from '../exceptions/app.js';
import type { ExceptionPolicy } from '../exceptions/types.js';
import { safeRegExp } from '../net/safeRegex.js';

export interface NativeReplayDeps {
  artifactsDir: string;
  vault?: SecretVault;
  /** Tests inject a client; otherwise one is made for the allowed Appium URL. */
  driver?: (serverUrl: string) => WebDriverClient;
  env?: NodeJS.ProcessEnv;
  /** The workspace's exception rules (see src/exceptions). */
  exceptions?: ExceptionPolicy;
}

/** Keys with a meaning on a phone, besides typing. */
const ANDROID_KEYCODES: Record<string, number> = { Home: 3, Back: 4, Enter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: 111, AppSwitch: 187, VolumeUp: 24, VolumeDown: 25, Search: 84 };
const W3C_KEYS: Record<string, string> = { Enter: '', Tab: '', Backspace: '', Delete: '', Escape: '', ArrowUp: '', ArrowDown: '', ArrowLeft: '', ArrowRight: '', Space: ' ' };

class NativeStepError extends Error {}

/**
 * Replays a native app test (platform android / ios) through Appium over W3C
 * WebDriver. Same contract as the web ReplayEngine: one Execution with
 * per-step results, screenshots, fallback-locator healing proposals, retries,
 * and an 'update' event after every change, so the studio, CI runner, run
 * history and alerts handle native runs exactly like web runs.
 */
export class NativeReplayEngine extends EventEmitter {
  readonly execution: Execution;
  private stopped = false;
  private wd?: WebDriverClient;
  /** Element the last tap/fill went to: where 'press' without a target types. */
  private focused?: string;

  constructor(private test: TestCase, private options: ExecutionOptions, private deps: NativeReplayDeps) {
    super();
    this.execution = {
      id: newId('exec'), testId: test.id, status: 'queued', startedAt: Date.now(), options,
      steps: test.actions.map((a, i) => ({ actionId: a.id, index: i, status: 'pending' })), logs: [], healProposals: [],
    };
    this.guard = new ExceptionHandler({ test, run: options.exceptions, workspace: deps.exceptions, builtinsOff: options.builtinHandlers === false, platform: 'native', defaultRetries: Math.max(0, options.stepRetries ?? 1) });
  }

  private guard: ExceptionHandler;

  private get o() {
    return { stepTimeoutMs: 10_000, stepRetries: 1, continueOnFailure: false, screenshots: 'every-step' as const, stepDelayMs: 0, ...this.options };
  }

  stop() {
    this.stopped = true;
    this.log('warn', 'Execution stopped by user');
  }

  private log(level: 'info' | 'warn' | 'error', message: string) {
    this.execution.logs.push({ ts: Date.now(), level, message: this.deps.vault ? this.deps.vault.mask(message) : message });
    this.emit('update', this.execution);
  }

  async run(): Promise<Execution> {
    const ex = this.execution;
    const dir = path.join(this.deps.artifactsDir, ex.id);
    mkdirSync(dir, { recursive: true });
    ex.status = 'running';
    this.emit('update', ex);
    const indices = this.options.onlyStep !== undefined ? [this.options.onlyStep] : this.test.actions.map((_, i) => i).filter((i) => i >= (this.options.fromStep ?? 0));
    try {
      const url = resolveAppiumUrl(this.test.app, this.deps.env);
      this.wd = this.deps.driver ? this.deps.driver(url) : new WebDriverClient(url);
      const caps = sessionCapabilities(this.test);
      this.log('info', `Starting ${caps.platformName} app session on ${this.wd.displayUrl}`);
      await this.wd.newSession(caps);
      const c = this.wd.capabilities;
      ex.device = [caps.platformName, c['appium:deviceName'] ?? c.deviceName ?? caps['appium:deviceName'], c['appium:platformVersion'] ?? c.platformVersion].filter(Boolean).join(' ');
      this.log('info', `App session started (${ex.device})`);
      let failed = false;
      for (let i = 0; i < this.test.actions.length; i++) {
        const step = ex.steps[i];
        const a = this.test.actions[i];
        if (!indices.includes(i) || a.disabled || this.stopped || (failed && !this.o.continueOnFailure)) { step.status = 'skipped'; continue; }
        if (this.o.stepDelayMs > 0 && i !== indices[0]) await sleep(this.o.stepDelayMs);
        const ok = await this.runStep(a, step, dir);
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
      this.log('info', `Execution ${ex.status} in ${ex.finishedAt - ex.startedAt}ms`);
    }
    return ex;
  }

  private async runStep(a: Action, step: StepResult, dir: string): Promise<boolean> {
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
        step.error = this.deps.vault ? this.deps.vault.mask(msg) : msg;
        step.logs.push(`attempt ${attempt} failed: ${step.error.split('\n')[0]}`);
        // A step type the app driver cannot do will not work on a retry either.
        if (e instanceof NativeStepError || this.stopped) break;
        const next = await handleAppFailure({ guard: this.guard, a, step, attempt, counters, label: String(step.index + 1), log: (l, m) => this.log(l, m), sleep });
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
        const file = `${step.index + 1}.png`;
        writeFileSync(path.join(dir, file), Buffer.from(png, 'base64'));
        step.screenshot = `${this.execution.id}/${file}`;
      } catch { /* app gone */ }
    }
    this.log(step.status === 'passed' ? 'info' : step.continued ? 'warn' : 'error', `Step ${step.index + 1} ${step.status}${step.continued ? ' (continuing: exception rule)' : ''} (${step.durationMs}ms): ${describeAction(a)}${step.healed ? ' [healed selector]' : ''}`);
    return step.status === 'passed' || !!step.continued;
  }

  /** First recorded locator that matches exactly one element; polls until the step timeout. */
  async resolve(t: ElementTarget, step: StepResult, timeoutMs: number, a?: Action): Promise<string> {
    const wd = this.wd!;
    const deadline = Date.now() + timeoutMs;
    const graceUntil = Date.now() + Math.min(2000, timeoutMs / 2);
    let delay = 100;
    let tried: string[] = [];
    while (true) {
      tried = [];
      const ambiguous: Array<{ els: string[]; sel: SelectorCandidate; idx: number }> = [];
      const inGrace = Date.now() < graceUntil;
      for (let idx = 0; idx < (inGrace ? 1 : t.selectors.length); idx++) {
        const sel = t.selectors[idx];
        let found: string[] = [];
        try {
          const { using, value } = toW3C(sel, this.test.platform ?? 'android');
          found = await wd.findElements(using, value);
        } catch (e) {
          if ((e as Error).message.includes('do not work in native apps')) { tried.push(`${nativeSelectorLabel(sel)} -> unsupported`); continue; }
          throw e;
        }
        tried.push(`${nativeSelectorLabel(sel)} -> ${found.length}`);
        if (found.length === 1) {
          const id = idx > 0 ? await this.identity(t, sel, found[0]) : { ok: true };
          if (!id.ok) { tried[tried.length - 1] += ` (not used: ${id.reason})`; continue; }
          step.usedSelector = sel;
          step.healed = idx > 0;
          if (step.healed && a) {
            step.logs?.push(`primary locator failed; healed with ${nativeSelectorLabel(sel)}`);
            this.propose({ actionId: a.id, stepIndex: step.index, field: 'target', source: 'fallback', selectors: [sel, ...t.selectors.filter((c) => c !== sel)], previousPrimary: t.selectors[0], reasoning: `Recorded fallback locator ${nativeSelectorLabel(sel)} still matches exactly one element; the primary did not.`, ...healFlags(a.type, id.flag) });
          }
          return found[0];
        }
        if (found.length > 1) ambiguous.push({ els: found, sel, idx });
      }
      if (Date.now() > deadline) {
        for (const c of ambiguous) {
          const first = c.idx === 0 && identifiesElement(c.sel) ? c.els[0] : await this.firstIdentified(t, c.sel, c.els);
          if (!first) { tried.push(`${nativeSelectorLabel(c.sel)} (not used: none of its matches is the recorded element)`); continue; }
          step.usedSelector = c.sel;
          step.healed = true;
          step.logs?.push(`no unique match; using first of ${nativeSelectorLabel(c.sel)}`);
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
    const attrs = (this.test.platform ?? 'android') === 'android' ? ['content-desc', 'text'] : ['name', 'label', 'value'];
    const names: string[] = [];
    for (const a of attrs) { const v = await this.wd!.attribute(el, a).catch(() => null); if (v) names.push(v); }
    return checkIdentity(t, sel, { tag: t.tagName, role: t.role, type: t.inputType, names });
  }

  private async firstIdentified(t: ElementTarget, sel: SelectorCandidate, els: string[]): Promise<string | undefined> {
    const weak = { ...sel, matchCount: els.length };
    for (const el of els.slice(0, 25)) if ((await this.identity(t, weak, el)).ok) return el;
    return undefined;
  }

  private propose(p: Omit<HealProposal, 'id' | 'status'>) {
    const list = this.execution.healProposals!;
    if (list.some((x) => x.actionId === p.actionId && x.field === p.field)) return;
    list.push({ ...p, id: newId('heal'), status: 'pending' });
  }

  private value(v: string): string {
    const vars = { ...this.test.variables, ...this.options.variables };
    return v.replace(/\$\{([\w.]+)\}/g, (m, n) => (n in vars ? vars[n] : m));
  }

  private async center(el: string) {
    const r = await this.wd!.rect(el);
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }

  private async screenCenter() {
    const r = await this.wd!.windowRect();
    return { x: r.width / 2, y: r.height / 2 };
  }

  private async pressKey(key: string, target?: string) {
    const wd = this.wd!;
    const parts = key.split('+');
    const k = parts[parts.length - 1];
    if (k === 'Back' || k === 'GoBack' || k === 'BrowserBack') { await wd.back(); return; }
    if (this.test.platform !== 'ios' && ANDROID_KEYCODES[k] !== undefined && !target) {
      await wd.execute('mobile: pressKey', [{ keycode: ANDROID_KEYCODES[k] }]);
      return;
    }
    const text = W3C_KEYS[k] ?? (k.length === 1 ? k : undefined);
    if (text === undefined) throw new NativeStepError(`Key "${key}" is not supported in native apps`);
    if (target) await wd.sendKeys(target, text); else await wd.keys(text);
  }

  private async perform(a: Action, step: StepResult) {
    const wd = this.wd!;
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    const el = (t: ElementTarget) => this.resolve(t, step, timeout, a);
    switch (a.type) {
      case 'tap': case 'click': { const e = await el(a.target); await wd.click(e); this.focused = e; break; }
      case 'dblclick': { const p = await this.center(await el(a.target)); await wd.tap(p.x, p.y); await wd.tap(p.x, p.y); break; }
      case 'rightClick': case 'hover': { const p = await this.center(await el(a.target)); await wd.longPress(p.x, p.y); break; }
      case 'fill': {
        let v = a.value;
        if (a.secretVariable) {
          const s = this.deps.vault?.get(a.secretVariable) ?? (this.deps.env ?? process.env)[a.secretVariable];
          if (s === undefined) throw new NativeStepError(`Secret ${a.secretVariable} is not available. Set the environment variable ${a.secretVariable}.`);
          v = s;
        }
        const e = await el(a.target);
        await wd.clear(e).catch(() => {});
        await wd.sendKeys(e, this.value(v));
        this.focused = e;
        break;
      }
      case 'clear': await wd.clear(await el(a.target)); break;
      case 'press': await this.pressKey(a.key, a.target ? await el(a.target) : undefined); break;
      case 'check': case 'uncheck': {
        const e = await el(a.target);
        const on = (await wd.attribute(e, 'checked').catch(() => null)) === 'true' || (await wd.attribute(e, 'value').catch(() => null)) === '1';
        if (on !== (a.type === 'check')) await wd.click(e);
        break;
      }
      case 'swipe': {
        const from = a.target ? await this.center(await el(a.target)) : await this.screenCenter();
        await wd.swipe(from, swipeEnd(from, a.direction, a.distance), a.durationMs ?? 400);
        break;
      }
      case 'scroll': {
        // A recorded page scroll means "move the content by y": swipe the other way.
        const from = a.target ? await this.center(await el(a.target)) : await this.screenCenter();
        const dir = Math.abs(a.y) >= Math.abs(a.x) ? (a.y >= 0 ? 'up' : 'down') : (a.x >= 0 ? 'left' : 'right');
        await wd.swipe(from, swipeEnd(from, dir, Math.max(Math.abs(a.x), Math.abs(a.y)) || 300));
        break;
      }
      case 'navigate': await wd.openUrl(a.url); break;
      case 'goBack': await wd.back(); break;
      case 'wait':
        if (a.wait === 'timeout') await sleep(a.ms ?? 1000);
        else if ((a.wait === 'elementVisible' || a.wait === 'elementHidden') && a.target) await this.waitFor(a.target, a.wait === 'elementVisible', timeout);
        else throw new NativeStepError(`Wait for ${a.wait} is not available in native apps`);
        break;
      case 'assert': await this.assert(a, step, timeout); break;
      default: throw new NativeStepError(`"${a.type}" steps are not available in native apps`);
    }
  }

  private async waitFor(t: ElementTarget, visible: boolean, timeout: number) {
    await poll(timeout, async () => (await this.isShown(t)) === visible, () => `Element ${t.accessibleName ?? t.tagName} did not become ${visible ? 'visible' : 'hidden'}`);
  }

  private async isShown(t: ElementTarget): Promise<boolean> {
    const { using, value } = toW3C(t.selectors[0], this.test.platform ?? 'android');
    const found = await this.wd!.findElements(using, value);
    if (!found.length) return false;
    return this.wd!.displayed(found[0]).catch(() => false);
  }

  private async assert(a: Extract<Action, { type: 'assert' }>, step: StepResult, timeout: number) {
    const as = a.assertion;
    assertKnownCheck(as);
    const wd = this.wd!;
    const neg = !!as.negate;
    if (as.kind === 'url' || as.kind === 'title') throw new NativeStepError(`${as.kind} assertions are for web pages; assert on an element instead`);
    if (!a.target) throw new NativeStepError('Assertion has no target element');
    const t = a.target;
    if (as.kind === 'hidden' || as.kind === 'visible') {
      const want = (as.kind === 'visible') !== neg;
      step.usedSelector = t.selectors[0];
      return this.waitFor(t, want, timeout);
    }
    if (as.kind === 'count') {
      const { using, value } = toW3C(t.selectors[0], this.test.platform ?? 'android');
      const n = Number(as.expected ?? 0);
      return poll(timeout, async () => ((await wd.findElements(using, value)).length === n) !== neg, () => `Expected ${neg ? 'not ' : ''}${n} element(s)`);
    }
    const e = await this.resolve(t, step, timeout, a);
    const expected = this.value(as.expected ?? '');
    const matches = (actual: string, exact: boolean) => (as.regex ? safeRegExp(as.expected ?? '').test(actual) : exact ? actual === expected : actual.includes(expected));
    let last = '';
    const check = async (): Promise<boolean> => {
      switch (as.kind) {
        case 'containsText': case 'hasText': last = await wd.text(e); return matches(last.trim(), as.kind === 'hasText') !== neg;
        case 'value': last = (await wd.attribute(e, 'value').catch(() => null)) ?? (await wd.text(e)); return matches(last, true) !== neg;
        case 'attribute': last = String(await wd.attribute(e, as.attribute ?? '')); return matches(last, true) !== neg;
        case 'enabled': return (await wd.enabled(e)) !== neg;
        case 'disabled': return !(await wd.enabled(e)) !== neg;
        case 'checked': {
          const v = (await wd.attribute(e, 'checked').catch(() => null)) ?? (await wd.attribute(e, 'value').catch(() => null));
          return (v === 'true' || v === '1') !== neg;
        }
        default: return false;
      }
    };
    await poll(timeout, check, () => `Assertion ${neg ? 'not ' : ''}${as.kind}${as.expected !== undefined ? ` "${as.expected}"` : ''} failed${last ? `; actual: "${last.slice(0, 200)}"` : ''}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
