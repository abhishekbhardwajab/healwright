import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  newId, describeAction, type Action, type ElementTarget, type Execution, type ExecutionOptions, type HealProposal,
  type SelectorCandidate, type StepResult, type TestCase, type UseFlowAction,
} from '../model/actions.js';
import type { SecretVault } from '../recorder/secrets.js';
import type { AiModel, HealResponse } from '../ai/types.js';
import { HealRejected } from '../ai/heal.js';
import { selectorLabel } from '../selectors/locator.js';
import { createDataContext, interpolate, type DataContext } from '../data/generators.js';
import { rowLabel } from '../data/csv.js';
import { triageExecution } from '../triage/classify.js';
import { ExceptionHandler, describeRecovery, targetText, type Counters, type Decision, type HandlerOptions } from '../exceptions/handler.js';
import { classifyError, type StepFailure } from '../exceptions/classify.js';
import type { ErrorKind, ExceptionPolicy, HandledException, RecoveryStep } from '../exceptions/types.js';
import { healFlags, identifiesElement, type IdentityVerdict } from './identity.js';

/** What every engine is given, whatever it drives. */
export interface BaseReplayDeps {
  artifactsDir: string;
  vault?: SecretVault;
  /** Enables AI healing (and visual reviews) in the engines that have it. */
  ai?: AiModel;
  env?: NodeJS.ProcessEnv;
  /** The workspace's exception rules (see src/exceptions). */
  exceptions?: ExceptionPolicy;
}

/** A step this engine cannot do: a retry would not help. */
export class UnsupportedStep extends Error {}

/** One recorded locator, ready to be looked up. */
export interface Look<El> {
  sel: SelectorCandidate;
  /** Position in the target's recorded locators; 0 is the primary. */
  idx: number;
  /** Reached through a fallback frame locator, so even the primary counts as healed. */
  viaFallback?: boolean;
  find(): Promise<Found<El>>;
}

export interface Found<El> {
  count: number;
  /** The element, when the locator names exactly one. */
  one?: El;
  /** The i-th match, for locators that match several. */
  nth?(i: number): El;
  /** Why the locator could not be tried at all (shown instead of the count). */
  note?: string;
}

/** An element the AI model picked, with locators rebuilt and verified for it. */
export interface AiPick<El> {
  el: El;
  chosen: SelectorCandidate;
  selectors: SelectorCandidate[];
  response: HealResponse;
  /** Reasons a person should review this heal before it is saved. */
  riskFlags: string[];
}

export type Field = 'target' | 'destination';

const DEFAULTS = {
  stepTimeoutMs: 10_000,
  stepRetries: 1,
  continueOnFailure: false,
  screenshots: 'every-step' as NonNullable<ExecutionOptions['screenshots']>,
  settle: 'domcontentloaded' as NonNullable<ExecutionOptions['settle']>,
  headless: true,
  stepDelayMs: 0,
};

/**
 * Everything a replay does that does not depend on what it drives. The four
 * engines (Playwright, WebDriver, native apps, Windows apps) add only how to
 * open the app, find an element, perform a step and take a screenshot.
 *
 * Shared here, so a feature added once works for every kind of test: the step
 * loop with run-from-step, optional and clean-up steps, shared steps, the
 * exception chain with retries, variables with data rows and generated data,
 * secrets, locator fallbacks and healing proposals, logs and failure triage.
 *
 * El is the driver's element handle; Scope is what a lookup needs besides the
 * target (the page, for Playwright).
 *
 * Events: 'update' (Execution) after every state change.
 */
export abstract class BaseReplayEngine<El, Deps extends BaseReplayDeps = BaseReplayDeps, Scope = void> extends EventEmitter {
  readonly execution: Execution;
  protected stopped = false;
  /** Generated data for this run (${fake.email}, ${unique}…): fresh per run, stable within it. */
  protected readonly data: DataContext;
  protected readonly row?: Record<string, string>;
  /** Variables set by API and MCP steps during this run (extract rules), usable as ${name} in later steps. */
  protected readonly runVars: Record<string, string> = {};
  /** The exception chain (step, group, test, run, workspace, built-in, default). */
  protected readonly guard: ExceptionHandler;
  /** Shared-steps groups around the running step (innermost last). */
  private groupStack: UseFlowAction[] = [];
  /** Recovery steps run without exception handling of their own (no loops). */
  protected inRecovery = 0;
  /** Steps started so far. */
  protected stepSeq = 0;

  constructor(protected readonly test: TestCase, protected readonly options: ExecutionOptions, protected readonly deps: Deps, setup: { platform: HandlerOptions['platform']; execution?: Partial<Execution> }) {
    super();
    this.data = createDataContext(options.seed || undefined);
    const rowIndex = options.dataRow ?? 0;
    this.row = test.dataRows?.length ? test.dataRows[rowIndex] : undefined;
    this.execution = {
      id: newId('exec'), testId: test.id, status: 'queued', startedAt: Date.now(), options,
      steps: pending(test.actions), logs: [], healProposals: [],
      data: { seed: this.data.seed, generated: this.data.values, ...(this.row ? { row: rowIndex, rowLabel: rowLabel(this.row, rowIndex) } : {}) },
      ...setup.execution,
    };
    this.guard = new ExceptionHandler({
      test, run: options.exceptions, workspace: deps.exceptions, builtinsOff: options.builtinHandlers === false,
      platform: setup.platform, defaultRetries: Math.max(0, options.stepRetries ?? DEFAULTS.stepRetries),
    });
  }

  // ------------------------------------------------- what each engine provides

  /** Starts the browser or app. `first` is the first step that will run. */
  protected abstract open(first: Action | undefined): Promise<void>;
  protected abstract close(): Promise<void>;
  protected abstract perform(a: Action, step: StepResult): Promise<void>;
  /** Saves a screenshot as `file` plus an extension, which it returns. `full`: lossless, for failures. */
  protected abstract capture(a: Action, file: string, full: boolean): Promise<string | undefined>;
  /** The recorded locators to try, in order; only the primary during the grace period. */
  protected abstract looks(t: ElementTarget, primaryOnly: boolean, scope: Scope): Promise<Array<Look<El>>>;
  /** Compares the element behind a fallback locator with the recorded one. */
  protected abstract identity(t: ElementTarget, sel: SelectorCandidate, el: El): Promise<IdentityVerdict>;

  // ------------------------------------------- what an engine can change or add

  /** This engine's own defaults, on top of the common ones. */
  protected get defaults(): Partial<typeof DEFAULTS> { return {}; }
  protected readonly firstPollMs: number = 100;
  protected label(sel: SelectorCandidate): string { return selectorLabel(sel); }
  /** Why a fallback's element cannot take this kind of step, if it cannot. */
  protected async unusable(_a: Action, _el: El): Promise<string | undefined> { return undefined; }
  /** Lookup errors that mean "not there yet" rather than "broken". */
  protected waitsOut(_e: unknown): boolean { return false; }
  /** Asks the AI model for the element after every recorded locator failed. */
  protected askAi?(t: ElementTarget, a: Action, failure: string, scope: Scope): Promise<AiPick<El>>;
  protected beforeAttempt(_a: Action, _counters: Counters): void {}
  protected async attemptFailed(_step: StepResult): Promise<void> {}
  /** After the last attempt, before the screenshot. */
  protected async attemptsDone(_step: StepResult): Promise<void> {}
  /** After each top-level step. */
  protected async afterStep(_a: Action, _step: StepResult): Promise<void> {}
  /** Run-level checks after the last step; returns whether the run failed. */
  protected async verdict(failed: boolean): Promise<boolean> { return failed; }
  /** After the run has its status, while the browser or app is still open. */
  protected async finish(): Promise<void> {}
  /** Passes shared steps without running them (a saved sign-in); false = run them. */
  protected async skipFlow(_a: UseFlowAction, _step: StepResult, _label: string): Promise<boolean> { return false; }
  protected async flowPassed(_a: UseFlowAction): Promise<void> {}
  protected currentUrl(a: Action): string { return a.metadata.url; }
  protected classify(message: string, type: Action['type'], step: StepResult, _seq: number): ErrorKind[] {
    return classifyError(message, type, { apiStatus: step.api?.status });
  }
  /** One recovery step of an exception rule; returns a short note. App engines can only wait. */
  protected async recoverOne(r: RecoveryStep, _a: Action, _dir: string, _label: string): Promise<string> {
    if (r.do !== 'wait') return 'skipped (web pages only)';
    await this.pause(r.ms);
    return 'done';
  }

  // --------------------------------------------------------------- basics

  protected get o() { return { ...DEFAULTS, ...this.defaults, ...this.options }; }
  protected get aiHealing() { return this.deps.ai ? (this.options.aiHealing ?? 'suggest') : 'off'; }

  stop() {
    this.stopped = true;
    this.log('warn', 'Execution stopped by user');
  }

  protected mask(s: string): string { return this.deps.vault ? this.deps.vault.mask(s) : s; }
  protected emitUpdate() { this.emit('update', this.execution); }
  protected log(level: 'info' | 'warn' | 'error', message: string) {
    this.execution.logs.push({ ts: Date.now(), level, message: this.mask(message) });
    this.emitUpdate();
  }

  /** Sleep that ends early when the run is stopped. */
  protected async pause(ms: number) {
    const until = Date.now() + ms;
    while (!this.stopped && Date.now() < until) await sleep(Math.min(50, until - Date.now()));
  }

  /**
   * Retries a check until it passes, the time is up or the run is stopped. A
   * check that throws (an element went stale) is tried again. It may answer
   * with [ok, why]; otherwise `message` says what went wrong.
   */
  protected async poll(timeout: number, check: () => Promise<boolean | [ok: boolean, why: string]>, message?: () => string) {
    const until = Date.now() + timeout;
    let delay = 100;
    let last = '';
    while (true) {
      try {
        const r = await check();
        const [ok, why] = Array.isArray(r) ? r : [r, ''];
        if (ok) return;
        last = why;
      } catch (e) { last = (e as Error).message; }
      if (Date.now() > until || this.stopped) throw new Error(message ? message() : last || 'condition not met');
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }

  /** Fills in ${variables}: values from the test, its data row, this run and earlier steps, then generated data. */
  protected value(v: string): string {
    return interpolate(v, { ...this.test.variables, ...this.row, ...this.options.variables, ...this.runVars }, this.data);
  }

  /** A secret from the vault or the environment, registered so logs and results mask it. */
  protected secret(name: string): string {
    const s = this.deps.vault?.get(name) ?? (this.deps.env ?? process.env)[name];
    if (s === undefined) throw new UnsupportedStep(`Secret ${name} is not available. Set the environment variable ${name}.`);
    this.deps.vault?.set(name, s);
    return s;
  }

  // -------------------------------------------------------------- the run

  async run(): Promise<Execution> {
    const ex = this.execution;
    const dir = path.join(this.deps.artifactsDir, ex.id);
    mkdirSync(dir, { recursive: true });
    ex.status = 'running';
    this.emitUpdate();
    const actions = this.test.actions;
    if (this.test.dataRows?.length && !this.row) {
      ex.status = 'failed';
      ex.finishedAt = Date.now();
      this.log('error', `Data row ${(this.options.dataRow ?? 0) + 1} does not exist; the test has ${this.test.dataRows.length} row(s)`);
      return ex;
    }
    if (this.row) this.log('info', `Using data ${ex.data!.rowLabel}`);

    const from = this.options.onlyStep ?? this.options.fromStep ?? 0;
    const inRange = (i: number) => (this.options.onlyStep !== undefined ? i === from : i >= from);
    try {
      await this.open(actions[from]);
      let failed = false;
      for (const [i, a] of actions.entries()) {
        const step = ex.steps[i];
        // Clean-up steps (always) still run after a failure.
        if (!inRange(i) || a.disabled || this.stopped || (failed && !this.o.continueOnFailure && !a.always)) { step.status = 'skipped'; continue; }
        if (this.o.stepDelayMs > 0 && i !== from) await this.pause(this.o.stepDelayMs);
        const ok = await this.runAny(a, step, dir, String(i + 1));
        if (!ok && !a.optional) failed = true;
        if (!this.stopped) await this.afterStep(a, step);
      }
      failed = await this.verdict(failed);
      ex.status = this.stopped ? 'stopped' : failed ? 'failed' : 'passed';
      if (this.guard.handledCount) ex.exceptionsHandled = this.guard.handledCount;
      await this.finish();
    } catch (e) {
      ex.status = this.stopped ? 'stopped' : 'failed';
      this.log('error', `Execution error: ${(e as Error).message}`);
    } finally {
      ex.finishedAt = Date.now();
      if (ex.status === 'failed' || ex.status === 'stopped') {
        try { ex.triage = triageExecution({ execution: ex, stepNames: actions.map((a) => a.name || describeAction(a)) }); } catch { /* triage is best-effort */ }
      }
      await this.close().catch(() => {});
      this.log('info', `Execution ${ex.status} in ${ex.finishedAt - ex.startedAt}ms`);
    }
    return ex;
  }

  protected runAny(a: Action, step: StepResult, dir: string, label: string): Promise<boolean> {
    return a.type === 'useFlow' ? this.runFlow(a, step, dir, label) : this.runStep(a, step, dir, label);
  }

  /**
   * Shared steps: each step of the flow runs (with its own retries and
   * screenshots) and is reported as a child of the useFlow step. A failing
   * step skips the rest of the flow, except its clean-up steps.
   */
  private async runFlow(a: UseFlowAction, step: StepResult, dir: string, label: string): Promise<boolean> {
    step.status = 'running';
    step.startedAt = Date.now();
    step.logs = [];
    const children = a.steps ?? [];
    step.children = pending(children);
    this.emitUpdate();
    if (!a.steps) {
      step.status = 'failed';
      step.error = `Shared steps "${a.flowName}" were not loaded for this run`;
      step.durationMs = 0;
      this.log('error', `Step ${label} failed: ${step.error}`);
      return false;
    }
    if (await this.skipFlow(a, step, label)) return true;
    const seq = ++this.stepSeq;
    const counters: Counters = new Map();
    let failed = false;
    let bad: StepResult | undefined;
    for (let round = 1; ; round++) {
      if (round > 1) step.children = pending(children);
      step.attempts = round;
      failed = false;
      this.groupStack.push(a);
      try {
        for (const [k, c] of children.entries()) {
          const cs = step.children[k];
          if (c.disabled || this.stopped || (failed && !c.always)) { cs.status = 'skipped'; continue; }
          const ok = await this.runAny(c, cs, dir, `${label}.${k + 1}`);
          if (!ok && !c.optional) failed = true;
        }
      } finally { this.groupStack.pop(); }
      bad = step.children.find((c) => c.status === 'failed' && !c.continued && !children[c.index]?.optional);
      if (!failed || this.stopped || this.inRecovery) break;
      // The whole group failed: rules for "the whole shared steps" (appliesTo flow) may run it again.
      const next = await this.handleFailure(a, step, {
        attempt: round, counters, dir, label, seq, scope: 'flow',
        inner: { error: bad?.error ?? 'a step failed', type: children[bad?.index ?? 0]?.type ?? 'useFlow' },
      });
      if (next === 'retry') continue;
      if (next === 'continue') step.continued = true;
      break;
    }
    step.status = failed ? 'failed' : 'passed';
    if (bad) { step.error = `Shared step ${label}.${bad.index + 1} failed: ${(bad.error ?? '').split('\n')[0]}`; step.screenshot = bad.screenshot; }
    else step.error = undefined;
    step.healed = step.children.some((c) => c.healed) || undefined;
    step.durationMs = Date.now() - step.startedAt;
    if (!failed) await this.flowPassed(a);
    return this.stepDone(a, step, label);
  }

  private async runStep(a: Action, step: StepResult, dir: string, label: string): Promise<boolean> {
    step.status = 'running';
    step.startedAt = Date.now();
    step.logs = [];
    const seq = ++this.stepSeq;
    const counters: Counters = new Map();
    this.emitUpdate();
    for (let attempt = 1; attempt === 1 || !this.stopped; attempt++) {
      step.attempts = attempt;
      this.beforeAttempt(a, counters);
      try {
        await this.perform(a, step);
        step.status = 'passed';
        step.error = undefined;
        break;
      } catch (e) {
        step.error = this.mask(cleanError(e));
        step.logs.push(`attempt ${attempt} failed: ${step.error.split('\n')[0]}`);
        await this.attemptFailed(step);
        if (e instanceof UnsupportedStep || this.stopped || this.inRecovery) break;
        const next = await this.handleFailure(a, step, { attempt, counters, dir, label, seq, scope: 'step' });
        if (next === 'retry') continue;
        if (next === 'continue') step.continued = true;
        break;
      }
    }
    if (step.status !== 'passed') step.status = 'failed';
    step.durationMs = Date.now() - step.startedAt;
    await this.attemptsDone(step);
    const failed = step.status === 'failed';
    if (this.o.screenshots === 'every-step' || (this.o.screenshots === 'on-failure' && failed)) step.screenshot = await this.shoot(a, dir, label, failed) ?? step.screenshot;
    return this.stepDone(a, step, label);
  }

  /** Logs a finished step; true when the test can go on as if it passed. */
  private stepDone(a: Action, step: StepResult, label: string): boolean {
    const passed = step.status === 'passed';
    this.log(passed ? 'info' : step.continued ? 'warn' : 'error', `Step ${label} ${step.status}${step.continued ? ' (continuing: exception rule)' : ''} (${step.durationMs}ms): ${describeAction(a)}${step.healed && a.type !== 'useFlow' ? ' [healed selector]' : ''}`);
    return passed || !!step.continued;
  }

  /** Path of a new screenshot as results show it; undefined when none could be taken. */
  private async shoot(a: Action, dir: string, name: string, full: boolean): Promise<string | undefined> {
    const ext = await this.capture(a, path.join(dir, name), full).catch(() => undefined); // the page or app is gone
    return ext && `${this.execution.id}/${name}.${ext}`;
  }

  // ------------------------------------------------------ exception chain

  /** Groups around the running step, innermost first. */
  protected groups(): UseFlowAction[] { return [...this.groupStack].reverse(); }

  /**
   * One failed attempt through the exception chain: classify it, find the
   * deciding rule, run its recovery, take its screenshot, wait its delay.
   * Returns what the step does next.
   */
  private async handleFailure(a: Action, step: StepResult, c: {
    attempt: number; counters: Counters; dir: string; label: string; seq: number; scope: 'step' | 'flow';
    /** For a group: the failing inner step (its error and type decide the kinds). */
    inner?: { error: string; type: Action['type'] };
  }): Promise<Decision['action']> {
    const message = c.inner?.error ?? step.error ?? '';
    const f: StepFailure = {
      message, kinds: this.classify(message, c.inner?.type ?? a.type, step, c.seq),
      stepType: a.type, url: this.currentUrl(a), targetText: targetText(a.target),
    };
    const d = this.guard.decide(f, a, this.groups(), c.scope, c.counters);
    // The default level failing (no retries left, no rule) is just a failure, not a handled exception.
    if (d.level === 'default' && d.action === 'fail' && !d.passedUp.length) return 'fail';
    const h: HandledException = {
      attempt: c.attempt, kinds: f.kinds, error: message.split('\n')[0].slice(0, 300), level: d.level, source: d.source,
      ruleId: d.rule.id, ruleName: d.rule.name, action: d.rule.action,
      outcome: d.action === 'retry' ? 'retried' : d.action === 'continue' ? 'continued' : 'failed',
    };
    for (const p of d.passedUp) step.logs?.push(`${p.source} rule "${p.rule.name}" passed the error up`);
    if (d.recovery.length) h.recovery = await this.recover(d.recovery, a, c.dir, c.label);
    if (d.screenshot) {
      const shot = await this.shoot(a, c.dir, `${c.label}.exception-${c.attempt}`, true);
      if (shot) h.screenshot = shot;
    }
    (step.exceptions ??= []).push(h);
    const why = `${d.source} rule "${d.rule.name}"${d.exhausted ? ' (retries used up)' : ''}`;
    if (d.action === 'retry') {
      if (d.delayMs) await this.pause(d.delayMs);
      this.log('warn', `Step ${c.label} attempt ${c.attempt} failed (${f.kinds.join(', ')}); ${c.scope === 'flow' ? 'running the shared steps again' : 'retrying'}: ${why}`);
    } else if (d.action === 'continue') {
      this.log('warn', `Step ${c.label} failed (${f.kinds.join(', ')}); continuing: ${why}`);
    } else {
      this.log('error', `Step ${c.label} failed (${f.kinds.join(', ')}); not retried: ${why}`);
    }
    return d.action;
  }

  /** Runs recovery steps; a failing one is noted and the rest still run. */
  private async recover(list: Decision['recovery'], a: Action, dir: string, label: string): Promise<string[]> {
    const out: string[] = [];
    this.inRecovery++;
    try {
      for (const [k, { step: r }] of list.entries()) {
        if (this.stopped) break;
        const note = await this.recoverOne(r, a, dir, `${label}.r${k + 1}`).catch((e) => `failed (${cleanError(e).split('\n')[0].slice(0, 200)})`);
        out.push(this.mask(`${describeRecovery(r)}: ${note}`));
      }
    } finally { this.inRecovery--; }
    return out;
  }

  // ----------------------------------------------------- finding elements

  /**
   * The one element a target names. Polls until the timeout, trying the
   * recorded locators in order; a fallback that still matches exactly the
   * recorded element heals the step and is offered as a fix. After the timeout
   * the AI model is asked (when on), then the first recognisable match of an
   * ambiguous locator is used.
   */
  protected async locate(t: ElementTarget, step: StepResult, timeoutMs: number, scope: Scope, a?: Action, field: Field = 'target'): Promise<El> {
    const start = Date.now();
    const deadline = start + timeoutMs;
    // Grace period: during page transitions a weaker fallback (e.g. css 'h1') can match the
    // *previous* page's element. Fallbacks are only considered once the primary has had time.
    const graceUntil = start + Math.min(2000, timeoutMs / 2);
    let delay = this.firstPollMs;
    while (true) {
      const tried: string[] = [];
      const ambiguous: Array<{ found: Found<El>; sel: SelectorCandidate; idx: number }> = [];
      try {
        for (const look of await this.looks(t, Date.now() < graceUntil, scope)) {
          const { sel, idx } = look;
          const found = await look.find();
          const at = tried.push(`${this.label(sel)} -> ${found.note ?? found.count}`) - 1;
          if (found.note) continue;
          if (found.one === undefined) { if (found.count > 1) ambiguous.push({ found, sel, idx }); continue; }
          let flag: string | undefined;
          if (idx > 0) {
            // A fallback must land on something this step can use, and not on a neighbour of a removed element.
            const bad = a && await this.unusable(a, found.one);
            if (bad) { tried[at] += ` (skipped: ${bad})`; continue; }
            const same = await this.identity(t, sel, found.one);
            if (!same.ok) { tried[at] += ` (not used: ${same.reason})`; continue; }
            flag = same.flag;
          }
          step.usedSelector = sel;
          step.healed = idx > 0 || !!look.viaFallback;
          if (step.healed) step.logs?.push(`primary selector failed; healed with ${this.label(sel)}`);
          if (a && idx > 0) {
            this.propose({
              actionId: a.id, stepIndex: step.index, field, source: 'fallback', selectors: [sel, ...t.selectors.filter((c) => c !== sel)], previousPrimary: t.selectors[0],
              reasoning: `Recorded fallback locator ${this.label(sel)} still matches exactly one element; the primary did not.`, ...healFlags(a.type, flag),
            });
          }
          return found.one;
        }
      } catch (e) {
        if (!this.waitsOut(e)) throw e;
        tried.push(cleanError(e).split('\n')[0]);
      }
      if (Date.now() > deadline) {
        if (a && this.aiHealing !== 'off') {
          const healed = await this.healWithAi(t, step, a, field, scope, ambiguous.length
            ? `No recorded locator matches exactly one element (first ambiguous: ${this.label(ambiguous[0].sel)}).`
            : `No recorded locator matches. Tried: ${tried.join('; ')}`);
          if (healed !== undefined) return healed;
        }
        for (const c of ambiguous) {
          // The primary still names its element, there are just several of it now: take the first.
          const first = c.idx === 0 && identifiesElement(c.sel) ? c.found.nth?.(0) : await this.firstIdentified(t, c.sel, c.found);
          if (first === undefined) { tried.push(`${this.label(c.sel)} (not used: none of its matches is the recorded element)`); continue; }
          step.usedSelector = c.sel;
          step.healed = true;
          step.logs?.push(`no unique match; using first of ${this.label(c.sel)}`);
          return first;
        }
        throw new Error(`Element not found: ${describeTarget(t)}. Tried:\n  ${tried.join('\n  ')}`);
      }
      if (this.stopped) throw new Error('stopped');
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }

  /** First match of an ambiguous locator that is recognisably the recorded element. */
  private async firstIdentified(t: ElementTarget, sel: SelectorCandidate, found: Found<El>): Promise<El | undefined> {
    // It matches several elements now, so on its own it no longer identifies one: the name has to match too.
    const weak = { ...sel, matchCount: found.count };
    for (let i = 0; i < Math.min(found.count, 25); i++) {
      const el = found.nth?.(i);
      if (el !== undefined && (await this.identity(t, weak, el).catch(() => ({ ok: false }))).ok) return el;
    }
    return undefined;
  }

  private async healWithAi(t: ElementTarget, step: StepResult, a: Action, field: Field, scope: Scope, failure: string): Promise<El | undefined> {
    if (!this.askAi) return undefined;
    const model = this.deps.ai!.name;
    this.log('info', `Step ${step.index + 1}: asking ${model} to locate the element`);
    try {
      const { el, chosen, selectors, response, riskFlags } = await this.askAi(t, a, failure, scope);
      step.usedSelector = chosen;
      step.healed = true;
      step.ai = { model, confidence: response.confidence, reasoning: response.reasoning };
      step.logs?.push(`AI healed (${Math.round(response.confidence * 100)}%): ${this.label(chosen)} - ${response.reasoning}`);
      if (riskFlags.length) {
        step.logs?.push(`AI heal flagged for review: ${riskFlags.join('; ')}`);
        this.log('warn', `Step ${step.index + 1}: AI heal flagged for review (${riskFlags.join('; ')})`);
      }
      this.propose({
        actionId: a.id, stepIndex: step.index, field, source: 'ai',
        // new verified locators first, the old ones kept as last-resort fallbacks
        selectors: [...selectors, ...t.selectors.map((s) => ({ ...s, notes: [...(s.notes ?? []), 'failed during replay'] }))].slice(0, 10),
        previousPrimary: t.selectors[0], reasoning: response.reasoning, confidence: response.confidence, model,
        ...healFlags(a.type, ...riskFlags),
      });
      return el;
    } catch (e) {
      const msg = e instanceof HealRejected ? e.message : `AI healing failed: ${(e as Error).message}`;
      step.logs?.push(msg);
      if (e instanceof HealRejected && e.response) step.ai = { model, confidence: e.response.confidence, reasoning: e.response.reasoning };
      this.log('warn', `Step ${step.index + 1}: ${msg}`);
      return undefined;
    }
  }

  private propose(p: Omit<HealProposal, 'id' | 'status'>) {
    const list = this.execution.healProposals!;
    if (list.some((x) => x.actionId === p.actionId && x.field === p.field)) return;
    // A heal inside shared steps is a fix to those shared steps.
    const flowId = this.groupStack.at(-1)?.flowId;
    list.push({ ...p, ...(flowId ? { flowId } : {}), id: newId('heal'), status: 'pending' });
    this.emitUpdate();
  }
}

const pending = (actions: Action[]): StepResult[] => actions.map((a, i) => ({ actionId: a.id, index: i, status: 'pending' }));

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function safeUrl(u: string): URL | null {
  try { return new URL(u); } catch { return null; }
}

export function cleanError(e: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String((e as Error)?.message ?? e).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2000);
}

export function describeTarget(t: ElementTarget) {
  return `${t.role ?? t.tagName.toLowerCase()}${t.accessibleName ? ` "${t.accessibleName}"` : ''}`;
}
