import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { request as playwrightRequest, type APIRequestContext, type BrowserContext, type Locator, type Page } from 'playwright';
import { expect } from '@playwright/test';
import { browserLabel, getBrowser, channelLabel } from '../recorder/browser.js';
import {
  assertKnownCheck, newId, describeAction, type Action, type ElementTarget, type Execution, type ExecutionOptions,
  type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import { buildLocator, frameRoot, selectorLabel } from '../selectors/locator.js';
import { assertNavigable } from '../net/navigation.js';
import { assertRequestAllowed, browserNetworkFromEnv, guardContext, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { SecretVault } from '../recorder/secrets.js';
import { clip, evaluate, extractValue, type ApiResponseView } from '../api/checks.js';
import type { ApiAction, ApiResult } from '../model/actions.js';
import { INJECTED } from '../recorder/RecorderSession.js';
import type { AiModel } from '../ai/types.js';
import { AiHealer, HealRejected } from '../ai/heal.js';
import type { HealProposal, SnapshotAction, UseFlowAction, VisualResult } from '../model/actions.js';
import { checkIdentity, healFlags, identifiesElement, readLiveElement, type IdentityVerdict } from './identity.js';
import { SessionCache, type SavedSession } from '../flows/sessions.js';
import { A11yCollector, a11ySummary } from '../a11y/scan.js';
import { createDataContext, interpolate, type DataContext } from '../data/generators.js';
import { rowLabel } from '../data/csv.js';
import { installNetworkRules } from '../network/rules.js';
import type { ReplayProbe } from '../bugscore/probe.js';
import type { StepEvidence } from '../triage/types.js';
import { triageExecution } from '../triage/classify.js';
import { deviceContextOptions, deviceLabel, effectiveDevice } from '../mobile/devices.js';
import { swipe } from '../mobile/touch.js';
import type { SnapshotStore } from '../visual/store.js';
import { changedRegions, comparePng } from '../visual/compare.js';
import { ExceptionHandler, describeRecovery, targetText, type Counters, type Decision } from '../exceptions/handler.js';
import { classifyError, type StepFailure } from '../exceptions/classify.js';
import type { ExceptionPolicy, HandledException, RecoveryStep } from '../exceptions/types.js';
import { safeRegExp } from '../net/safeRegex.js';
import { runMcpStep } from '../mcp/step.js';
import type { McpStepRunner } from '../mcp/service.js';

/** Baselines for visual snapshot steps. */
export interface SnapshotDeps {
  store: SnapshotStore;
  tenant: string;
  /** No baseline yet: 'save' this screenshot as the baseline (studio default) or 'fail' the step (CI default). */
  missing?: 'save' | 'fail';
  /** Overwrite every baseline with this run's screenshots (CLI --update-snapshots). */
  update?: boolean;
  /** Recorded as the author of baselines this run writes. */
  by?: string;
}

/** Auto mode lets the AI pass a visual difference as noise only up to this share of pixels (or 5x the step's limit, if larger). */
export const AUTO_NOISE_MAX_RATIO = 0.005;

export interface ReplayDeps {
  artifactsDir: string;
  vault?: SecretVault;
  /** Run against an existing page (live recording session) instead of a fresh context. */
  livePages?: Map<string, Page>;
  /** Enables stage-2 (AI) healing when set. */
  ai?: AiModel;
  /** The company MCP servers MCP tool steps call (the workspace's, or healwright.mcp.json in the CLI). */
  mcp?: McpStepRunner;
  /**
   * Folders that upload steps may read files from. The studio server sets its
   * sandboxed uploads folder, so an imported or extension-recorded test cannot
   * name an arbitrary server file (e.g. /etc/passwd) and send it to a website.
   * Unset = no restriction (local CLI runs of the user's own tests).
   */
  fileRoots?: string[];
  /** What the replay browser may reach (see src/net/browserGuard.ts). Default: BROWSER_NETWORK. */
  network?: BrowserNetworkPolicy;
  /** The live recording session emulates a touch device. */
  liveHasTouch?: boolean;
  /**
   * Saved sign-ins for shared steps marked "reuse session". Share one cache
   * across runs (the studio keeps one per tenant, the CI runner one per suite).
   * Unset = shared steps always run.
   */
  sessions?: SessionCache;
  /** Baseline store for visual snapshot steps. Without it, snapshot steps fail with an explanation. */
  snapshots?: SnapshotDeps;
  /** The workspace's exception rules and built-in handler choices (level "workspace"). */
  exceptions?: ExceptionPolicy;
  /** Watches the run from inside its browser context (healwright bug-score). */
  probe?: ReplayProbe;
}

const DEFAULTS: Required<Omit<ExecutionOptions, 'onlyStep' | 'fromStep' | 'variables' | 'aiHealing' | 'accessibility' | 'seed' | 'dataRow' | 'device' | 'browser' | 'channel' | 'environment' | 'confirmProtected' | 'network' | 'engine' | 'webdriver' | 'exceptions' | 'builtinHandlers' | 'testRetries' | 'retryOn' | 'retryDelayMs'>> = {
  stepTimeoutMs: 10_000,
  stepRetries: 1,
  continueOnFailure: false,
  screenshots: 'every-step',
  settle: 'domcontentloaded',
  headless: true,
  stepDelayMs: 0,
};

class ResolveError extends Error {}

/**
 * Executes the action model directly with Playwright (no code generation
 * round-trip), so it can report per-step status, use fallback selectors, and
 * start from any step.
 *
 * Events: 'update' (Execution) after every state change.
 */
export class ReplayEngine extends EventEmitter {
  private stopped = false;
  private context?: BrowserContext;
  private pages = new Map<string, Page>();
  /** The browser context has touch input (mobile device emulation). */
  private touch = false;
  readonly execution: Execution;
  /** Generated data for this run (${fake.email}, ${unique}…): fresh per run, stable within it. */
  private data: DataContext;
  private row?: Record<string, string>;
  /** Shared steps currently running (innermost last): heals found inside them are fixes to that flow. */
  private flowStack: string[] = [];
  /** The first useFlow step starts from a saved sign-in. */
  private reuse?: { actionId: string; key: string; session: SavedSession };
  /** Evidence seen since the last step finished; handed to the step that finishes next. */
  private evidence: StepEvidence[] = [];

  /** Variables set by API steps during this run (extract rules), usable as ${name} in later steps. */
  private runVars: Record<string, string> = {};

  /** The exception chain (step, group, test, run, workspace, built-in, default). */
  private guard: ExceptionHandler;
  /** Shared-steps groups around the running step (innermost last). */
  private groupStack: UseFlowAction[] = [];
  /** Recovery steps run without exception handling of their own (no loops). */
  private inRecovery = 0;
  /** Steps started so far, and the step during which the last unexpected dialog opened. */
  private stepSeq = 0;
  private dialogSeq = 0;
  /** A dialog the current step recorded (accept / dismiss as recorded). */
  private expectedDialog?: NonNullable<Action['signals']>['dialog'];

  constructor(private test: TestCase, private options: ExecutionOptions, private deps: ReplayDeps) {
    super();
    this.data = createDataContext(options.seed || undefined);
    const rowIndex = options.dataRow ?? 0;
    this.row = test.dataRows?.length ? test.dataRows[rowIndex] : undefined;
    // API steps can read secrets (${secret.NAME}); they are registered here so every log and result masks them.
    this.deps = { ...deps, vault: deps.vault ?? new SecretVault() };
    this.execution = {
      id: newId('exec'),
      testId: test.id,
      status: 'queued',
      startedAt: Date.now(),
      options,
      steps: test.actions.map((a, i) => ({ actionId: a.id, index: i, status: 'pending' })),
      logs: [],
      healProposals: [],
      data: {
        seed: this.data.seed, generated: this.data.values,
        ...(this.row ? { row: rowIndex, rowLabel: rowLabel(this.row, rowIndex) } : {}),
      },
      browser: deps.livePages ? 'chromium' : options.browser ?? 'chromium',
      ...(!deps.livePages && (options.browser ?? 'chromium') === 'chromium' && options.channel ? { channel: options.channel } : {}),
    };
    this.guard = new ExceptionHandler({
      test, run: options.exceptions, workspace: deps.exceptions, builtinsOff: options.builtinHandlers === false,
      platform: 'web', defaultRetries: Math.max(0, options.stepRetries ?? DEFAULTS.stepRetries),
    });
  }

  private get o() { return { ...DEFAULTS, ...this.options }; }
  private _network?: BrowserNetworkPolicy;
  private get network(): BrowserNetworkPolicy { return (this._network ??= this.deps.network ?? browserNetworkFromEnv()); }
  private get aiHealing() { return this.deps.ai ? (this.options.aiHealing ?? 'suggest') : 'off'; }
  private healer?: AiHealer;
  private a11y?: A11yCollector;
  /** False while a step still has retries left (expensive AI reviews wait for the last attempt). */
  private finalAttempt = true;

  stop() {
    this.stopped = true;
    this.log('warn', 'Execution stopped by user');
    if (!this.deps.livePages) void this.context?.close().catch(() => {});
  }

  private log(level: 'info' | 'warn' | 'error', message: string) {
    const masked = this.deps.vault ? this.deps.vault.mask(message) : message;
    this.execution.logs.push({ ts: Date.now(), level, message: masked });
    this.emitUpdate();
  }
  private emitUpdate() { this.emit('update', this.execution); }

  async run(): Promise<Execution> {
    const ex = this.execution;
    const dir = path.join(this.deps.artifactsDir, ex.id);
    mkdirSync(dir, { recursive: true });
    ex.status = 'running';
    this.emitUpdate();
    if (this.test.dataRows?.length && !this.row) {
      ex.status = 'failed';
      ex.finishedAt = Date.now();
      this.log('error', `Data row ${(this.options.dataRow ?? 0) + 1} does not exist; the test has ${this.test.dataRows.length} row(s)`);
      return ex;
    }
    if (this.row) this.log('info', `Using data ${ex.data!.rowLabel}`);

    const actions = this.test.actions;
    const indices = this.selectIndices();
    const ao = this.options.accessibility;
    if (ao && ao.mode !== 'off') {
      this.a11y = new A11yCollector(ao, (s) => (this.deps.vault ? this.deps.vault.mask(s) : s));
      this.log('info', `Accessibility checks on (${this.a11y.standard}, ${this.a11y.mode})`);
    }
    try {
      if (this.deps.livePages) {
        this.pages = new Map(this.deps.livePages);
        this.touch = !!this.deps.liveHasTouch;
      } else {
        const headed = this.o.headless === false;
        const name = this.execution.browser!;
        const channel = this.execution.channel;
        const browser = await getBrowser({ headed, browser: name, channel });
        this.execution.browserVersion = browser.version();
        if (channel) this.log('info', `Replaying in ${channelLabel(channel)} ${browser.version()}`);
        else if (name !== 'chromium') this.log('info', `Replaying in ${browserLabel(name)} ${browser.version()}`);
        if (headed) this.log('info', 'Replaying in a live browser window');
        this.reuse = this.findReusableSession(actions, indices);
        const device = effectiveDevice(this.test, this.options.device);
        const emulation = device ? deviceContextOptions(device, browser.browserType().name()) : { viewport: this.test.viewport };
        if (device) {
          this.execution.device = deviceLabel(device);
          this.log('info', `Emulating ${this.execution.device} (${emulation.viewport!.width}x${emulation.viewport!.height}, touch)`);
        }
        this.context = await browser.newContext({ ...emulation, acceptDownloads: true, ...(this.reuse ? { storageState: this.reuse.session.storageState as never } : {}) });
        this.touch = !!emulation.hasTouch;
        if (this.reuse) await this.context.addInitScript(restoreSessionStorage, this.reuse.session.sessionStorage);
        this.context.setDefaultTimeout(this.o.stepTimeoutMs);
        await guardContext(this.context, this.network);
        await this.deps.probe?.attach(this.context, this.network);
        // The recorder script is loaded only for its selector engine (used by AI healing);
        // without the recording binding it captures nothing.
        if (this.aiHealing !== 'off') await this.context.addInitScript({ content: INJECTED });
        // Network rules: the test's own, then this run's (later ones win for the same request).
        const rules = [...(this.test.network ?? []), ...(this.options.network ?? [])];
        if (rules.some((r) => !r.disabled)) {
          ex.network = await installNetworkRules(this.context, rules, (r, req) => this.log('info', `Network rule "${r.url}" (${r.action}) matched ${req.method()} ${req.url().split('?')[0]}`));
          this.log('info', `${ex.network.length} network rule(s) active`);
        }
        const page = await this.context.newPage();
        this.attach('page', page);
        // Replay from a step (or a single step) starts at the URL the step was recorded on.
        const first = actions[indices[0]];
        if (first && first.type !== 'navigate' && first.type !== 'api' && first.type !== 'mcp' && (this.options.fromStep !== undefined || this.options.onlyStep !== undefined)) {
          this.log('info', `Opening ${first.metadata.url} to start from step ${indices[0] + 1}`);
          assertNavigable(first.metadata.url, { network: this.network });
          await page.goto(first.metadata.url, { waitUntil: 'domcontentloaded' });
        }
      }
      let failed = false;
      for (let i = 0; i < actions.length; i++) {
        const step = ex.steps[i];
        if (!indices.includes(i) || actions[i].disabled) { step.status = 'skipped'; continue; }
        if (this.stopped) { step.status = 'skipped'; continue; }
        // Clean-up steps (always) still run after a failure.
        if (failed && !this.o.continueOnFailure && !actions[i].always) { step.status = 'skipped'; continue; }
        if (this.o.stepDelayMs > 0 && i !== indices[0]) await this.pause(this.o.stepDelayMs);
        const ok = await this.runAny(actions[i], step, dir, String(i + 1));
        if (!ok && !actions[i].optional) failed = true;
        if (this.deps.probe && !this.stopped) {
          const page = this.pages.get(actions[i].pageAlias) ?? this.pages.get('page');
          if (page && !page.isClosed()) await this.deps.probe.afterStep(page, i);
        }
        if (this.a11y && !this.stopped) await this.scanAfter(actions[i], step);
      }
      // "Must be called" rules: the run fails when the expected request never happened.
      for (const r of ex.network ?? []) {
        if (r.expectCalled && r.hits === 0 && !this.stopped && this.options.onlyStep === undefined) {
          failed = true;
          this.log('error', `Expected a request matching "${r.url}" but none was made`);
        }
      }
      // A saved sign-in that led to a failed run may be stale: the next run signs in for real.
      if (failed && this.reuse) { this.deps.sessions?.drop(this.reuse.key); this.log('info', 'Dropped the saved sign-in because this run failed'); }
      this.emitUpdate();
      ex.status = this.stopped ? 'stopped' : failed ? 'failed' : 'passed';
      if (this.guard.handledCount) ex.exceptionsHandled = this.guard.handledCount;
      if (this.a11y) {
        const rep = this.a11y.report();
        ex.accessibility = rep;
        this.log(rep.totals.nodes ? 'warn' : 'info', `Accessibility (${rep.standardLabel}): ${a11ySummary(rep)} across ${rep.scans.length} page scan${rep.scans.length === 1 ? '' : 's'}`);
        if (rep.failed && ex.status === 'passed') {
          ex.status = 'failed';
          this.log('error', `Accessibility gate failed: violations at or above "${rep.failOn}" impact`);
        }
      }
      // Leave a live window up briefly so the end state can be seen.
      if (this.o.headless === false && !this.deps.livePages && !this.stopped) await this.pause(1500);
    } catch (e) {
      ex.status = this.stopped ? 'stopped' : 'failed';
      this.log('error', `Execution error: ${(e as Error).message}`);
    } finally {
      ex.finishedAt = Date.now();
      if (ex.status === 'failed' || ex.status === 'stopped') {
        try { ex.triage = triageExecution({ execution: ex, stepNames: actions.map((a) => a.name || describeAction(a)) }); } catch { /* triage is best-effort */ }
      }
      if (!this.deps.livePages) await this.context?.close().catch(() => {});
      this.log('info', `Execution ${ex.status} in ${ex.finishedAt - ex.startedAt}ms`);
    }
    return ex;
  }

  /** Accessibility scan of the page the step left us on; counts what was new. */
  private async scanAfter(a: Action, step: StepResult) {
    const page = this.pages.get(a.pageAlias) ?? this.pages.get('page');
    if (!page || page.isClosed()) return;
    if (a.type === 'dragTo') this.a11y!.noteDrag();
    const before = this.a11y!.findings;
    await this.a11y!.maybeScan(page, step.index, this.a11y!.mode === 'every-step');
    const added = this.a11y!.findings - before;
    if (added > 0) { step.a11yFindings = (step.a11yFindings ?? 0) + added; this.emitUpdate(); }
  }

  /** Sleep that ends early when the run is stopped. */
  private async pause(ms: number) {
    const until = Date.now() + ms;
    while (!this.stopped && Date.now() < until) await new Promise((r) => setTimeout(r, Math.min(50, until - Date.now())));
  }

  private selectIndices(): number[] {
    const n = this.test.actions.length;
    if (this.options.onlyStep !== undefined) return [this.options.onlyStep];
    const from = this.options.fromStep ?? 0;
    return Array.from({ length: n - from }, (_, k) => k + from);
  }

  private attach(alias: string, page: Page) {
    this.pages.set(alias, page);
    page.on('dialog', (dlg) => {
      const want = this.expectedDialog;
      if (want) {
        this.expectedDialog = undefined;
        void (want.response === 'accept' ? dlg.accept(want.promptText) : dlg.dismiss()).catch(() => {});
        return;
      }
      // Not recorded: answer it (so the page does not hang), log it, and let the exception chain know.
      this.dialogSeq = this.stepSeq;
      const how = this.guard.unexpectedDialogs;
      this.log('warn', `[${alias}] unexpected ${dlg.type()} "${dlg.message().slice(0, 200)}" ${how === 'accept' ? 'accepted' : 'dismissed'}`);
      void (how === 'accept' ? dlg.accept() : dlg.dismiss()).catch(() => {});
    });
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') this.log('warn', `[${alias} console.${m.type()}] ${m.text()}`); });
    page.on('pageerror', (e) => this.log('error', `[${alias} page error] ${e.message}`));
    page.on('requestfailed', (r) => {
      const err = r.failure()?.errorText ?? '';
      this.log('warn', `[${alias} request failed] ${r.method()} ${r.url().split('?')[0]} ${err}`);
      // Aborted sub-resources are normal when a page navigates away.
      if (/ERR_ABORTED/.test(err) && r.resourceType() !== 'document') return;
      this.note({ kind: 'network', method: r.method(), url: r.url(), resourceType: r.resourceType(), errorText: err, message: `${r.method()} ${shortUrl(r.url())} failed: ${err}` });
    });
    page.on('response', (r) => {
      const status = r.status();
      const type = r.request().resourceType();
      if (status < 400 || !['document', 'xhr', 'fetch'].includes(type)) return;
      this.note({ kind: 'http', status, method: r.request().method(), url: r.url(), resourceType: type, message: `${r.request().method()} ${shortUrl(r.url())} -> ${status} ${r.statusText()}`.trim() });
    });
    page.on('console', (m) => {
      if (m.type() !== 'error' || /^Failed to load resource/.test(m.text())) return; // network failures are recorded from the response
      this.note({ kind: 'console', message: `console.error: ${m.text().split('\n')[0]}` });
    });
    page.on('pageerror', (e) => this.note({ kind: 'pageerror', message: `${e.name}: ${e.message}`.split('\n')[0] }));
  }

  /** Keeps a masked, bounded record of what the page did, for failure triage. */
  private note(e: StepEvidence) {
    if (this.evidence.length >= 30) return;
    const mask = (s: string) => (this.deps.vault ? this.deps.vault.mask(s) : s);
    const ev: StepEvidence = { ...e, message: mask(e.message).slice(0, 300) };
    if (e.url) ev.url = mask(stripQuery(e.url));
    if (this.evidence.some((x) => x.message === ev.message)) return;
    this.evidence.push(ev);
  }

  private runAny(a: Action, step: StepResult, dir: string, label: string): Promise<boolean> {
    return a.type === 'useFlow' ? this.runFlow(a, step, dir, label) : this.runStep(a, step, dir, label);
  }

  /** Key for the saved sign-in of a flow step (workspace, flow, filled-in steps, variables). */
  private sessionKey(a: UseFlowAction): string {
    return SessionCache.key({ workspaceId: this.test.projectId, flowId: a.flowId, steps: a.steps, variables: { ...this.test.variables, ...this.options.variables } });
  }

  /** A run whose first step is reusable shared steps with a saved sign-in starts from it. */
  private findReusableSession(actions: Action[], indices: number[]): ReplayEngine['reuse'] {
    if (!this.deps.sessions || this.options.onlyStep !== undefined || this.options.fromStep !== undefined) return undefined;
    const first = actions[indices.find((i) => !actions[i].disabled) ?? -1];
    if (!first || first.type !== 'useFlow' || !first.reuseSession || !first.steps) return undefined;
    const key = this.sessionKey(first);
    const session = this.deps.sessions.get(key);
    return session ? { actionId: first.id, key, session } : undefined;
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
    step.children = children.map((c, k) => ({ actionId: c.id, index: k, status: 'pending' }));
    this.emitUpdate();
    if (!a.steps) {
      step.status = 'failed';
      step.error = `Shared steps "${a.flowName}" were not loaded for this run`;
      step.durationMs = 0;
      this.log('error', `Step ${label} failed: ${step.error}`);
      return false;
    }
    if (this.reuse?.actionId === a.id) {
      const page = this.pages.get('page')!;
      try {
        assertNavigable(this.reuse.session.url);
        await page.goto(this.reuse.session.url, { waitUntil: 'domcontentloaded', timeout: this.o.stepTimeoutMs });
        for (const c of step.children) c.status = 'skipped';
        step.status = 'passed';
        step.reusedSession = true;
        step.logs.push(`reused the sign-in saved ${Math.round((Date.now() - this.reuse.session.savedAt) / 1000)}s ago`);
        step.durationMs = Date.now() - step.startedAt;
        this.log('info', `Step ${label} passed (${step.durationMs}ms): ${describeAction(a)} [reused saved sign-in]`);
        return true;
      } catch (e) {
        // Could not open the saved page: run the flow for real.
        this.log('warn', `Step ${label}: saved sign-in could not be used (${cleanError(e).split('\n')[0]}); running the shared steps`);
        this.deps.sessions?.drop(this.reuse.key);
        this.reuse = undefined;
      }
    }
    const seq = ++this.stepSeq;
    const counters: Counters = new Map();
    let failed = false;
    let bad: StepResult | undefined;
    for (let round = 1; ; round++) {
      if (round > 1) step.children = children.map((c, k) => ({ actionId: c.id, index: k, status: 'pending' }));
      step.attempts = round;
      failed = false;
      this.flowStack.push(a.flowId);
      this.groupStack.push(a);
      try {
        for (let k = 0; k < children.length; k++) {
          const c = children[k];
          const cs = step.children![k];
          if (c.disabled || this.stopped) { cs.status = 'skipped'; continue; }
          if (failed && !c.always) { cs.status = 'skipped'; continue; }
          const ok = await this.runAny(c, cs, dir, `${label}.${k + 1}`);
          if (!ok && !c.optional) failed = true;
        }
      } finally { this.flowStack.pop(); this.groupStack.pop(); }
      bad = step.children!.find((c) => c.status === 'failed' && !c.continued && !children[c.index]?.optional);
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
    step.healed = step.children!.some((c) => c.healed) || undefined;
    step.durationMs = Date.now() - step.startedAt!;
    if (!failed && a.reuseSession && this.deps.sessions && this.context && !this.deps.livePages) await this.saveSession(a);
    this.log(failed ? (step.continued ? 'warn' : 'error') : 'info', `Step ${label} ${step.status}${step.continued ? ' (continuing: exception rule)' : ''} (${step.durationMs}ms): ${describeAction(a)}`);
    return !failed || !!step.continued;
  }

  private async saveSession(a: UseFlowAction) {
    try {
      const page = this.pages.get('page');
      if (!page || page.isClosed()) return;
      const storageState = await this.context!.storageState();
      const saved: Record<string, Record<string, string>> = {};
      const origin = await page.evaluate(() => location.origin).catch(() => '');
      if (origin && origin !== 'null') {
        saved[origin] = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage).filter(([k]) => k !== '__hw_restored'))).catch(() => ({} as Record<string, string>));
      }
      this.deps.sessions!.set(this.sessionKey(a), { storageState: storageState as SavedSession['storageState'], sessionStorage: saved, url: page.url() }, a.sessionTtlMinutes);
      this.log('info', `Saved the sign-in from "${a.flowName}" for later runs`);
    } catch (e) {
      this.log('warn', `Could not save the sign-in from "${a.flowName}": ${cleanError(e).split('\n')[0]}`);
    }
  }

  private async runStep(a: Action, step: StepResult, dir: string, label = String(step.index + 1)): Promise<boolean> {
    step.status = 'running';
    step.startedAt = Date.now();
    step.logs = [];
    const seq = ++this.stepSeq;
    const counters: Counters = new Map();
    this.emitUpdate();
    for (let attempt = 1; ; attempt++) {
      step.attempts = attempt;
      // Expensive AI visual reviews wait for the attempt after which nothing retries.
      this.finalAttempt = a.type !== 'snapshot' || this.inRecovery > 0
        || !this.guard.mayRetry({ message: 'Visual change', kinds: ['visual'], stepType: a.type }, a, this.groups(), counters);
      try {
        await this.perform(a, step);
        step.status = 'passed';
        step.error = undefined;
        break;
      } catch (e) {
        step.error = this.deps.vault ? this.deps.vault.mask(cleanError(e)) : cleanError(e);
        step.logs.push(`attempt ${attempt} failed: ${step.error.split('\n')[0]}`);
        if (this.stopped || this.inRecovery) { step.status = 'failed'; break; }
        const next = await this.handleFailure(a, step, { attempt, counters, dir, label, seq, scope: 'step' });
        if (next === 'retry') continue;
        step.status = 'failed';
        if (next === 'continue') step.continued = true;
        break;
      }
    }
    step.durationMs = Date.now() - step.startedAt!;
    // Let responses to the step's last request arrive, so a failing step carries its server errors.
    if (step.status === 'failed') await new Promise((r) => setTimeout(r, 100));
    if (this.evidence.length) { step.evidence = this.evidence.slice(0, 10); this.evidence = []; }
    const page = this.pages.get(a.pageAlias) ?? this.pages.get('page');
    const shot = this.o.screenshots === 'every-step' || (this.o.screenshots === 'on-failure' && step.status === 'failed');
    if (page && shot && !page.isClosed()) {
      const file = `${label}.${step.status === 'failed' ? 'png' : 'jpg'}`;
      await page.screenshot({ path: path.join(dir, file), type: step.status === 'failed' ? 'png' : 'jpeg', quality: step.status === 'failed' ? undefined : 50, timeout: 5000 })
        .then(() => { step.screenshot = `${this.execution.id}/${file}`; })
        .catch(() => {});
    }
    this.log(step.status === 'passed' ? 'info' : step.continued ? 'warn' : 'error', `Step ${label} ${step.status}${step.continued ? ' (continuing: exception rule)' : ''} (${step.durationMs}ms): ${describeAction(a)}${step.healed ? ' [healed selector]' : ''}`);
    return step.status === 'passed' || !!step.continued;
  }

  /** Groups around the running step, innermost first. */
  private groups(): UseFlowAction[] { return [...this.groupStack].reverse(); }

  /**
   * One failed attempt through the exception chain: classify it, find the
   * deciding rule, run its recovery, take its screenshot, wait its delay.
   * Returns what the step does next.
   */
  private async handleFailure(a: Action, step: StepResult, c: {
    attempt: number; counters: Counters; dir: string; label: string; seq: number; scope: 'step' | 'flow';
    /** For a group: the failing inner step (its error and type decide the kinds). */
    inner?: { error: string; type: Action['type'] };
  }): Promise<'retry' | 'continue' | 'fail'> {
    const page = this.pages.get(a.pageAlias) ?? this.pages.get('page');
    const message = c.inner?.error ?? step.error ?? '';
    const f: StepFailure = {
      message,
      kinds: classifyError(message, c.inner?.type ?? a.type, { evidence: this.evidence, unexpectedDialog: this.dialogSeq > 0 && this.dialogSeq >= c.seq - 1, apiStatus: step.api?.status }),
      stepType: a.type,
      url: page && !page.isClosed() ? page.url() : a.metadata.url,
      targetText: targetText(a.target),
    };
    if (f.kinds.includes('dialog')) this.dialogSeq = 0; // one dialog explains one failure
    const d = this.guard.decide(f, a, this.groups(), c.scope, c.counters);
    const outcome = d.action === 'retry' ? 'retried' : d.action === 'continue' ? 'continued' : 'failed';
    // The default level failing (no retries left, no rule) is just a failure, not a handled exception.
    if (d.level === 'default' && d.action === 'fail' && !d.passedUp.length) return 'fail';
    const h: HandledException = {
      attempt: c.attempt, kinds: f.kinds, error: message.split('\n')[0].slice(0, 300), level: d.level, source: d.source,
      ruleId: d.rule.id, ruleName: d.rule.name, action: d.rule.action, outcome,
    };
    for (const p of d.passedUp) step.logs?.push(`${p.source} rule "${p.rule.name}" passed the error up`);
    if (d.recovery.length) h.recovery = await this.recover(d.recovery, a, c.dir, c.label);
    if (d.screenshot && page && !page.isClosed()) {
      const file = `${c.label}.exception-${c.attempt}.png`;
      await page.screenshot({ path: path.join(c.dir, file), timeout: 5000 }).then(() => { h.screenshot = `${this.execution.id}/${file}`; }).catch(() => {});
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
    this.emitUpdate();
    return d.action;
  }

  /** Runs recovery steps; a failing one is noted and the rest still run. */
  private async recover(list: Decision['recovery'], a: Action, dir: string, label: string): Promise<string[]> {
    const out: string[] = [];
    this.inRecovery++;
    try {
      for (const [k, { step: r }] of list.entries()) {
        if (this.stopped) break;
        try {
          const note = await this.recoverOne(r, a, dir, `${label}.r${k + 1}`);
          out.push(`${describeRecovery(r)}: ${note}`);
        } catch (e) {
          out.push(`${describeRecovery(r)}: failed (${cleanError(e).split('\n')[0].slice(0, 200)})`);
        }
      }
    } finally { this.inRecovery--; }
    return out.map((x) => (this.deps.vault ? this.deps.vault.mask(x) : x));
  }

  private async recoverOne(r: RecoveryStep, a: Action, dir: string, label: string): Promise<string> {
    const page = this.pages.get(a.pageAlias) ?? this.pages.get('page');
    if (!page || page.isClosed()) throw new Error('no open tab');
    const timeout = Math.min(a.timeoutMs ?? this.o.stepTimeoutMs, 15_000);
    switch (r.do) {
      case 'dismissOverlays': return dismissOverlays(page);
      case 'click': {
        const loc = page.locator(r.selector).first();
        if (!(await loc.count().catch(() => 0)) || !(await loc.isVisible().catch(() => false))) return 'not present';
        await loc.click({ timeout: 2000 });
        return 'clicked';
      }
      case 'pressKey': await page.keyboard.press(r.key); return 'done';
      case 'reload': await page.reload({ timeout, waitUntil: 'domcontentloaded' }); return 'done';
      case 'goBack': await page.goBack({ timeout, waitUntil: 'domcontentloaded' }); return 'done';
      case 'navigate': { const url = this.value(r.url); assertNavigable(url, { network: this.network }); await page.goto(url, { timeout, waitUntil: 'domcontentloaded' }); return 'done'; }
      case 'waitForLoad': {
        // Pages that poll or keep a socket open never go idle: wait a few seconds at most.
        const ok = await page.waitForLoadState(r.state ?? 'load', { timeout: Math.min(timeout, r.state === 'networkidle' ? 5_000 : 10_000) }).then(() => true, () => false);
        return ok ? 'done' : 'still loading, went on';
      }
      case 'wait': await this.pause(r.ms); return 'done';
      case 'runFlow': {
        if (!r.steps) throw new Error(`shared steps "${r.flowName ?? r.flowId}" were not loaded for this run (removed, or they would run themselves)`);
        const results: StepResult[] = r.steps.map((x, i) => ({ actionId: x.id, index: i, status: 'pending' }));
        let bad: StepResult | undefined;
        for (const [i, x] of r.steps.entries()) {
          if (x.disabled || this.stopped) { results[i].status = 'skipped'; continue; }
          if (bad && !x.always) { results[i].status = 'skipped'; continue; }
          const ok = await this.runAny(x, results[i], dir, `${label}.${i + 1}`);
          if (!ok && !x.optional && !bad) bad = results[i];
        }
        if (bad) throw new Error(`step ${bad.index + 1} failed: ${(bad.error ?? '').split('\n')[0]}`);
        return `${results.filter((x) => x.status === 'passed').length} step(s) passed`;
      }
    }
  }

  /** Resolve a target to a unique locator, trying fallbacks in score order. */
  async resolve(page: Page, t: ElementTarget, step: StepResult, timeoutMs: number, a?: Action, field: 'target' | 'destination' = 'target'): Promise<Locator> {
    const start = Date.now();
    const deadline = start + timeoutMs;
    // Grace period: during page transitions a weaker fallback (e.g. css 'h1') can match the
    // *previous* page's element. Fallbacks are only considered once the primary has had time.
    const graceUntil = start + Math.min(2000, timeoutMs / 2);
    const cands = t.selectors;
    let delay = 50;
    let lastCounts: string[] = [];
    while (true) {
      lastCounts = [];
      const ambiguous: Array<{ loc: Locator; sel: SelectorCandidate; idx: number }> = [];
      const hopCount = t.framePath?.length ?? 0;
      const hopChoices: number[][] = hopCount ? frameHopChoices(t) : [[]];
      const inGrace = Date.now() < graceUntil;
      for (const hopChoice of inGrace ? hopChoices.slice(0, 1) : hopChoices) {
        const root = frameRoot(page, t.framePath, hopChoice);
        for (let idx = 0; idx < (inGrace ? 1 : cands.length); idx++) {
          const sel = cands[idx];
          const loc = buildLocator(root, sel);
          let n = 0;
          try { n = await loc.count(); } catch { n = 0; }
          lastCounts.push(`${selectorLabel(sel)} -> ${n}`);
          if (n === 1) {
            // A fallback that only knows a position may now point at a neighbour of a removed element.
            const id = idx > 0 ? await this.identity(t, sel, loc) : { ok: true };
            if (!id.ok) { lastCounts[lastCounts.length - 1] += ` (not used: ${id.reason})`; continue; }
            step.usedSelector = sel;
            step.healed = idx > 0 || hopChoice.some((c) => c > 0);
            if (step.healed) {
              step.logs?.push(`primary selector failed; healed with ${selectorLabel(sel)}`);
              if (a && idx > 0) this.propose({ actionId: a.id, stepIndex: step.index, field, source: 'fallback', selectors: [sel, ...cands.filter((c) => c !== sel)], previousPrimary: cands[0], reasoning: `Recorded fallback locator ${selectorLabel(sel)} still matches exactly one element; the primary did not.`, ...healFlags(a.type, id.flag) });
            }
            return loc;
          }
          if (n > 1) ambiguous.push({ loc, sel, idx });
        }
      }
      if (Date.now() > deadline) {
        const failure = ambiguous.length
          ? `No recorded locator matches exactly one element (first ambiguous: ${selectorLabel(ambiguous[0].sel)}).`
          : `No recorded locator matches. Tried: ${lastCounts.join('; ')}`;
        if (a && this.aiHealing !== 'off') {
          const healed = await this.aiHeal(page, t, step, a, field, failure);
          if (healed) return healed;
        }
        for (const c of ambiguous) {
          // The primary still names its element, there are just several of it now: take the first, as before.
          const first = c.idx === 0 && identifiesElement(c.sel) ? c.loc.first() : await this.firstIdentified(t, c.sel, c.loc);
          if (!first) { lastCounts.push(`${selectorLabel(c.sel)} (not used: none of its matches is the recorded element)`); continue; }
          step.usedSelector = c.sel;
          step.healed = true;
          step.logs?.push(`no unique match; using first of ${selectorLabel(c.sel)}`);
          return first;
        }
        throw new ResolveError(`Element not found: ${describeTarget(t)}. Tried:\n  ${lastCounts.join('\n  ')}`);
      }
      if (this.stopped) throw new Error('stopped');
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 500);
    }
  }

  /** Compares the element behind a fallback locator with the recorded one. */
  private async identity(t: ElementTarget, sel: SelectorCandidate, loc: Locator): Promise<IdentityVerdict> {
    try {
      return checkIdentity(t, sel, await loc.evaluate(readLiveElement, undefined, { timeout: 1000 }));
    } catch (e) { return { ok: false, reason: `it could not be compared with the recorded one: ${cleanError(e).split('\n')[0]}` }; }
  }

  /** First match of an ambiguous locator that is recognisably the recorded element. */
  private async firstIdentified(t: ElementTarget, sel: SelectorCandidate, loc: Locator): Promise<Locator | null> {
    const n = Math.min(await loc.count().catch(() => 0), 25);
    // It matches several elements now, so on its own it no longer identifies one: the name has to match too.
    const weak = { ...sel, matchCount: n };
    for (let i = 0; i < n; i++) if ((await this.identity(t, weak, loc.nth(i))).ok) return loc.nth(i);
    return null;
  }

  private async aiHeal(page: Page, t: ElementTarget, step: StepResult, a: Action, field: 'target' | 'destination', failure: string): Promise<Locator | null> {
    this.healer ??= new AiHealer(this.deps.ai!);
    this.log('info', `Step ${step.index + 1}: asking ${this.deps.ai!.name} to locate the element`);
    try {
      const out = await this.healer.heal(page, t, { step: describeAction(a), actionType: a.type, failure, recordedUrl: a.metadata.url });
      step.usedSelector = out.chosen;
      step.healed = true;
      step.ai = { model: this.deps.ai!.name, confidence: out.response.confidence, reasoning: out.response.reasoning };
      step.logs?.push(`AI healed (${Math.round(out.response.confidence * 100)}%): ${selectorLabel(out.chosen)} - ${out.response.reasoning}`);
      if (out.riskFlags.length) {
        step.logs?.push(`AI heal flagged for review: ${out.riskFlags.join('; ')}`);
        this.log('warn', `Step ${step.index + 1}: AI heal flagged for review (${out.riskFlags.join('; ')})`);
      }
      this.propose({
        actionId: a.id, stepIndex: step.index, field, source: 'ai',
        // new verified locators first, the old ones kept as last-resort fallbacks
        selectors: [...out.selectors, ...t.selectors.map((s) => ({ ...s, notes: [...(s.notes ?? []), 'failed during replay'] }))].slice(0, 10),
        previousPrimary: t.selectors[0], reasoning: out.response.reasoning, confidence: out.response.confidence, model: this.deps.ai!.name,
        ...healFlags(a.type, ...out.riskFlags),
      });
      return out.locator;
    } catch (e) {
      const msg = e instanceof HealRejected ? e.message : `AI healing failed: ${(e as Error).message}`;
      step.logs?.push(msg);
      if (e instanceof HealRejected && e.response) step.ai = { model: this.deps.ai!.name, confidence: e.response.confidence, reasoning: e.response.reasoning };
      this.log('warn', `Step ${step.index + 1}: ${msg}`);
      return null;
    }
  }

  private propose(p: Omit<HealProposal, 'id' | 'status'>) {
    const list = this.execution.healProposals!;
    if (list.some((x) => x.actionId === p.actionId && x.field === p.field)) return;
    const flowId = this.flowStack[this.flowStack.length - 1];
    list.push({ ...p, ...(flowId ? { flowId } : {}), id: newId('heal'), status: 'pending' });
    this.emitUpdate();
  }

  private value(v: string): string {
    return interpolate(v, { ...this.test.variables, ...this.row, ...this.options.variables, ...this.runVars }, this.data);
  }

  /** ${variables} plus ${secret.NAME} from the vault or environment (registered for masking). */
  private valueWithSecrets(v: string): string {
    return this.value(v.replace(/\$\{secret\.(\w+)\}/g, (_m, name: string) => {
      const s = this.deps.vault!.get(name);
      if (s === undefined) throw new Error(`Secret ${name} is not available. Set the environment variable ${name}.`);
      this.deps.vault!.set(name, s);
      return s;
    }));
  }

  /**
   * API step: one HTTP request in the test's browser context (sharing the
   * page's cookies unless turned off), then the checks and extract rules.
   * Without checks, a 4xx/5xx answer fails the step.
   */
  private async api(a: ApiAction, page: Page, step: StepResult, timeout: number) {
    const mask = (s: string) => this.deps.vault!.mask(s);
    const r = a.request;
    const url = this.valueWithSecrets(r.url);
    const result: ApiResult = { method: r.method, url: mask(url), checks: [] };
    step.api = result;
    assertNavigable(url);
    await assertRequestAllowed(url, this.network);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers ?? {})) if (k.trim()) headers[k.trim()] = this.valueWithSecrets(v);
    const body = r.body !== undefined && r.body !== '' && !['GET', 'HEAD'].includes(r.method) ? this.valueWithSecrets(r.body) : undefined;
    const type = r.bodyType ?? (body !== undefined && looksJson(body) ? 'json' : 'text');
    const has = (h: string) => Object.keys(headers).some((k) => k.toLowerCase() === h);
    let ctx: APIRequestContext = page.context().request;
    let own: APIRequestContext | undefined;
    if (r.withCookies === false) ctx = own = await playwrightRequest.newContext();
    try {
      if (type === 'json' && body !== undefined && !has('content-type')) headers['content-type'] = 'application/json';
      const started = Date.now();
      const res = await ctx.fetch(url, {
        method: r.method, headers, timeout, failOnStatusCode: false,
        // In "public" mode a redirect could lead to the server's own network, past the check above.
        maxRedirects: this.network.mode === 'public' ? 0 : 5,
        ...(body === undefined ? {} : type === 'form' ? { form: Object.fromEntries(new URLSearchParams(body)) } : { data: body }),
      });
      const text = r.method === 'HEAD' ? '' : await res.text();
      const durationMs = Date.now() - started;
      const resHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers())) if (!['set-cookie', 'authorization', 'proxy-authorization'].includes(k.toLowerCase())) resHeaders[k.toLowerCase()] = mask(v);
      const contentType = resHeaders['content-type'] ?? '';
      let json: unknown;
      let isJson = false;
      if (/json/i.test(contentType) || looksJson(text)) { try { json = JSON.parse(text); isJson = true; } catch { /* not JSON */ } }
      const view: ApiResponseView = { status: res.status(), headers: resHeaders, body: text, json, isJson, durationMs };
      Object.assign(result, {
        status: res.status(), statusText: res.statusText(), durationMs, headers: resHeaders, contentType,
        body: mask(clip(text, 4096)), ...(text.length > 4096 ? { bodyTruncated: true } : {}),
      });
      for (const c of a.asserts) {
        const e = evaluate(c, view, c.expected === undefined ? undefined : this.valueWithSecrets(c.expected));
        result.checks.push({ label: mask(e.label), ok: e.ok, actual: mask(e.actual) });
      }
      if (!a.asserts.length) result.checks.push({ label: 'status < 400 (no checks set)', ok: res.status() < 400, actual: String(res.status()) });
      for (const x of a.extract ?? []) {
        const v = extractValue(x, view);
        if (v === undefined) { result.checks.push({ label: `extract ${x.variable}`, ok: false, actual: `nothing at ${x.from}${x.path ? ` ${x.path}` : ''}` }); continue; }
        this.runVars[x.variable] = v;
        (result.extracted ??= {})[x.variable] = mask(clip(v, 200));
      }
      step.logs?.push(`${r.method} ${result.url} -> ${res.status()} in ${durationMs}ms`);
      const failed = result.checks.filter((c) => !c.ok);
      if (failed.length) throw new Error(`API check${failed.length > 1 ? 's' : ''} failed: ${failed.map((c) => `${c.label} (got ${c.actual})`).join('; ')}`);
    } finally {
      await own?.dispose().catch(() => {});
    }
  }

  private async perform(a: Action, step: StepResult) {
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    const page = this.pages.get(a.pageAlias);
    if (!page) throw new Error(`Tab "${a.pageAlias}" is not open`);
    const L = (t: ElementTarget) => this.resolve(page, t, step, timeout, a, t === (a as { destination?: ElementTarget }).destination ? 'destination' : 'target');
    // Elements the test operates on must be keyboard-operable too (WCAG 2.1.1).
    const I = async (t: ElementTarget) => {
      const loc = await L(t);
      if (this.a11y) {
        const before = this.a11y.findings;
        await this.a11y.checkInteraction(loc, page, step.index, a.type);
        const added = this.a11y.findings - before;
        if (added > 0) step.a11yFindings = (step.a11yFindings ?? 0) + added;
      }
      return loc;
    };

    // Arm listeners for side-effects observed during recording.
    if (a.signals?.dialog) {
      const d = a.signals.dialog;
      // Pages this engine opened answer through attach(); a live recording session's pages do not have that listener.
      if (this.deps.livePages) page.once('dialog', (dlg) => void (d.response === 'accept' ? dlg.accept(d.promptText) : dlg.dismiss()).catch(() => {}));
      else this.expectedDialog = d;
    }
    const popup = a.signals?.popup && this.context ? this.context.waitForEvent('page', { timeout }) : null;
    const download = a.signals?.download ? page.waitForEvent('download', { timeout }) : null;

    switch (a.type) {
      case 'navigate': { const url = this.value(a.url); assertNavigable(url, { network: this.network }); await page.goto(url, { timeout, waitUntil: 'domcontentloaded' }); break; }
      case 'goBack': await page.goBack({ timeout, waitUntil: 'domcontentloaded' }); break;
      case 'goForward': await page.goForward({ timeout, waitUntil: 'domcontentloaded' }); break;
      case 'reload': await page.reload({ timeout, waitUntil: 'domcontentloaded' }); break;
      case 'click': await (await I(a.target)).click({ timeout, modifiers: a.modifiers }); break;
      case 'dblclick': await (await I(a.target)).dblclick({ timeout }); break;
      case 'rightClick': await (await L(a.target)).click({ timeout, button: 'right' }); break;
      case 'hover': await (await L(a.target)).hover({ timeout }); break;
      case 'fill': {
        let v = a.value;
        if (a.secretVariable) {
          const s = this.deps.vault?.get(a.secretVariable) ?? process.env[a.secretVariable];
          if (s === undefined) throw new Error(`Secret ${a.secretVariable} is not available. Set the environment variable ${a.secretVariable}.`);
          v = s;
        }
        await (await I(a.target)).fill(this.value(v), { timeout });
        break;
      }
      case 'clear': await (await L(a.target)).clear({ timeout }); break;
      case 'press':
        if (a.target) await (await L(a.target)).press(a.key, { timeout });
        else await page.keyboard.press(a.key);
        break;
      case 'select': await (await I(a.target)).selectOption(a.values.map((v) => this.value(v)), { timeout }); break;
      case 'check': await (await I(a.target)).check({ timeout }); break;
      case 'uncheck': await (await I(a.target)).uncheck({ timeout }); break;
      case 'setInputFiles': {
        if (!a.filePaths?.length) throw new Error(`No server-side file stored for ${a.files.join(', ')}; re-attach the file in the step editor.`);
        if (this.deps.fileRoots) {
          const roots = this.deps.fileRoots.map((r) => path.resolve(r) + path.sep);
          const outside = a.filePaths.find((f) => !roots.some((r) => path.resolve(f).startsWith(r)));
          if (outside) throw new Error(`Upload file ${path.basename(outside)} is outside the studio's uploads folder; re-attach the file in the step editor.`);
        }
        await (await L(a.target)).setInputFiles(a.filePaths, { timeout });
        break;
      }
      case 'scroll':
        if (a.target) await (await L(a.target)).evaluate((el, [x, y]) => el.scrollTo(x, y), [a.x, a.y] as const);
        else await page.evaluate(([x, y]) => window.scrollTo(x, y), [a.x, a.y] as const);
        break;
      case 'dragTo': {
        const src = await L(a.target);
        const dst = await L(a.destination);
        await src.dragTo(dst, { timeout });
        break;
      }
      case 'tap': {
        const loc = await L(a.target);
        // tap() needs a touch-enabled context; a mobile test replayed on desktop clicks instead.
        if (this.touch) await loc.tap({ timeout }); else await loc.click({ timeout });
        break;
      }
      case 'swipe': await swipe(page, a.target ? await L(a.target) : undefined, a.direction, a.distance, a.durationMs, this.touch); break;
      case 'wait':
        if (a.wait === 'timeout') await page.waitForTimeout(a.ms ?? 1000);
        else if (a.wait === 'loadState') await page.waitForLoadState(a.loadState ?? 'load', { timeout });
        else if (a.wait === 'url') await page.waitForURL(safeRegExp(a.urlPattern ?? '.*'), { timeout });
        else if (a.target) await (await L(a.target)).waitFor({ state: a.wait === 'elementHidden' ? 'hidden' : 'visible', timeout });
        break;
      case 'assert': await this.assert(a, page, step, timeout); break;
      case 'switchTab': await page.bringToFront(); break;
      case 'closeTab': await page.close(); this.pages.delete(a.pageAlias); break;
      case 'useFlow': throw new Error('Shared steps run through runFlow');
      case 'api': await this.api(a, page, step, timeout); break;
      case 'mcp': await runMcpStep(a, { runner: this.deps.mcp, fill: (v) => this.valueWithSecrets(v), mask: (v) => this.deps.vault!.mask(v), vars: this.runVars, timeoutMs: timeout, step, log: (l) => step.logs?.push(l) }); break;
      case 'snapshot': await this.snapshot(a, page, step, timeout); break;
      default: throw new Error(`Unknown step type "${(a as Action).type}"`);
    }

    if (popup) {
      const p = await popup;
      this.attach(a.signals!.popup!, p);
      await p.waitForLoadState('domcontentloaded').catch(() => {});
      this.log('info', `Popup opened as ${a.signals!.popup}`);
    }
    if (download) {
      const d = await download;
      step.logs?.push(`download: ${d.suggestedFilename()}`);
    }
    if (a.signals?.navigation && a.type !== 'navigate') {
      // The recorded action navigated: wait for the same path before the next step.
      const want = safeUrl(a.signals.navigation.url);
      if (want) {
        await page.waitForURL((u) => u.pathname === want.pathname, { timeout, waitUntil: 'commit' })
          .catch(() => step.logs?.push(`expected navigation to ${want.pathname} did not happen`));
      }
    }
    if (this.o.settle !== 'none' && (a.signals?.navigation || ['navigate', 'goBack', 'goForward', 'reload'].includes(a.type))) {
      await page.waitForLoadState(this.o.settle, { timeout }).catch(() => {});
    }
  }

  /**
   * Visual snapshot: a stable screenshot (two identical in a row), compared with
   * the baseline for this test, step and browser. Run-time copies of the
   * screenshot, the baseline and the diff go to the run's artifacts.
   */
  private async snapshot(a: SnapshotAction, page: Page, step: StepResult, timeout: number) {
    const cfg = this.deps.snapshots;
    if (!cfg) throw new Error('Visual snapshots are not set up for this run (no baseline store).');
    const browser = this.execution.browser ?? 'chromium';
    const max = a.maxDiffRatio ?? 0.001;
    const subject = a.target ? await this.resolve(page, a.target, step, timeout, a) : page;
    const mask = (a.masks ?? []).filter((m) => m.selectors[0]).map((m) => buildLocator(frameRoot(page, m.framePath), m.selectors[0]));
    // Focus rings come from whichever element an earlier step left focused, and
    // whether they paint at all depends on window focus, so they are hidden too.
    const style = ':focus, :focus-visible { outline: none !important; }';
    const shot = () => subject.screenshot({ animations: 'disabled', caret: 'hide', style, mask, timeout, scale: 'css', ...(a.target ? {} : { fullPage: !!a.fullPage }) });
    let png = await shot();
    for (let i = 0; i < 3; i++) {
      await page.waitForTimeout(150);
      const next = await shot();
      if (next.equals(png)) break;
      png = next;
    }
    const n = step.index + 1;
    const dir = path.join(this.deps.artifactsDir, this.execution.id);
    const save = (name: string, data: Buffer) => { writeFileSync(path.join(dir, name), data); return `${this.execution.id}/${name}`; };
    const v: VisualResult = { status: 'match', browser, actual: save(`${n}.actual.png`, png), maxDiffRatio: max };
    step.visual = v;
    const key = { tenant: cfg.tenant, testId: this.test.id, actionId: a.id, browser };
    const base = await cfg.store.get(key);
    if (!base || cfg.update) {
      if (cfg.update || (cfg.missing ?? 'save') === 'save') {
        await cfg.store.put(key, png, { by: cfg.by ?? 'auto', fromExecution: this.execution.id });
        v.status = base ? 'updated' : 'new';
        step.logs?.push(base ? `baseline updated (${browser})` : `no baseline yet: this screenshot is now the ${browser} baseline`);
        return;
      }
      v.status = 'missing';
      throw new Error(`No ${browser} baseline for this snapshot yet. Run it in the studio and approve the screenshot, or run healwright with --update-snapshots.`);
    }
    v.baseline = save(`${n}.baseline.png`, base);
    const r = comparePng(base, png, { colorThreshold: a.colorThreshold });
    v.diffPixels = r.diffPixels;
    v.diffRatio = Math.round(r.ratio * 1e6) / 1e6;
    if (r.sizeChanged) v.sizeChanged = true;
    if (r.ratio <= max) { v.status = 'match'; return; }
    v.status = 'changed';
    v.diff = save(`${n}.diff.png`, r.diffPng);
    v.regions = r.sizeChanged ? [] : changedRegions(r.diffPng);
    const ai = this.deps.ai;
    if (ai?.reviewVisual && this.aiHealing !== 'off' && this.finalAttempt) {
      try {
        this.log('info', `Step ${n}: asking ${ai.name} whether the visual difference is a real change`);
        const res = await ai.reviewVisual({
          step: describeAction(a), url: page.url(), diffRatio: v.diffRatio, maxDiffRatio: max, sizeChanged: r.sizeChanged, regions: v.regions,
          images: { baseline: base.toString('base64'), actual: png.toString('base64'), diff: r.diffPng.toString('base64') },
        });
        const confidence = Math.min(1, Math.max(0, Number(res.confidence) || 0));
        v.ai = { verdict: res.verdict === 'noise' ? 'noise' : 'change', confidence, reasoning: String(res.reasoning).slice(0, 1000), changes: (res.changes ?? []).slice(0, 10).map((c) => String(c).slice(0, 200)), model: ai.name };
      } catch (e) {
        step.logs?.push(`AI visual review failed: ${(e as Error).message}`);
      }
    }
    // Auto mode may pass small, confidently-noise differences; a resized page or a big change always needs a person.
    if (v.ai?.verdict === 'noise' && v.ai.confidence >= 0.85 && this.aiHealing === 'auto' && !r.sizeChanged && r.ratio <= Math.max(AUTO_NOISE_MAX_RATIO, max * 5)) {
      v.passedAsNoise = true;
      step.logs?.push(`visual difference ${pct(r.ratio)} passed as noise by ${v.ai.model}: ${v.ai.reasoning}`);
      this.log('warn', `Step ${n}: visual difference of ${pct(r.ratio)} judged as noise by ${v.ai.model}; the baseline was not changed`);
      return;
    }
    const why = v.ai ? ` AI review: ${v.ai.verdict === 'noise' ? 'probably noise' : 'real change'} (${Math.round(v.ai.confidence * 100)}%): ${v.ai.reasoning}` : '';
    throw new Error(r.sizeChanged
      ? `Visual change: the screenshot size changed from the baseline.${why}`
      : `Visual change: ${pct(r.ratio)} of pixels differ (limit ${pct(max)}).${why}`);
  }

  private async assert(a: Extract<Action, { type: 'assert' }>, page: Page, step: StepResult, timeout: number) {
    const as = a.assertion;
    assertKnownCheck(as);
    const val = (s?: string) => (as.regex ? new RegExp(s ?? '') : this.value(s ?? ''));
    if (as.kind === 'url') { const m = expect.configure({ timeout })(page); await (as.negate ? m.not : m).toHaveURL(val(as.expected)); return; }
    if (as.kind === 'title') { const m = expect.configure({ timeout })(page); await (as.negate ? m.not : m).toHaveTitle(val(as.expected)); return; }
    if (!a.target) throw new Error('Assertion has no target element');
    // For "hidden"/negated checks the element may legitimately be gone: do not fail resolution.
    let loc: Locator;
    if (as.kind === 'hidden' || as.negate || as.kind === 'count') {
      loc = buildLocator(frameRoot(page, a.target.framePath), a.target.selectors[0]);
      step.usedSelector = a.target.selectors[0];
    } else loc = await this.resolve(page, a.target, step, timeout, a);
    const base = expect.configure({ timeout })(loc);
    const m = as.negate ? base.not : base;
    switch (as.kind) {
      case 'visible': await m.toBeVisible(); break;
      case 'hidden': await m.toBeHidden(); break;
      case 'enabled': await m.toBeEnabled(); break;
      case 'disabled': await m.toBeDisabled(); break;
      case 'checked': await m.toBeChecked(); break;
      case 'containsText': await m.toContainText(val(as.expected)); break;
      case 'hasText': await m.toHaveText(val(as.expected)); break;
      case 'value': await m.toHaveValue(val(as.expected)); break;
      case 'attribute': await m.toHaveAttribute(as.attribute ?? '', val(as.expected)); break;
      case 'count': await m.toHaveCount(Number(as.expected ?? 0)); break;
    }
  }
}

/** Init script: puts saved sessionStorage back for its origin, once per tab, before the page's own scripts. */
function restoreSessionStorage(saved: Record<string, Record<string, string>>) {
  try {
    const entries = saved[location.origin];
    if (!entries || sessionStorage.getItem('__hw_restored') === '1') return;
    for (const [k, v] of Object.entries(entries)) sessionStorage.setItem(k, v);
    sessionStorage.setItem('__hw_restored', '1');
  } catch { /* storage blocked */ }
}

function stripQuery(u: string): string {
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return u.split(/[?#]/)[0]; }
}

function shortUrl(u: string): string {
  try { const x = new URL(u); return x.pathname.length > 80 ? x.pathname.slice(0, 79) + '…' : x.pathname; } catch { return u.split(/[?#]/)[0].slice(0, 80); }
}

const looksJson = (s: string) => /^\s*[[{]/.test(s);
const pct = (r: number) => `${(r * 100).toFixed(r < 0.01 ? 2 : 1)}%`;

function safeUrl(u: string): URL | null {
  try { return new URL(u); } catch { return null; }
}

function frameHopChoices(t: ElementTarget): number[][] {
  // Primary choice for every hop first, then try each hop's fallbacks one at a time.
  const hops = t.framePath ?? [];
  const out: number[][] = [hops.map(() => 0)];
  hops.forEach((h, i) => { for (let k = 1; k < Math.min(h.selectors.length, 3); k++) { const c = hops.map(() => 0); c[i] = k; out.push(c); } });
  return out;
}

function describeTarget(t: ElementTarget) {
  return `${t.role ?? t.tagName.toLowerCase()}${t.accessibleName ? ` "${t.accessibleName}"` : ''}`;
}

function cleanError(e: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String((e as Error)?.message ?? e).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2000);
}

/**
 * Closes what usually covers a page: presses Escape, then clicks up to three
 * close / "no thanks" / reject buttons that sit inside a dialog, a fixed or
 * sticky layer, or a container named like a modal, popup or banner ("Accept"
 * and "OK" only inside a cookie or consent banner). Buttons in the page's
 * normal flow are never clicked.
 */
async function dismissOverlays(page: Page): Promise<string> {
  await page.keyboard.press('Escape').catch(() => {});
  const marked: string[] = await page.evaluate(() => {
    // Buttons that only close something. "Accept"/"OK"-style buttons are clicked only inside a
    // cookie or consent banner: in an app's own modal they could confirm a real action.
    const closeRe = /^(close|close dialog|close popup|dismiss|no,? thanks|not now|maybe later|skip|got it|reject( all)?|decline|×|✕|✖|x)$/i;
    const consentRe = /^(ok|okay|accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree)$/i;
    const layer = (el: Element) => {
      let isLayer = false;
      let consent = false;
      for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
        const cs = getComputedStyle(e);
        const name = String(e.getAttribute('class') ?? '') + ' ' + (e.id ?? '') + ' ' + (e.getAttribute('aria-label') ?? '');
        if (/cookie|consent|gdpr|privacy/i.test(name)) consent = true;
        if (cs.position === 'fixed' || cs.position === 'sticky' || e.tagName === 'DIALOG') isLayer = true;
        const role = e.getAttribute('role');
        if (role === 'dialog' || role === 'alertdialog' || e.getAttribute('aria-modal') === 'true') isLayer = true;
        if (/modal|popup|pop-up|overlay|cookie|consent|banner|newsletter|lightbox|interstitial/i.test(name)) isLayer = true;
      }
      return { isLayer, consent };
    };
    const out: string[] = [];
    document.querySelectorAll('[data-hw-dismiss]').forEach((e) => e.removeAttribute('data-hw-dismiss'));
    for (const el of Array.from(document.querySelectorAll('button, [role=button], a, input[type=button], input[type=submit], [aria-label], .close, [data-dismiss], [data-bs-dismiss]'))) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none') continue;
      const label = (el.getAttribute('aria-label') || (el as HTMLInputElement).value || el.textContent || '').trim().replace(/\s+/g, ' ');
      const where = layer(el);
      if (!where.isLayer) continue;
      const closeish = closeRe.test(label) || /^(close|dismiss)\b/i.test(el.getAttribute('aria-label') ?? '') || el.matches('[data-dismiss], [data-bs-dismiss], .close, .modal-close');
      if (!closeish && !(where.consent && consentRe.test(label))) continue;
      el.setAttribute('data-hw-dismiss', String(out.length));
      out.push(label.slice(0, 40) || el.tagName.toLowerCase());
      if (out.length >= 3) break;
    }
    return out;
  }).catch(() => [] as string[]);
  const clicked: string[] = [];
  for (let i = 0; i < marked.length; i++) {
    const loc = page.locator(`[data-hw-dismiss="${i}"]`);
    if (await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 1500 }).then(() => clicked.push(marked[i]), () => {});
    }
  }
  await page.evaluate(() => document.querySelectorAll('[data-hw-dismiss]').forEach((e) => e.removeAttribute('data-hw-dismiss'))).catch(() => {});
  return clicked.length ? `pressed Escape, clicked ${clicked.map((c) => `"${c}"`).join(', ')}` : 'pressed Escape (no close button found)';
}
