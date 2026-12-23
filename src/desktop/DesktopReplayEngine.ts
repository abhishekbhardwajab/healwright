import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  assertKnownCheck, newId, describeAction, type Action, type ElementTarget, type Execution, type ExecutionOptions, type HealProposal,
  type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import { selectorLabel } from '../selectors/locator.js';
import type { SecretVault } from '../recorder/secrets.js';
import type { AiModel } from '../ai/types.js';
import { HealRejected, MIN_HEAL_CONFIDENCE } from '../ai/heal.js';
import { incompatibility, riskFlags } from '../ai/guard.js';
import { WebDriverClient, WebDriverError } from './webdriver.js';
import { parseUiaXml, rankDesktopSelectors, roleOf, snapshotUia, toW3c } from './uia.js';
import { webdriverKeys } from './keys.js';
import { appLabel, checkAppAllowed, desktopCapabilities, driverUrl } from './app.js';
import { checkIdentity, healFlags, identifiesElement, type IdentityVerdict } from '../replay/identity.js';
import { ExceptionHandler, type Counters } from '../exceptions/handler.js';
import { handleAppFailure } from '../exceptions/app.js';
import type { ExceptionPolicy } from '../exceptions/types.js';
import { safeRegExp } from '../net/safeRegex.js';

export interface DesktopDeps {
  artifactsDir: string;
  vault?: SecretVault;
  ai?: AiModel;
  /**
   * Apps the studio may launch, as full paths or exe names (case-insensitive).
   * Set by the studio server from WINDOWS_APPS; unset = any app (CLI runs of your own tests).
   */
  allowedApps?: string[];
  /** Driver URL used when the test does not name one (or when test URLs are not trusted). */
  driverUrl?: string;
  /** Honour test.app.serverUrl. Off on the studio server, so a shared test cannot point it at another host. */
  trustTestDriverUrl?: boolean;
  /** Test seam. */
  fetch?: typeof fetch;
  /** The workspace's exception rules (see src/exceptions). */
  exceptions?: ExceptionPolicy;
}

const DEFAULTS = { stepTimeoutMs: 10_000, stepRetries: 1, continueOnFailure: false, screenshots: 'every-step' as const, stepDelayMs: 0 };

class ResolveError extends Error {}

/**
 * Replays a Windows desktop test through a WebDriver-speaking Windows driver
 * (WinAppDriver, Appium Windows / NovaWindows driver). It reports the same
 * Execution shape as the web ReplayEngine, so the studio UI, CI reports, run
 * history, flaky scoring and alerts work unchanged, and it heals the same way:
 *
 *   1. recorded fallback locators (AutomationId → control type + Name → Name → ClassName → XPath),
 *   2. AI healing over a snapshot of the UI Automation tree, gated by the same
 *      prompt-injection guard and producing the same reviewable HealProposals.
 */
export class DesktopReplayEngine extends EventEmitter {
  readonly execution: Execution;
  private stopped = false;
  private wd: WebDriverClient;
  private healCount = 0;
  private guard: ExceptionHandler;

  constructor(private test: TestCase, private options: ExecutionOptions, private deps: DesktopDeps) {
    super();
    this.execution = {
      id: newId('exec'), testId: test.id, status: 'queued', startedAt: Date.now(), options,
      steps: test.actions.map((a, i) => ({ actionId: a.id, index: i, status: 'pending' })), logs: [], healProposals: [],
    };
    this.guard = new ExceptionHandler({ test, run: options.exceptions, workspace: deps.exceptions, builtinsOff: options.builtinHandlers === false, platform: 'desktop', defaultRetries: Math.max(0, options.stepRetries ?? DEFAULTS.stepRetries) });
    const url = (deps.trustTestDriverUrl !== false && test.app?.serverUrl) || deps.driverUrl || driverUrl();
    this.wd = new WebDriverClient(url, { fetch: deps.fetch });
  }

  private get o() { return { ...DEFAULTS, ...this.options }; }
  private get aiHealing() { return this.deps.ai ? (this.options.aiHealing ?? 'suggest') : 'off'; }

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
    const n = this.test.actions.length;
    const indices = this.options.onlyStep !== undefined ? [this.options.onlyStep] : Array.from({ length: n - (this.options.fromStep ?? 0) }, (_, k) => k + (this.options.fromStep ?? 0));
    try {
      if (!this.test.app) throw new Error('This Windows test has no app set. Add the app path (or a window title to attach to) in the test settings.');
      const caps = desktopCapabilities(this.test.app);
      checkAppAllowed(caps, this.deps.allowedApps);
      await this.startSession(caps);
      let failed = false;
      for (let i = 0; i < n; i++) {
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
      const closeApp = this.test.app?.capabilities['healwright:closeApp'] !== false;
      if (this.wd.sessionId) {
        if (closeApp) await this.wd.closeWindow();
        await this.wd.deleteSession().catch(() => {});
      }
      this.log('info', `Execution ${ex.status} in ${ex.finishedAt - ex.startedAt}ms`);
    }
    return ex;
  }

  /** Launch the app, or attach to a running window by title (healwright:attachWindow). */
  private async startSession(caps: Record<string, unknown>) {
    const attach = caps['healwright:attachWindow'];
    if (typeof attach === 'string' && attach) {
      const root = new WebDriverClient((this.wd as unknown as { base: string }).base, { fetch: this.deps.fetch });
      await root.newSession({ ...caps, app: 'Root' });
      try {
        let handle: string | null = null;
        for (const id of await root.findElements('tag name', 'Window')) {
          const name = (await root.getAttribute(id, 'Name')) ?? '';
          if (name.toLowerCase().includes(attach.toLowerCase())) { handle = await root.getAttribute(id, 'NativeWindowHandle'); break; }
        }
        if (!handle) throw new Error(`No open window title contains "${attach}"`);
        const hex = '0x' + Number(handle).toString(16);
        const { app: _app, ...rest } = caps;
        await this.wd.newSession({ ...rest, appTopLevelWindow: hex });
        this.log('info', `Attached to window "${attach}" (${hex})`);
      } finally {
        await root.deleteSession().catch(() => {});
      }
    } else {
      await this.wd.newSession(caps);
      this.log('info', `Launched ${appLabel(caps)} through the Windows driver`);
    }
    await this.wd.setImplicitWait(0);
  }

  private async runStep(a: Action, step: StepResult, dir: string): Promise<boolean> {
    step.status = 'running';
    step.startedAt = Date.now();
    step.logs = [];
    this.emit('update', this.execution);
    const counters: Counters = new Map();
    for (let attempt = 1; ; attempt++) {
      step.attempts = attempt;
      try {
        await this.perform(a, step);
        step.status = 'passed';
        step.error = undefined;
        break;
      } catch (e) {
        const msg = String((e as Error)?.message ?? e).slice(0, 2000);
        step.error = this.deps.vault ? this.deps.vault.mask(msg) : msg;
        step.logs.push(`attempt ${attempt} failed: ${step.error.split('\n')[0]}`);
        if (this.stopped) break;
        const next = await handleAppFailure({
          guard: this.guard, a, step, attempt, counters, label: String(step.index + 1), log: (l, m) => this.log(l, m),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pressKey: (k) => this.wd.keys(webdriverKeys(k)),
        });
        if (next === 'retry') continue;
        if (next === 'continue') step.continued = true;
        break;
      }
    }
    if (step.status === 'running') step.status = 'failed';
    step.durationMs = Date.now() - step.startedAt!;
    const shot = this.o.screenshots === 'every-step' || (this.o.screenshots === 'on-failure' && step.status === 'failed');
    if (shot && this.wd.sessionId) {
      const file = `${step.index + 1}.png`;
      await this.wd.screenshot()
        .then((buf) => { if (buf.length) { writeFileSync(path.join(dir, file), buf); step.screenshot = `${this.execution.id}/${file}`; } })
        .catch(() => {});
    }
    this.log(step.status === 'passed' ? 'info' : step.continued ? 'warn' : 'error', `Step ${step.index + 1} ${step.status}${step.continued ? ' (continuing: exception rule)' : ''} (${step.durationMs}ms): ${describeAction(a)}${step.healed ? ' [healed selector]' : ''}`);
    return step.status === 'passed' || !!step.continued;
  }

  // ------------------------------------------------------------------ locating

  /** Element ids matching one selector (parent scope and nth honoured). */
  private async find(sel: SelectorCandidate): Promise<string[]> {
    let scope: string | undefined;
    if (sel.parent) {
      const p = await this.find(sel.parent);
      if (p.length !== 1) return [];
      scope = p[0];
    }
    const { using, value } = toW3c(sel);
    const ids = await this.wd.findElements(using, value, scope);
    const nth = sel.options?.nth;
    return nth !== undefined ? (ids[nth] ? [ids[nth]] : []) : ids;
  }

  /** Resolve a target to exactly one element, trying fallbacks, then AI healing. */
  async resolve(t: ElementTarget, step: StepResult, timeoutMs: number, a?: Action, field: 'target' | 'destination' = 'target'): Promise<string> {
    const start = Date.now();
    const deadline = start + timeoutMs;
    const graceUntil = start + Math.min(2000, timeoutMs / 2);
    let delay = 100;
    let tried: string[] = [];
    while (true) {
      tried = [];
      const ambiguous: Array<{ ids: string[]; sel: SelectorCandidate; idx: number }> = [];
      const inGrace = Date.now() < graceUntil;
      const cands = inGrace ? t.selectors.slice(0, 1) : t.selectors;
      for (let idx = 0; idx < cands.length; idx++) {
        const sel = cands[idx];
        let ids: string[] = [];
        try { ids = await this.find(sel); } catch (e) {
          if (e instanceof WebDriverError && e.error === 'connection') throw e;
          tried.push(`${selectorLabel(sel)} -> error: ${(e as Error).message.split('\n')[0]}`);
          continue;
        }
        tried.push(`${selectorLabel(sel)} -> ${ids.length}`);
        // A fallback must still land on a control this step can use (a fill on a text box, not on its label).
        if (ids.length === 1 && idx > 0 && a) {
          const bad = await this.kindMismatch(a.type, ids[0]);
          if (bad) { tried[tried.length - 1] += ` (skipped: ${bad})`; continue; }
        }
        if (ids.length === 1) {
          const same = idx > 0 ? await this.identity(t, sel, ids[0]) : { ok: true };
          if (!same.ok) { tried[tried.length - 1] += ` (not used: ${same.reason})`; continue; }
          step.usedSelector = sel;
          step.healed = idx > 0;
          if (idx > 0) {
            step.logs?.push(`primary selector failed; healed with ${selectorLabel(sel)}`);
            if (a) this.propose({ actionId: a.id, stepIndex: step.index, field, source: 'fallback', selectors: [sel, ...t.selectors.filter((c) => c !== sel)], previousPrimary: t.selectors[0], reasoning: `Recorded fallback locator ${selectorLabel(sel)} still matches exactly one element; the primary did not.`, ...healFlags(a.type, same.flag) });
          }
          return ids[0];
        }
        if (ids.length > 1) ambiguous.push({ ids, sel, idx });
      }
      if (Date.now() > deadline) {
        const failure = ambiguous.length ? `No recorded locator matches exactly one element (first ambiguous: ${selectorLabel(ambiguous[0].sel)}).` : `No recorded locator matches. Tried: ${tried.join('; ')}`;
        if (a && this.aiHealing !== 'off') {
          const healed = await this.aiHeal(t, step, a, field, failure);
          if (healed) return healed;
        }
        for (const c of ambiguous) {
          const first = c.idx === 0 && identifiesElement(c.sel) ? c.ids[0] : await this.firstIdentified(t, c.sel, c.ids);
          if (!first) { tried.push(`${selectorLabel(c.sel)} (not used: none of its matches is the recorded element)`); continue; }
          step.usedSelector = c.sel;
          step.healed = true;
          step.logs?.push(`no unique match; using first of ${selectorLabel(c.sel)}`);
          return first;
        }
        throw new ResolveError(`Element not found: ${t.role ?? t.tagName}${t.accessibleName ? ` "${t.accessibleName}"` : ''}. Tried:\n  ${tried.join('\n  ')}`);
      }
      if (this.stopped) throw new Error('stopped');
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }

  /** Compares the control behind a fallback locator with the recorded one. */
  private async identity(t: ElementTarget, sel: SelectorCandidate, id: string): Promise<IdentityVerdict> {
    const tag = await this.wd.getTagName(id).catch(() => '');
    const name = await this.wd.getAttribute(id, 'Name').catch(() => undefined);
    return checkIdentity(t, sel, { tag: tag || t.tagName, role: tag ? roleOf(tag) : t.role, names: name ? [name] : [] });
  }

  private async firstIdentified(t: ElementTarget, sel: SelectorCandidate, ids: string[]): Promise<string | undefined> {
    const weak = { ...sel, matchCount: ids.length };
    for (const id of ids.slice(0, 25)) if ((await this.identity(t, weak, id)).ok) return id;
    return undefined;
  }

  /** Reason the element cannot be the target of this step type, from its control type. */
  private async kindMismatch(actionType: string, id: string): Promise<string | undefined> {
    if (!['fill', 'clear', 'check', 'uncheck', 'select'].includes(actionType)) return undefined;
    const tag = await this.wd.getTagName(id).catch(() => '');
    if (!tag) return undefined;
    return incompatibility(actionType, { index: 0, tag, role: roleOf(tag), attributes: tag === 'Edit' || tag === 'Document' ? { type: 'text' } : {}, visible: true });
  }

  private appUrl() { return `app://${appLabel(desktopCapabilities(this.test.app!)).toLowerCase()}`; }

  private async aiHeal(t: ElementTarget, step: StepResult, a: Action, field: 'target' | 'destination', failure: string): Promise<string | null> {
    const ai = this.deps.ai!;
    this.log('info', `Step ${step.index + 1}: asking ${ai.name} to locate the element`);
    try {
      const root = parseUiaXml(await this.wd.pageSource());
      const { elements, nodes } = snapshotUia(root);
      if (!elements.length) throw new HealRejected('AI healing: the window has no candidate elements');
      const title = await this.wd.title().catch(() => '');
      const url = this.appUrl();
      const response = await ai.heal({
        step: describeAction(a), actionType: a.type,
        recorded: { tagName: t.tagName, role: t.role, accessibleName: t.accessibleName, text: t.text, attributes: t.attributes, selectors: t.selectors.map(selectorLabel), url },
        failure, page: { url, title }, elements,
      });
      const element = elements.find((e) => e.index === response.elementIndex);
      if (!element) throw new HealRejected(`AI healing found no confident match: ${response.reasoning}`, response);
      if (response.confidence < MIN_HEAL_CONFIDENCE) throw new HealRejected(`AI healing rejected (confidence ${response.confidence.toFixed(2)} < ${MIN_HEAL_CONFIDENCE}): ${response.reasoning}`, response);
      const bad = incompatibility(a.type, element);
      if (bad) throw new HealRejected(`AI healing rejected: ${bad}`, response);
      const flags = riskFlags({ actionType: a.type, recorded: { tagName: t.tagName, role: t.role }, recordedUrl: url, pageUrl: url, pageTitle: title, elements, picked: element, reasoning: response.reasoning });

      // Build locators for the picked node and verify each against the live driver.
      const node = nodes.get(element.index)!;
      const verified: SelectorCandidate[] = [];
      let chosenId: string | undefined;
      for (const sel of rankDesktopSelectors(node, root)) {
        const ids = await this.find(sel).catch(() => []);
        const ok = ids.length === 1;
        if (ok && !chosenId) chosenId = ids[0];
        verified.push({ ...sel, verified: ok, notes: [...(sel.notes ?? []), 'AI-healed'] });
      }
      const selectors = [...verified.filter((s) => s.verified), ...verified.filter((s) => !s.verified)];
      const chosen = selectors.find((s) => s.verified);
      if (!chosen || !chosenId) throw new HealRejected('AI healing picked an element but no unique locator could be built for it', response);

      step.usedSelector = chosen;
      step.healed = true;
      step.ai = { model: ai.name, confidence: response.confidence, reasoning: response.reasoning };
      step.logs?.push(`AI healed (${Math.round(response.confidence * 100)}%): ${selectorLabel(chosen)} - ${response.reasoning}`);
      if (flags.length) { step.logs?.push(`AI heal flagged for review: ${flags.join('; ')}`); this.log('warn', `Step ${step.index + 1}: AI heal flagged for review (${flags.join('; ')})`); }
      this.healCount++;
      this.propose({
        actionId: a.id, stepIndex: step.index, field, source: 'ai',
        selectors: [...selectors, ...t.selectors.map((s) => ({ ...s, notes: [...(s.notes ?? []), 'failed during replay'] }))].slice(0, 10),
        previousPrimary: t.selectors[0], reasoning: response.reasoning, confidence: response.confidence, model: ai.name,
        ...healFlags(a.type, ...flags),
      });
      return chosenId;
    } catch (e) {
      const msg = e instanceof HealRejected ? e.message : `AI healing failed: ${(e as Error).message}`;
      step.logs?.push(msg);
      if (e instanceof HealRejected && e.response) step.ai = { model: ai.name, confidence: e.response.confidence, reasoning: e.response.reasoning };
      this.log('warn', `Step ${step.index + 1}: ${msg}`);
      return null;
    }
  }

  private propose(p: Omit<HealProposal, 'id' | 'status'>) {
    const list = this.execution.healProposals!;
    if (list.some((x) => x.actionId === p.actionId && x.field === p.field)) return;
    list.push({ ...p, id: newId('heal'), status: 'pending' });
    this.emit('update', this.execution);
  }

  // ------------------------------------------------------------------ actions

  private value(v: string): string {
    const vars = { ...this.test.variables, ...this.options.variables };
    return v.replace(/\$\{([\w.]+)\}/g, (m, n) => (n in vars ? vars[n] : m));
  }

  /** Follow the window a step was recorded in (dialogs and secondary windows). */
  private async followWindow(a: Action) {
    const want = a.metadata.title;
    if (!want) return;
    const cur = await this.wd.title().catch(() => undefined);
    if (cur === undefined || cur === want) return;
    const handles = await this.wd.windowHandles().catch(() => []);
    if (handles.length < 2) return;
    for (const h of handles) {
      await this.wd.switchToWindow(h).catch(() => {});
      if ((await this.wd.title().catch(() => '')) === want) return;
    }
  }

  private async perform(a: Action, step: StepResult) {
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    await this.followWindow(a);
    const E = (t: ElementTarget, field: 'target' | 'destination' = 'target') => this.resolve(t, step, timeout, a, field);
    switch (a.type) {
      case 'click': await this.wd.click(await E(a.target)); break;
      case 'dblclick': await this.wd.pointer(await E(a.target), 'double'); break;
      case 'rightClick': await this.wd.pointer(await E(a.target), 'right'); break;
      case 'hover': await this.wd.pointer(await E(a.target), 'hover'); break;
      case 'fill': {
        let v = a.value;
        if (a.secretVariable) {
          const s = this.deps.vault?.get(a.secretVariable) ?? process.env[a.secretVariable];
          if (s === undefined) throw new Error(`Secret ${a.secretVariable} is not available. Set the environment variable ${a.secretVariable}.`);
          v = s;
        }
        const id = await E(a.target);
        await this.clearField(id);
        await this.wd.sendKeys(id, this.value(v));
        break;
      }
      case 'clear': await this.clearField(await E(a.target)); break;
      case 'press': {
        const keys = webdriverKeys(a.key);
        if (a.target) await this.wd.sendKeys(await E(a.target), keys);
        else await this.wd.keys(keys);
        break;
      }
      case 'select': {
        const id = await E(a.target);
        const label = this.value((a.labels ?? a.values)[0] ?? '');
        await this.wd.click(id);
        const items = await this.wd.findElements('name', label, id).catch(() => []);
        const pick = items[0] ?? (await this.wd.findElements('name', label))[0];
        if (!pick) throw new Error(`Option "${label}" not found in the list`);
        await this.wd.click(pick);
        break;
      }
      case 'check': case 'uncheck': {
        const id = await E(a.target);
        const want = a.type === 'check';
        if ((await this.toggleState(id)) !== want) await this.wd.click(id);
        if ((await this.toggleState(id)) !== want) throw new Error(`Could not ${a.type} the element`);
        break;
      }
      case 'dragTo': await this.wd.dragTo(await E(a.target), await E(a.destination, 'destination')); break;
      case 'wait':
        if (a.wait === 'timeout') await sleep(a.ms ?? 1000);
        else if (a.wait === 'elementVisible' && a.target) await this.poll(timeout, async () => [await this.wd.isDisplayed(await E(a.target!)), 'element not visible']);
        else if (a.wait === 'elementHidden' && a.target) await this.poll(timeout, async () => [!(await this.visibleNow(a.target!)), 'element still visible']);
        // loadState / url waits have no meaning for a desktop window.
        break;
      case 'assert': await this.assert(a, step, timeout); break;
      case 'switchTab': {
        const handles = await this.wd.windowHandles();
        const want = a.metadata.title;
        if (!want) throw new Error('switch window: the step has no window title');
        for (const h of handles) { await this.wd.switchToWindow(h); if ((await this.wd.title()) === want) return; }
        throw new Error(`No window titled "${want}"`);
      }
      case 'closeTab': await this.wd.closeWindow(); break;
      default:
        throw new Error(`"${a.type}" steps are not supported in Windows desktop tests`);
    }
  }

  private async clearField(id: string) {
    try { await this.wd.clear(id); } catch {
      // Rich edit controls without ValuePattern: select all and delete.
      await this.wd.sendKeys(id, webdriverKeys('Control+A') + webdriverKeys('Delete'));
    }
  }

  private async toggleState(id: string): Promise<boolean> {
    const s = await this.wd.getAttribute(id, 'Toggle.ToggleState').catch(() => null);
    if (s !== null) return s === '1' || /^on$/i.test(s);
    return this.wd.isSelected(id);
  }

  private async visibleNow(t: ElementTarget): Promise<boolean> {
    const ids = await this.find(t.selectors[0]).catch(() => []);
    if (!ids.length) return false;
    return this.wd.isDisplayed(ids[0]).catch(() => false);
  }

  /** Retry a check until it passes or the step times out (like Playwright's auto-retrying expect). */
  private async poll(timeout: number, check: () => Promise<[boolean, string]>) {
    const deadline = Date.now() + timeout;
    let last = '';
    while (true) {
      try {
        const [ok, why] = await check();
        if (ok) return;
        last = why;
      } catch (e) { last = (e as Error).message; }
      if (Date.now() > deadline || this.stopped) throw new Error(last || 'condition not met');
      await sleep(200);
    }
  }

  private async assert(a: Extract<Action, { type: 'assert' }>, step: StepResult, timeout: number) {
    const as = a.assertion;
    assertKnownCheck(as);
    const expected = as.expected === undefined ? '' : this.value(as.expected);
    const match = (actual: string, full: boolean) => as.regex ? safeRegExp(expected).test(actual) : full ? actual === expected : actual.includes(expected);
    const neg = (ok: boolean) => (as.negate ? !ok : ok);
    const say = (what: string, actual: string) => `expected ${as.negate ? 'not ' : ''}${what} "${expected}", got "${actual}"`;
    if (as.kind === 'url') throw new Error('URL assertions do not apply to desktop apps; assert the window title instead');
    if (as.kind === 'title') {
      await this.poll(timeout, async () => { const t = await this.wd.title(); return [neg(match(t, !as.regex)), say('window title', t)]; });
      return;
    }
    if (!a.target) throw new Error('Assertion has no target element');
    const t = a.target;
    if (as.kind === 'hidden' || (as.kind === 'visible' && as.negate)) {
      step.usedSelector = t.selectors[0];
      await this.poll(timeout, async () => [!(await this.visibleNow(t)), 'element is still visible']);
      return;
    }
    if (as.kind === 'count') {
      step.usedSelector = t.selectors[0];
      await this.poll(timeout, async () => { const n = (await this.find(t.selectors[0])).length; return [neg(n === Number(expected || 0)), say('count', String(n))]; });
      return;
    }
    const id = await this.resolve(t, step, timeout, a);
    const text = async () => {
      const v = await this.wd.getAttribute(id, 'Value.Value').catch(() => null);
      const tx = await this.wd.getText(id).catch(() => '');
      return { value: v ?? tx, text: tx || v || '' };
    };
    switch (as.kind) {
      case 'visible': await this.poll(timeout, async () => [await this.wd.isDisplayed(id), 'element is not visible']); break;
      case 'enabled': await this.poll(timeout, async () => [neg(await this.wd.isEnabled(id)), `element is ${as.negate ? '' : 'not '}enabled`]); break;
      case 'disabled': await this.poll(timeout, async () => [neg(!(await this.wd.isEnabled(id))), `element is ${as.negate ? '' : 'not '}disabled`]); break;
      case 'checked': await this.poll(timeout, async () => [neg(await this.toggleState(id)), `element is ${as.negate ? '' : 'not '}checked`]); break;
      case 'containsText': await this.poll(timeout, async () => { const { text: x } = await text(); return [neg(match(x, false)), say('text containing', x)]; }); break;
      case 'hasText': await this.poll(timeout, async () => { const { text: x } = await text(); return [neg(match(x, true)), say('text', x)]; }); break;
      case 'value': await this.poll(timeout, async () => { const { value: x } = await text(); return [neg(match(x, true)), say('value', x)]; }); break;
      case 'attribute': await this.poll(timeout, async () => { const x = (await this.wd.getAttribute(id, as.attribute ?? '')) ?? ''; return [neg(match(x, true)), say(`attribute ${as.attribute}`, x)]; }); break;
    }
  }
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
