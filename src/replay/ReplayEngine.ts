import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { request as playwrightRequest, type APIRequestContext, type BrowserContext, type Locator, type Page } from 'playwright';
import { browserLabel, getBrowser, channelLabel } from '../recorder/browser.js';
import {
  describeAction, type Action, type ElementTarget, type ExecutionOptions, type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import { checkElement, checkPage } from './check.js';
import { buildLocator, frameRoot } from '../selectors/locator.js';
import { assertNavigable } from '../net/navigation.js';
import { assertRequestAllowed, browserNetworkFromEnv, guardContext, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { SecretVault } from '../recorder/secrets.js';
import { clip, evaluate, extractValue, type ApiResponseView } from '../api/checks.js';
import type { ApiAction, ApiResult } from '../model/actions.js';
import { INJECTED } from '../recorder/RecorderSession.js';
import { AiHealer } from '../ai/heal.js';
import type { SnapshotAction, UseFlowAction, VisualResult } from '../model/actions.js';
import { checkIdentity, readLiveElement, type IdentityVerdict } from './identity.js';
import { SessionCache, type SavedSession } from '../flows/sessions.js';
import { A11yCollector, a11ySummary } from '../a11y/scan.js';
import { installNetworkRules } from '../network/rules.js';
import type { ReplayProbe } from '../bugscore/probe.js';
import type { StepEvidence } from '../triage/types.js';
import { deviceContextOptions, deviceLabel, effectiveDevice } from '../mobile/devices.js';
import { swipe } from '../mobile/touch.js';
import type { SnapshotStore } from '../visual/store.js';
import { changedRegions, comparePng } from '../visual/compare.js';
import type { Counters } from '../exceptions/handler.js';
import { classifyError } from '../exceptions/classify.js';
import type { ErrorKind, RecoveryStep } from '../exceptions/types.js';
import { safeRegExp } from '../net/safeRegex.js';
import { runMcpStep } from '../mcp/step.js';
import type { McpStepRunner } from '../mcp/service.js';
import { BaseReplayEngine, cleanError, safeUrl, type AiPick, type BaseReplayDeps, type Look } from './BaseReplayEngine.js';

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

export interface ReplayDeps extends BaseReplayDeps {
  /** Run against an existing page (live recording session) instead of a fresh context. */
  livePages?: Map<string, Page>;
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
  /** Watches the run from inside its browser context (healwright bug-score). */
  probe?: ReplayProbe;
}

/**
 * Replays web tests with Playwright, straight from the action model (no code
 * generation round-trip). The run itself is in BaseReplayEngine; here are the
 * browser, its tabs and evidence, and the web-only parts: network rules,
 * accessibility scans, visual snapshots, API steps, saved sign-ins and AI
 * healing over the page.
 */
export class ReplayEngine extends BaseReplayEngine<Locator, ReplayDeps & { vault: SecretVault }, Page> {
  private context?: BrowserContext;
  private pages = new Map<string, Page>();
  /** The browser context has touch input (mobile device emulation). */
  private touch = false;
  /** The first useFlow step starts from a saved sign-in. */
  private reuse?: { actionId: string; key: string; session: SavedSession };
  /** Evidence seen since the last step finished; handed to the step that finishes next. */
  private evidence: StepEvidence[] = [];
  /** The step during which the last unexpected dialog opened. */
  private dialogSeq = 0;
  /** A dialog the current step recorded (accept / dismiss as recorded). */
  private expectedDialog?: NonNullable<Action['signals']>['dialog'];
  private healer?: AiHealer;
  private a11y?: A11yCollector;
  /** False while a step still has retries left (expensive AI reviews wait for the last attempt). */
  private finalAttempt = true;
  protected override readonly firstPollMs = 50;

  constructor(test: TestCase, options: ExecutionOptions, deps: ReplayDeps) {
    // API steps can read secrets (${secret.NAME}); they are registered in the vault so every log and result masks them.
    super(test, options, { ...deps, vault: deps.vault ?? new SecretVault() }, {
      platform: 'web',
      execution: {
        browser: deps.livePages ? 'chromium' : options.browser ?? 'chromium',
        ...(!deps.livePages && (options.browser ?? 'chromium') === 'chromium' && options.channel ? { channel: options.channel } : {}),
      },
    });
  }

  private _network?: BrowserNetworkPolicy;
  private get network(): BrowserNetworkPolicy { return (this._network ??= this.deps.network ?? browserNetworkFromEnv()); }

  /** The step's tab, or the main one. */
  private pageOf(a: Action): Page | undefined {
    const page = this.pages.get(a.pageAlias) ?? this.pages.get('page');
    return page && !page.isClosed() ? page : undefined;
  }

  override stop() {
    super.stop();
    if (!this.deps.livePages) void this.context?.close().catch(() => {});
  }

  protected async open(first: Action | undefined) {
    const ex = this.execution;
    const ao = this.options.accessibility;
    if (ao && ao.mode !== 'off') {
      this.a11y = new A11yCollector(ao, (s) => this.mask(s));
      this.log('info', `Accessibility checks on (${this.a11y.standard}, ${this.a11y.mode})`);
    }
    if (this.deps.livePages) {
      this.pages = new Map(this.deps.livePages);
      this.touch = !!this.deps.liveHasTouch;
      return;
    }
    const headed = this.o.headless === false;
    const name = ex.browser!;
    const channel = ex.channel;
    const browser = await getBrowser({ headed, browser: name, channel });
    ex.browserVersion = browser.version();
    if (channel) this.log('info', `Replaying in ${channelLabel(channel)} ${browser.version()}`);
    else if (name !== 'chromium') this.log('info', `Replaying in ${browserLabel(name)} ${browser.version()}`);
    if (headed) this.log('info', 'Replaying in a live browser window');
    this.reuse = this.findReusableSession();
    const device = effectiveDevice(this.test, this.options.device);
    const emulation = device ? deviceContextOptions(device, browser.browserType().name()) : { viewport: this.test.viewport };
    if (device) {
      ex.device = deviceLabel(device);
      this.log('info', `Emulating ${ex.device} (${emulation.viewport!.width}x${emulation.viewport!.height}, touch)`);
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
    if (first && first.type !== 'navigate' && first.type !== 'api' && first.type !== 'mcp' && (this.options.fromStep !== undefined || this.options.onlyStep !== undefined)) {
      this.log('info', `Opening ${first.metadata.url} to start from step ${this.test.actions.indexOf(first) + 1}`);
      assertNavigable(first.metadata.url, { network: this.network });
      await page.goto(first.metadata.url, { waitUntil: 'domcontentloaded' });
    }
  }

  protected async close() {
    if (!this.deps.livePages) await this.context?.close();
  }

  protected override async afterStep(a: Action, step: StepResult) {
    const page = this.pageOf(a);
    if (!page) return;
    await this.deps.probe?.afterStep(page, step.index);
    if (this.a11y) await this.scanAfter(a, page, step);
  }

  protected override async verdict(failed: boolean) {
    // "Must be called" rules: the run fails when the expected request never happened.
    for (const r of this.execution.network ?? []) {
      if (r.expectCalled && r.hits === 0 && !this.stopped && this.options.onlyStep === undefined) {
        failed = true;
        this.log('error', `Expected a request matching "${r.url}" but none was made`);
      }
    }
    // A saved sign-in that led to a failed run may be stale: the next run signs in for real.
    if (failed && this.reuse) { this.deps.sessions?.drop(this.reuse.key); this.log('info', 'Dropped the saved sign-in because this run failed'); }
    this.emitUpdate();
    return failed;
  }

  protected override async finish() {
    const ex = this.execution;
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
  }

  /** Accessibility scan of the page the step left us on; counts what was new. */
  private async scanAfter(a: Action, page: Page, step: StepResult) {
    if (a.type === 'dragTo') this.a11y!.noteDrag();
    const before = this.a11y!.findings;
    await this.a11y!.maybeScan(page, step.index, this.a11y!.mode === 'every-step');
    const added = this.a11y!.findings - before;
    if (added > 0) { step.a11yFindings = (step.a11yFindings ?? 0) + added; this.emitUpdate(); }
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
    const ev: StepEvidence = { ...e, message: this.mask(e.message).slice(0, 300) };
    if (e.url) ev.url = this.mask(stripQuery(e.url));
    if (this.evidence.some((x) => x.message === ev.message)) return;
    this.evidence.push(ev);
  }

  /** Key for the saved sign-in of a flow step (workspace, flow, filled-in steps, variables). */
  private sessionKey(a: UseFlowAction): string {
    return SessionCache.key({ workspaceId: this.test.projectId, flowId: a.flowId, steps: a.steps, variables: { ...this.test.variables, ...this.options.variables } });
  }

  /** A run whose first step is reusable shared steps with a saved sign-in starts from it. */
  private findReusableSession(): ReplayEngine['reuse'] {
    if (!this.deps.sessions || this.options.onlyStep !== undefined || this.options.fromStep !== undefined) return undefined;
    const first = this.test.actions.find((a) => !a.disabled);
    if (!first || first.type !== 'useFlow' || !first.reuseSession || !first.steps) return undefined;
    const key = this.sessionKey(first);
    const session = this.deps.sessions.get(key);
    return session ? { actionId: first.id, key, session } : undefined;
  }

  /** Starts from the saved sign-in instead of running the shared steps that sign in. */
  protected override async skipFlow(a: UseFlowAction, step: StepResult, label: string): Promise<boolean> {
    if (this.reuse?.actionId !== a.id) return false;
    const { session, key } = this.reuse;
    try {
      assertNavigable(session.url);
      await this.pages.get('page')!.goto(session.url, { waitUntil: 'domcontentloaded', timeout: this.o.stepTimeoutMs });
      for (const c of step.children!) c.status = 'skipped';
      step.status = 'passed';
      step.reusedSession = true;
      step.logs!.push(`reused the sign-in saved ${Math.round((Date.now() - session.savedAt) / 1000)}s ago`);
      step.durationMs = Date.now() - step.startedAt!;
      this.log('info', `Step ${label} passed (${step.durationMs}ms): ${describeAction(a)} [reused saved sign-in]`);
      return true;
    } catch (e) {
      // Could not open the saved page: run the flow for real.
      this.log('warn', `Step ${label}: saved sign-in could not be used (${cleanError(e).split('\n')[0]}); running the shared steps`);
      this.deps.sessions?.drop(key);
      this.reuse = undefined;
      return false;
    }
  }

  /** Keeps the sign-in a reusable flow just made, for later runs. */
  protected override async flowPassed(a: UseFlowAction) {
    if (!a.reuseSession || !this.deps.sessions || !this.context || this.deps.livePages) return;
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

  protected override beforeAttempt(a: Action, counters: Counters) {
    // Expensive AI visual reviews wait for the attempt after which nothing retries.
    this.finalAttempt = a.type !== 'snapshot' || this.inRecovery > 0
      || !this.guard.mayRetry({ message: 'Visual change', kinds: ['visual'], stepType: a.type }, a, this.groups(), counters);
  }

  protected override async attemptsDone(step: StepResult) {
    // Let responses to the step's last request arrive, so a failing step carries its server errors.
    if (step.status === 'failed') await new Promise((r) => setTimeout(r, 100));
    if (this.evidence.length) { step.evidence = this.evidence.slice(0, 10); this.evidence = []; }
  }

  protected async capture(a: Action, file: string, full: boolean) {
    const ext = full ? 'png' : 'jpg';
    const page = this.pageOf(a);
    if (!page) return undefined;
    await page.screenshot({ path: `${file}.${ext}`, type: full ? 'png' : 'jpeg', quality: full ? undefined : 50, timeout: 5000 });
    return ext;
  }

  protected override currentUrl(a: Action) { return this.pageOf(a)?.url() ?? a.metadata.url; }

  protected override classify(message: string, type: Action['type'], step: StepResult, seq: number): ErrorKind[] {
    const kinds = classifyError(message, type, { evidence: this.evidence, unexpectedDialog: this.dialogSeq > 0 && this.dialogSeq >= seq - 1, apiStatus: step.api?.status });
    if (kinds.includes('dialog')) this.dialogSeq = 0; // one dialog explains one failure
    return kinds;
  }

  protected override async recoverOne(r: RecoveryStep, a: Action, dir: string, label: string): Promise<string> {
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

  protected async looks(t: ElementTarget, primaryOnly: boolean, page: Page): Promise<Array<Look<Locator>>> {
    const hops = t.framePath?.length ? frameHopChoices(t) : [[]];
    return (primaryOnly ? hops.slice(0, 1) : hops).flatMap((hop) => {
      const root = frameRoot(page, t.framePath, hop);
      return (primaryOnly ? t.selectors.slice(0, 1) : t.selectors).map((sel, idx) => ({
        sel, idx, viaFallback: hop.some((c) => c > 0),
        find: async () => {
          const loc = buildLocator(root, sel);
          const count = await loc.count().catch(() => 0);
          return { count, one: count === 1 ? loc : undefined, nth: (i: number) => loc.nth(i) };
        },
      }));
    });
  }

  protected async identity(t: ElementTarget, sel: SelectorCandidate, loc: Locator): Promise<IdentityVerdict> {
    try {
      return checkIdentity(t, sel, await loc.evaluate(readLiveElement, undefined, { timeout: 1000 }));
    } catch (e) { return { ok: false, reason: `it could not be compared with the recorded one: ${cleanError(e).split('\n')[0]}` }; }
  }

  protected override async askAi(t: ElementTarget, a: Action, failure: string, page: Page): Promise<AiPick<Locator>> {
    this.healer ??= new AiHealer(this.deps.ai!);
    const { locator, ...pick } = await this.healer.heal(page, t, { step: describeAction(a), actionType: a.type, failure, recordedUrl: a.metadata.url });
    return { el: locator, ...pick };
  }

  /** ${variables} plus ${secret.NAME} from the vault or environment (registered for masking). */
  private valueWithSecrets(v: string): string {
    return this.value(v.replace(/\$\{secret\.(\w+)\}/g, (_m, name: string) => {
      const s = this.deps.vault.get(name);
      if (s === undefined) throw new Error(`Secret ${name} is not available. Set the environment variable ${name}.`);
      this.deps.vault.set(name, s);
      return s;
    }));
  }

  /**
   * API step: one HTTP request in the test's browser context (sharing the
   * page's cookies unless turned off), then the checks and extract rules.
   * Without checks, a 4xx/5xx answer fails the step.
   */
  private async api(a: ApiAction, page: Page, step: StepResult, timeout: number) {
    const mask = (s: string) => this.deps.vault.mask(s);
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

  protected async perform(a: Action, step: StepResult) {
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    const page = this.pages.get(a.pageAlias);
    if (!page) throw new Error(`Tab "${a.pageAlias}" is not open`);
    const L = (t: ElementTarget) => this.locate(t, step, timeout, page, a, t === (a as { destination?: ElementTarget }).destination ? 'destination' : 'target');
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
        const field = await I(a.target);
        if (a.secretVariable) {
          let s = this.deps.vault.get(a.secretVariable) ?? process.env[a.secretVariable];
          // A remembered password is only typed into a page (or frame) of the site it was recorded on.
          if (s === undefined && this.deps.vault.isBound(a.secretVariable)) {
            const frame = await (await field.elementHandle({ timeout }))?.ownerFrame();
            const url = frame?.url() ?? '';
            s = this.deps.vault.valueFor(a.secretVariable, url);
            if (s === undefined) throw new Error(`Secret ${a.secretVariable} is not available here: it was remembered for another site than ${url.split(/[?#]/)[0] || 'this page'}.`);
          }
          if (s === undefined) throw new Error(`Secret ${a.secretVariable} is not available. Set the environment variable ${a.secretVariable}.`);
          v = s;
        }
        await field.fill(this.value(v), { timeout });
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
      case 'mcp': await runMcpStep(a, { runner: this.deps.mcp, fill: (v) => this.valueWithSecrets(v), mask: (v) => this.deps.vault.mask(v), vars: this.runVars, timeoutMs: timeout, step, log: (l) => step.logs?.push(l) }); break;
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
    const subject = a.target ? await this.locate(a.target, step, timeout, page, a) : page;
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
    const value = (v: string) => this.value(v);
    if (await checkPage(page, as, value, timeout)) return;
    if (!a.target) throw new Error('Assertion has no target element');
    // For "hidden"/negated checks the element may legitimately be gone: do not fail resolution.
    let loc: Locator;
    if (as.kind === 'hidden' || as.negate || as.kind === 'count') {
      loc = buildLocator(frameRoot(page, a.target.framePath), a.target.selectors[0]);
      step.usedSelector = a.target.selectors[0];
    } else loc = await this.locate(a.target, step, timeout, page, a);
    await checkElement(loc, as, value, timeout);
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

function frameHopChoices(t: ElementTarget): number[][] {
  // Primary choice for every hop first, then try each hop's fallbacks one at a time.
  const hops = t.framePath ?? [];
  const out: number[][] = [hops.map(() => 0)];
  hops.forEach((h, i) => { for (let k = 1; k < Math.min(h.selectors.length, 3); k++) { const c = hops.map(() => 0); c[i] = k; out.push(c); } });
  return out;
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
