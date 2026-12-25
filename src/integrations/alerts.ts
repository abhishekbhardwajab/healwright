import { CATEGORY_LABEL } from '../triage/types.js';
import { newId } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import { flakyRanking } from '../insights/analytics.js';
import type { RunBatch, RunRecord } from '../insights/types.js';
import type { HttpClient } from './http.js';
import { plural } from './format.js';
import { openSecrets } from './secrets.js';
import { buildBugReport } from '../bugs/report.js';
import { templateDraft } from '../defects/draft.js';
import type { Alert, AlertHeal, AlertKind, AlertTest, AlertVisual, StyledIssue, Delivery, DeliveryResult, Integration, IntegrationProvider, PublicIntegration } from './types.js';

const MIN = 60_000;
const DAY = 86_400_000;
/** History looked at to decide whether a failure is flaky. */
export const FLAKY_LOOKBACK_DAYS = 14;
/** Flaky score (share of recent runs with flaky signals) at which a failure counts as flaky rather than real. */
export const FLAKY_SCORE_THRESHOLD = 0.2;

export interface AlertServiceOptions {
  /** false: the workspace switched alerts off, so nothing is sent. */
  allowed?: (workspaceId: string) => boolean;
  store: Store;
  tenant: string;
  keys: KeyProvider;
  http: HttpClient;
  providers: IntegrationProvider[];
  /** A provider filed an issue for a failing test (Jira). Server logs learn from it (src/logs). */
  onIssueFiled?: (workspaceId: string, test: AlertTest, issueKey: string, issueUrl?: string) => void;
  /** The studio's public address, for "Open dashboard" links. */
  publicUrl?: string;
  /** Waits between delivery attempts. Default [2 s, 10 s] (three attempts). */
  retryDelaysMs?: number[];
  /** Where delivery problems are reported (never with secrets). Default console.warn. */
  warn?: (msg: string) => void;
}

/** A run reduced to what alert rules need. */
interface Classified {
  failed: AlertTest[];
  flaky: AlertTest[];
  passed: AlertTest[];
  review: AlertHeal[];
  applied: AlertHeal[];
  visual: AlertVisual[];
}

const testOf = (r: RunRecord): AlertTest => ({
  testId: r.testId, testName: r.testName, outcome: r.outcome, ...(r.browser && r.browser !== 'chromium' ? { browser: r.browser } : {}), runId: r.id, source: r.source, attempts: r.attempts, durationMs: r.durationMs,
  error: r.error,
  ...(r.triage ? { cause: `${CATEGORY_LABEL[r.triage.category]}: ${r.triage.headline}` } : {}),
  ...(r.logs?.knownIssue ? { knownIssue: r.logs.knownIssue } : {}),
  ...(() => { const e = r.logs?.errors.find((x) => x.status === 'new' && r.failedStep !== undefined && (x.step === r.failedStep || x.step === r.failedStep - 1)); return e ? { serverError: `${e.service ? `${e.service}: ` : ''}${e.message.split('\n')[0].slice(0, 200)}` } : {}; })(),
  failedStep: r.failedStep !== undefined ? (() => {
    const s = r.steps.find((x) => x.index === r.failedStep);
    return { index: r.failedStep, name: s?.name ?? `Step ${r.failedStep + 1}`, ...(s?.visual ? { visual: s.visual } : {}) };
  })() : undefined,
});

/** Alert state key for a test: per browser, so a Firefox failure is not "recovered" by a Chromium pass. */
export const alertKey = (t: Pick<AlertTest, 'testId' | 'browser'>) => (t.browser && t.browser !== 'chromium' ? `${t.testId}@${t.browser}` : t.testId);

/** "release/*" style patterns; `*` matches any run of characters. */
export function branchMatches(patterns: string[] | undefined, branch: string | undefined) {
  if (!patterns?.length) return true;
  if (!branch) return false;
  return patterns.some((p) => new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(branch));
}

/**
 * Turns new run history into alerts and delivers them through each
 * workspace integration. Deliveries run in the background, one queue per
 * integration (so a Jira issue is filed once even when uploads arrive
 * together), with retries for network errors, 429 and 5xx.
 */
export class AlertService {
  readonly providers = new Map<string, IntegrationProvider>();
  private queues = new Map<string, Promise<void>>();
  private pending = new Set<Promise<void>>();

  constructor(private o: AlertServiceOptions) {
    for (const p of o.providers) this.providers.set(p.kind, p);
  }

  /** Classifies runs once for all of a workspace's integrations. */
  classify(workspaceId: string, runs: RunRecord[]): Classified {
    const c: Classified = { failed: [], flaky: [], passed: [], review: [], applied: [], visual: [] };
    const now = Date.now();
    for (const r of runs) {
      const t = testOf(r);
      // Quarantined tests are known to be broken or flaky: keep them out of failure alerts.
      if (r.quarantined && r.outcome !== 'passed') { /* no failure or flaky alert */ }
      else if (r.outcome === 'flaky') c.flaky.push(t);
      else if (r.outcome === 'passed') c.passed.push(t);
      else {
        // A failure of a test that has been flip-flopping is flaky, not a real failure.
        const recent = this.o.store.listRuns({ workspaceId, testId: r.testId, since: now - FLAKY_LOOKBACK_DAYS * DAY, limit: 200 });
        if (!recent.some((x) => x.id === r.id)) recent.push(r);
        // Judged per browser: failing in WebKit while passing in Chromium is a browser bug, not flakiness.
        const f = flakyRanking(recent.filter((x) => (x.browser ?? 'chromium') === (r.browser ?? 'chromium')))[0];
        if (f && f.score >= FLAKY_SCORE_THRESHOLD) c.flaky.push({ ...t, flaky: { score: f.score, retryPasses: f.retryPasses, flips: f.flips, recentRuns: f.runs } });
        else c.failed.push(t);
      }
      for (const s of r.steps) {
        if (s.visual?.status === 'changed' && !s.visual.approved) c.visual.push({ testId: r.testId, testName: r.testName, runId: r.id, stepName: s.name, visual: s.visual });
      }
      for (const h of r.heals) {
        const ah: AlertHeal = { testId: r.testId, testName: r.testName, runId: r.id, stepName: h.stepName, source: h.source, status: h.status, confidence: h.confidence, locator: h.locator, riskFlags: h.riskFlags };
        if (h.status === 'pending') c.review.push(ah);
        else if (h.status === 'accepted' && h.auto) c.applied.push(ah);
      }
    }
    return c;
  }

  /** New runs landed in a workspace (a studio run finished, or a CI results upload). Returns at once. */
  onRuns(workspaceId: string, runs: RunRecord[], batch?: RunBatch, opts: { exclude?: Set<string> } = {}) {
    if (this.o.allowed?.(workspaceId) === false) return;
    const integrations = this.o.store.listIntegrations(workspaceId).filter((i) => i.enabled && this.providers.has(i.kind) && !opts.exclude?.has(i.id));
    if (!integrations.length || (!runs.length && !batch)) return;
    let c: Classified;
    try { c = this.classify(workspaceId, runs); } catch (e) { this.warn(`alerts: could not classify runs: ${(e as Error).message}`); return; }
    const source = batch ? 'ci' : runs[0]?.source ?? 'studio';
    const ci = batch?.ci ?? runs.find((r) => r.ci)?.ci;
    for (const i of integrations) {
      if (!(i.filters.sources ?? ['ci']).includes(source)) continue;
      if (source === 'ci' && !branchMatches(i.filters.branches, ci?.branch)) continue;
      this.enqueue(i.id, () => this.process(i.id, c, { source, ci, batch }));
    }
  }

  /**
   * Sends a script suite run report to one integration (the suite chose it, or
   * the integration subscribes to every suite's results). Queued behind the
   * integration's other deliveries; resolves with the delivery.
   */
  async sendSuiteRun(integrationId: string, suite: NonNullable<Alert['suite']>, extra: { ci?: RunRecord['ci']; runUrl?: string }): Promise<Delivery | undefined> {
    let out: Delivery | undefined;
    await this.enqueue(integrationId, async () => {
      const i = this.o.store.getIntegration(integrationId);
      const p = i && this.providers.get(i.kind);
      if (!i || !i.enabled || this.o.allowed?.(i.workspaceId) === false || !p || !p.supportedEvents.includes('suite.run')) return;
      const icon = suite.status === 'passed' ? '✅' : suite.status === 'failed' ? '❌' : '⚠️';
      const what = suite.status === 'passed' ? 'passed' : suite.status === 'failed' ? 'failed' : suite.status === 'timeout' ? 'timed out' : suite.status === 'cancelled' ? 'was cancelled' : 'could not run';
      const counts = suite.totals.total ? ` (${suite.totals.passed + suite.totals.flaky}/${suite.totals.total - suite.totals.skipped} passed)` : '';
      const alert = this.alert(i, 'suite.run', { source: 'ci', ci: extra.ci }, { tests: [], heals: [], suite, title: `${icon} ${suite.suiteName} ${what}${counts}` });
      alert.links.suiteRun = extra.runUrl;
      out = await this.deliver(i, alert);
    });
    return out;
  }

  /** Sends a synthetic monitor run to one integration the monitor chose. Resolves with the delivery. */
  async sendMonitorRun(integrationId: string, monitor: NonNullable<Alert['monitor']>, extra: { runUrl?: string }): Promise<Delivery | undefined> {
    let out: Delivery | undefined;
    await this.enqueue(integrationId, async () => {
      const i = this.o.store.getIntegration(integrationId);
      const p = i && this.providers.get(i.kind);
      if (!i || !i.enabled || this.o.allowed?.(i.workspaceId) === false || !p || !p.supportedEvents.includes('monitor.run')) return;
      const icon = monitor.status === 'passed' ? '✅' : monitor.status === 'failed' ? '❌' : '⚠️';
      const bad = monitor.locations.filter((l) => l.status !== 'passed').map((l) => l.name);
      const what = monitor.status === 'passed' ? (monitor.previous ? 'is healthy again' : 'passed') : monitor.status === 'failed' ? `failed${bad.length ? ` in ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? '…' : ''}` : ''}` : monitor.status === 'cancelled' ? 'was cancelled' : 'could not run';
      const alert = this.alert(i, 'monitor.run', { source: 'studio' }, { tests: [], heals: [], monitor, title: `${icon} ${monitor.monitorName} ${what}` });
      alert.links.monitorRun = extra.runUrl;
      out = await this.deliver(i, alert);
    });
    return out;
  }

  /** Sends a stakeholder digest to one integration a digest schedule chose. Resolves with the delivery. */
  async sendDigest(integrationId: string, workspaceId: string, digest: { audience: string; title: string; lines: string[] }, reportUrl?: string): Promise<Delivery | undefined> {
    let out: Delivery | undefined;
    await this.enqueue(integrationId, async () => {
      const i = this.o.store.getIntegration(integrationId);
      const p = i && this.providers.get(i.kind);
      if (!i || i.workspaceId !== workspaceId || !i.enabled || this.o.allowed?.(i.workspaceId) === false || !p || !p.supportedEvents.includes('report.digest')) return;
      const alert = this.alert(i, 'report.digest', { source: 'studio' }, { tests: [], heals: [], title: digest.title, digest: { audience: digest.audience, lines: digest.lines } });
      alert.links.report = reportUrl;
      out = await this.deliver(i, alert);
    });
    return out;
  }

  /** Tells one integration what a weekly website check-up found. Resolves with the delivery. */
  async sendSiteNews(integrationId: string, workspaceId: string, site: { url: string; title: string; lines: string[] }, resultUrl?: string): Promise<Delivery | undefined> {
    let out: Delivery | undefined;
    await this.enqueue(integrationId, async () => {
      const i = this.o.store.getIntegration(integrationId);
      const p = i && this.providers.get(i.kind);
      if (!i || i.workspaceId !== workspaceId || !i.enabled || this.o.allowed?.(i.workspaceId) === false || !p || !p.supportedEvents.includes('site.check')) return;
      const alert = this.alert(i, 'site.check', { source: 'studio' }, { tests: [], heals: [], title: site.title, site: { url: site.url, lines: site.lines } });
      alert.links.report = resultUrl;
      out = await this.deliver(i, alert);
    });
    return out;
  }

  /** Resolves when every queued delivery has finished (tests, shutdown). */
  async idle() { while (this.pending.size) await Promise.allSettled([...this.pending]); }

  /** Sends a sample alert now and returns the delivery. Jira only checks it can sign in. */
  async sendTest(integrationId: string): Promise<Delivery> {
    let out!: Delivery;
    await this.enqueue(integrationId, async () => {
      const i = this.o.store.getIntegration(integrationId);
      if (!i) throw new Error('No such integration');
      const sample: AlertTest = { testId: 'sample', testName: 'Sample checkout test', outcome: 'failed', runId: 'sample', source: 'ci', attempts: 1, durationMs: 4200, error: 'This is a test message from healwright', failedStep: { index: 2, name: 'Click button "Pay now"' } };
      const kind: AlertKind = i.events.find((e) => e === 'test.failed') ?? i.events[0] ?? 'test.failed';
      const alert = this.alert(i, kind, { source: 'ci', ci: { provider: 'healwright', branch: 'main' } }, { tests: [sample], heals: [], test: true, title: `healwright is connected to ${this.workspaceName(i.workspaceId)}` });
      out = await this.deliver(i, alert, 1);
    });
    return out;
  }

  private enqueue(integrationId: string, job: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(integrationId) ?? Promise.resolve();
    const next = prev.then(job).catch((e) => this.warn(`alerts: ${(e as Error).message}`));
    this.queues.set(integrationId, next);
    this.pending.add(next);
    void next.finally(() => { this.pending.delete(next); if (this.queues.get(integrationId) === next) this.queues.delete(integrationId); });
    return next;
  }

  private async process(integrationId: string, c: Classified, ctx: { source: 'ci' | 'studio'; ci?: RunRecord['ci']; batch?: RunBatch }) {
    const i = this.o.store.getIntegration(integrationId); // fresh: it may have been edited or deleted meanwhile
    if (!i || !i.enabled) return;
    const st = this.o.store;
    const now = Date.now();
    const cool = (kind: AlertKind, key: string) => {
      if (!i.cooldownMinutes) return true;
      const s = st.getAlertState(i.id, `cd:${kind}:${key}`);
      return !s || now - s.at >= i.cooldownMinutes * MIN;
    };
    const markCool = (kind: AlertKind, keys: string[]) => { if (i.cooldownMinutes) for (const k of keys) st.setAlertState(i.id, `cd:${kind}:${k}`, { at: now }); };
    const ws = this.workspaceName(i.workspaceId);
    const wants = (k: AlertKind) => i.events.includes(k);

    if (wants('test.failed')) {
      const tests = c.failed.filter((t) => cool('test.failed', alertKey(t)));
      if (tests.length) {
        const title = tests.length === 1 ? `"${tests[0].testName}" failed in ${ws}` : `${plural(tests.length, 'test')} failed in ${ws}`;
        const d = await this.deliver(i, this.alert(i, 'test.failed', ctx, { tests, heals: [], title }));
        if (d.ok) { markCool('test.failed', tests.map((t) => alertKey(t))); for (const t of tests) st.setAlertState(i.id, `failing:${alertKey(t)}`, { at: now }); }
      }
    }
    if (wants('test.flaky')) {
      const tests = c.flaky.filter((t) => cool('test.flaky', alertKey(t)));
      if (tests.length) {
        const title = tests.length === 1 ? `"${tests[0].testName}" is flaky in ${ws}` : `${plural(tests.length, 'flaky test')} in ${ws}`;
        const d = await this.deliver(i, this.alert(i, 'test.flaky', ctx, { tests, heals: [], title }));
        if (d.ok) {
          markCool('test.flaky', tests.map((t) => alertKey(t)));
          for (const t of tests) if (t.outcome === 'failed') st.setAlertState(i.id, `failing:${alertKey(t)}`, { at: now });
        }
      }
    }
    // A test we told someone was failing now passes.
    const recovered = c.passed.filter((t) => st.getAlertState(i.id, `failing:${alertKey(t)}`));
    if (recovered.length) {
      if (wants('test.recovered')) {
        const title = recovered.length === 1 ? `"${recovered[0].testName}" is passing again in ${ws}` : `${plural(recovered.length, 'test')} passing again in ${ws}`;
        const d = await this.deliver(i, this.alert(i, 'test.recovered', ctx, { tests: recovered, heals: [], title }));
        if (!d.ok) return;
      }
      for (const t of recovered) {
        st.setAlertState(i.id, `failing:${alertKey(t)}`, undefined);
        // The failure cool-down ends too, so the next break is reported at once.
        st.setAlertState(i.id, `cd:test.failed:${alertKey(t)}`, undefined);
      }
    }
    for (const [kind, heals] of [['heal.review', c.review], ['heal.applied', c.applied]] as const) {
      if (!wants(kind)) continue;
      const fresh = heals.filter((h) => cool(kind, `${h.testId}:${h.stepName}`));
      if (!fresh.length) continue;
      const title = kind === 'heal.review'
        ? `${plural(fresh.length, 'AI fix', 'AI fixes')} waiting for review in ${ws}`
        : `${plural(fresh.length, 'fix', 'fixes')} applied automatically in ${ws}`;
      const d = await this.deliver(i, this.alert(i, kind, ctx, { tests: [], heals: fresh, title }));
      if (d.ok) markCool(kind, fresh.map((h) => `${h.testId}:${h.stepName}`));
    }
    if (wants('visual.changed')) {
      const fresh = c.visual.filter((v) => cool('visual.changed', `${v.testId}:${v.stepName}`));
      if (fresh.length) {
        const title = fresh.length === 1 ? `Visual change in "${fresh[0].testName}" in ${ws}` : `${plural(fresh.length, 'visual change')} in ${ws}`;
        const d = await this.deliver(i, this.alert(i, 'visual.changed', ctx, { tests: [], heals: [], visuals: fresh, title }));
        if (d.ok) markCool('visual.changed', fresh.map((v) => `${v.testId}:${v.stepName}`));
      }
    }
    if (wants('ci.summary') && ctx.batch) {
      const t = ctx.batch.totals;
      const title = `${t.failed ? '❌' : '✅'} CI run in ${ws}: ${t.passed + t.flaky}/${t.total} passed${t.flaky ? ` (${t.flaky} flaky)` : ''}`;
      await this.deliver(i, this.alert(i, 'ci.summary', ctx, { tests: [], heals: [], title, totals: t }));
    }
  }

  private alert(i: Integration, kind: AlertKind, ctx: { source: 'ci' | 'studio'; ci?: RunRecord['ci'] }, body: Pick<Alert, 'tests' | 'heals' | 'title'> & Partial<Alert>): Alert {
    const base = this.o.publicUrl?.replace(/\/+$/, '');
    return {
      id: newId('alert'), kind, tenant: this.o.tenant, workspace: { id: i.workspaceId, name: this.workspaceName(i.workspaceId) }, at: Date.now(),
      source: ctx.source, ci: ctx.ci,
      links: { dashboard: base ? `${base}/?dashboard=${encodeURIComponent(i.workspaceId)}` : undefined, run: ctx.ci?.runUrl },
      ...body,
    };
  }

  private workspaceName(id: string) { return this.o.store.getWorkspace(id)?.name ?? id; }

  /** Sends with retries, then records the outcome. Never throws. */
  private async deliver(i: Integration, alert: Alert, maxAttempts?: number): Promise<Delivery> {
    const provider = this.providers.get(i.kind)!;
    const delays = this.o.retryDelaysMs ?? [2000, 10_000];
    const attemptsAllowed = maxAttempts ?? delays.length + 1;
    let r: DeliveryResult = { ok: false, detail: 'not sent' };
    let attempts = 0;
    let secrets: Record<string, string> = {};
    try {
      secrets = openSecrets(this.o.keys, this.o.tenant, i);
    } catch {
      r = { ok: false, detail: 'Saved secrets could not be read (data key changed?). Edit the integration and enter them again.' };
      return this.record(i, alert, r, 0);
    }
    const { secrets: _sealed, ...pub } = i;
    const target = { integration: pub as PublicIntegration, config: i.config, secrets };
    const ctx = {
      http: this.o.http,
      state: { get: (k: string) => this.o.store.getAlertState(i.id, `p:${k}`), set: (k: string, v: Parameters<Store['setAlertState']>[2]) => this.o.store.setAlertState(i.id, `p:${k}`, v) },
      issueFiled: alert.test ? undefined : (t: AlertTest, key: string, url?: string) => { try { this.o.onIssueFiled?.(i.workspaceId, t, key, url); } catch { /* learning is best-effort */ } },
      styledIssue: (t: AlertTest) => this.styledIssue(i, t),
    };
    while (attempts < attemptsAllowed) {
      attempts++;
      try { r = await provider.send(alert, target, ctx); } catch (e) { r = { ok: false, detail: `Provider error: ${(e as Error).message}` }; }
      if (r.ok || !r.retryable || attempts >= attemptsAllowed) break;
      await new Promise((res) => setTimeout(res, Math.max(r.retryAfterMs ?? 0, delays[attempts - 1] ?? 0)));
    }
    if (!r.ok) this.warn(`alerts: ${i.kind} integration "${i.name}" (${i.id}) in workspace ${i.workspaceId}: ${alert.kind} not delivered after ${attempts} attempt(s): ${r.detail ?? 'unknown error'}`);
    return this.record(i, alert, r, attempts);
  }

  /** The issue for a failing test in the workspace's learned defect style, if it has one and uses it for alerts. */
  private styledIssue(i: Integration, t: AlertTest): StyledIssue | undefined {
    if (i.kind !== 'jira') return undefined;
    const p = this.o.store.getDefectStyle(i.workspaceId);
    if (!p || p.version === 0 || !p.fingerprints.length || p.overrides.useForAlerts === false) return undefined;
    const run = this.o.store.getRun(t.runId);
    const saved = this.o.store.getTest(t.testId);
    const test = saved && saved.projectId === i.workspaceId ? saved : { id: t.testId, name: t.testName, actions: [], viewport: { width: 1280, height: 800 } };
    const base = this.o.publicUrl?.replace(/\/+$/, '');
    const link = base ? `${base}/?workspace=${encodeURIComponent(i.workspaceId)}&page=bugs&run=${encodeURIComponent(t.runId)}` : undefined;
    const report = buildBugReport({
      test, run, workspaceName: this.o.store.getWorkspace(i.workspaceId)?.name, link,
      history: this.o.store.listRuns({ workspaceId: i.workspaceId, testId: t.testId, limit: 50 }).filter((r) => r.id !== t.runId),
      stepNames: run?.steps.map((s) => s.name),
    });
    // No review step for alerts: the screenshot is linked, not attached.
    const d = templateDraft({ report, style: p.style, styleVersion: p.version, defaultComponents: p.overrides.defaultComponents, attachScreenshot: false, shotUrl: base ? (x) => `${base}/artifacts/${x}` : undefined, link, id: `alert-${t.runId}`, workspaceId: i.workspaceId });
    return { summary: d.summary, description: d.description, fields: d.fields, severityField: p.source.integrationId === i.id ? p.source.severityField?.id : undefined };
  }

  private record(i: Integration, alert: Alert, r: DeliveryResult, attempts: number): Delivery {
    const d: Delivery = {
      id: alert.id, integrationId: i.id, workspaceId: i.workspaceId, at: Date.now(), kind: alert.kind, ok: r.ok, attempts,
      status: r.status, detail: r.detail?.slice(0, 300), tests: alert.tests.length || alert.heals.length || alert.suite?.totals.total || 0, test: alert.test || undefined,
    };
    this.o.store.appendDelivery(d);
    const cur = this.o.store.getIntegration(i.id);
    if (cur) this.o.store.saveIntegration({ ...cur, lastDelivery: { at: d.at, ok: d.ok, kind: d.kind, detail: d.detail } });
    return d;
  }

  private warn(msg: string) { (this.o.warn ?? console.warn)(msg); }
}
