import type express from 'express';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { FeatureService } from '../features/service.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { Execution, TestCase } from '../model/actions.js';
import type { RunRecord } from '../insights/types.js';
import type { HttpClient } from '../integrations/http.js';
import { openSecrets } from '../integrations/secrets.js';
import { redact, resultFrom } from '../integrations/format.js';
import { buildBugReport, bugToJira, bugToMarkdown, type BugReport } from '../bugs/report.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface BugRouteDeps {
  features: FeatureService;
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  keys: KeyProvider;
  tenant: string;
  /** Outbound client for Jira (unset when integrations are off). */
  http?: HttpClient;
  /** The studio's public address, for links in filed issues. */
  publicUrl?: string;
  /** A studio run that has finished but is not saved yet (the few ms between the last step and the store write). */
  finishedRun?: (id: string) => Execution | undefined;
  /** Server logs learn which error a filed bug is about. Returns the error fingerprints linked. */
  learn?: (workspaceId: string, findings: NonNullable<RunRecord['logs']>['errors'], failedStep: number | undefined, issueKey: string, issueUrl: string | undefined, by: string) => string[];
}

/**
 * Bug reports from failed runs.
 *
 *   viewer  list failed runs, read a report (Markdown / Jira text)
 *   editor  file it as a Jira issue through the workspace's Jira integration
 */
/** Loads a run and writes its bug report, checked against the caller's role. Shared with the defect style routes. */
export function bugReportLoader(d: Pick<BugRouteDeps, 'store' | 'access' | 'features' | 'who' | 'publicUrl' | 'finishedRun'>) {
  const { store, access, who } = d;
  const base = d.publicUrl?.replace(/\/+$/, '');
  const shotUrl = base ? (p: string) => `${base}/artifacts/${p}` : undefined;

  /** The run (history record and/or studio execution) and the test it ran, checked against the caller's role. */
  const load = (req: express.Request, need: 'viewer' | 'editor', runId = req.params.runId) => {
    const p = who(req);
    const id = runId;
    const run = store.getRun(id);
    const execution = store.getExecution(id) ?? d.finishedRun?.(id);
    const ws = run?.workspaceId ?? (execution ? store.getTest(execution.testId)?.projectId ?? execution.workspaceId : undefined);
    if (!ws || !access.can(p, ws, 'viewer')) throw notFound('run');
    access.require(p, ws, need, 'run');
    d.features.require(ws, 'bugs');
    const testId = run?.testId ?? execution!.testId;
    const saved = store.getTest(testId);
    // CI runs of tests that are not in the studio: rebuild what we can from the record.
    const test: Pick<TestCase, 'id' | 'name' | 'actions' | 'viewport'> = saved && saved.projectId === ws ? saved
      : { id: testId, name: run?.testName ?? testId, actions: [], viewport: { width: 1280, height: 800 } };
    return { p, ws, run, execution, test, runId: id };
  };

  const runLink = (ws: string, runId: string) => (base ? `${base}/?workspace=${encodeURIComponent(ws)}&page=bugs&run=${encodeURIComponent(runId)}` : undefined);
  const report = (_req: express.Request, l: ReturnType<typeof load>): BugReport => buildBugReport({
    test: l.test, execution: l.execution, run: l.run,
    workspaceName: store.getWorkspace(l.ws)?.name,
    history: store.listRuns({ workspaceId: l.ws, testId: l.test.id, limit: 50 }).filter((r) => r.id !== (l.run?.id ?? l.execution?.id)),
    link: runLink(l.ws, l.runId),
  });
  return { load, report, shotUrl, base, runLink };
}

export function mountBugRoutes(app: express.Express, d: BugRouteDeps) {
  const { store, access, wrap, who } = d;
  const { load, report, shotUrl } = bugReportLoader(d);

  /** Failed runs worth a bug report, newest first. */
  app.get('/api/workspaces/:id/bugs', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    const since = Date.now() - 30 * 86_400_000;
    return store.listRuns({ workspaceId: req.params.id, since, limit: 2000 }).filter((r) => r.outcome === 'failed').slice(0, 100).map((r: RunRecord) => ({
      runId: r.id, testId: r.testId, testName: r.testName, source: r.source, startedAt: r.startedAt, error: r.error,
      failedStep: r.failedStep, stepName: r.failedStep !== undefined ? r.steps[r.failedStep]?.name : undefined,
      branch: r.ci?.branch, environment: (r as RunRecord & { environment?: string }).environment,
    }));
  }));

  app.get('/api/runs/:runId/bug-report', wrap((req) => {
    const l = load(req, 'viewer');
    const r = report(req, l);
    const jira = d.features.on(l.ws, 'alerts') && (l.run || l.execution) ? store.listIntegrations(l.ws).filter((i) => i.kind === 'jira' && i.enabled).map((i) => ({ id: i.id, name: i.name })) : [];
    return { report: r, markdown: bugToMarkdown(r, shotUrl), jira: d.http ? jira : [] };
  }));

  /** Files the report as a Jira issue. Later alerts for this test comment on it instead of opening another. */
  app.post('/api/runs/:runId/bug-report/jira', wrap(async (req) => {
    if (!d.http) throw new HttpError(400, 'Integrations are turned off on this studio');
    const l = load(req, 'editor');
    d.features.require(l.ws, 'alerts');
    const { integrationId, title } = (req.body ?? {}) as { integrationId?: string; title?: string };
    const i = integrationId ? store.getIntegration(integrationId) : undefined;
    if (!i || i.workspaceId !== l.ws || i.kind !== 'jira') throw new HttpError(400, 'Pick a Jira integration of this workspace (🔔 Alerts)');
    if (!i.enabled) throw new HttpError(400, `${i.name} is turned off`);
    const r = report(req, l);
    let secrets: Record<string, string>;
    try { secrets = openSecrets(d.keys, d.tenant, i); } catch { throw new HttpError(400, `${i.name}: its secrets cannot be opened; an owner should enter the API token again`); }
    const cfg = i.config as Record<string, string>;
    const jiraBase = String(cfg.baseUrl).replace(/\/+$/, '');
    const auth = cfg.authType === 'datacenter' ? `Bearer ${secrets.apiToken}` : `Basic ${Buffer.from(`${cfg.email}:${secrets.apiToken}`).toString('base64')}`;
    const labels = ['healwright', ...String(cfg.labels ?? '').split(',').map((x) => x.trim().replace(/\s+/g, '-')).filter(Boolean).slice(0, 10)];
    const summary = String(title || r.title).replace(/[\r\n]+/g, ' ').slice(0, 250);
    let res;
    try {
      res = await d.http.request(`${jiraBase}/rest/api/2/issue`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ fields: { project: { key: cfg.projectKey }, issuetype: { name: cfg.issueType || 'Bug' }, summary, description: bugToJira(r, shotUrl), labels } }),
      });
    } catch (e) { throw new HttpError(502, `Jira: ${redact((e as Error).message, secrets)}`); }
    const host = (() => { try { return new URL(jiraBase).host; } catch { return 'Jira'; } })();
    const out = resultFrom(res, host, 'created', secrets);
    if (!out.ok) throw new HttpError(502, `Jira did not accept the issue: ${out.detail}`);
    const key = (JSON.parse(res.text || '{}') as { key?: string }).key;
    if (key) store.setAlertState(i.id, `issue:${r.testId}`, { at: Date.now(), issueKey: key });
    // The new server errors at the failing step are this issue from now on (a learned decision, shown for review).
    const findings = l.execution?.serverLogs?.findings ?? l.run?.logs?.errors ?? [];
    const failedStep = l.execution?.steps.find((s) => s.status === 'failed' && !s.continued)?.index ?? l.run?.failedStep;
    const linked = key && d.learn && findings.length ? d.learn(l.ws, findings, failedStep, key, `${jiraBase}/browse/${key}`, l.p.user.id) : [];
    access.log(l.p, { workspaceId: l.ws, action: 'bug.filed', targetType: 'test', targetId: r.testId, testId: r.testId, details: { name: r.testName, issue: key ?? '', integration: i.name } });
    return { key, url: key ? `${jiraBase}/browse/${key}` : undefined, ...(linked.length ? { linkedLogErrors: linked.length } : {}) };
  }));
}

