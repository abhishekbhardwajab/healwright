import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { computeInsights } from '../insights/analytics.js';
import { runsFromReport, UploadError } from '../insights/history.js';
import { encodeCursor, parseCursor } from '../store/page.js';
import type { RunBatch, RunCounts, RunOutcome, RunRecord, RunSource, TestStatus } from '../insights/types.js';
import { BROWSER_NAMES, type BrowserName } from '../model/actions.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface InsightsRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
  /** Tenant this studio's store holds; uploads for another tenant are refused. */
  tenant: string;
  /** Default minutes saved per accepted heal. */
  minutesPerHeal: number;
  /** Called with newly stored runs (alerts). */
  onRuns?: (workspaceId: string, runs: RunRecord[], batch?: RunBatch) => void;
  /** Called on uploaded runs before they are saved (server logs re-apply the workspace's decisions). */
  prepareRuns?: (workspaceId: string, runs: RunRecord[]) => void;
}

/** Default for "time saved": minutes to diagnose and fix one broken locator by hand. Override with HEAL_MINUTES_SAVED. */
export const DEFAULT_MINUTES_PER_HEAL = 15;

export const intParam = (v: unknown, min: number, max: number, fallback: number) => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `Expected a number, got "${String(v)}"`);
  return Math.min(Math.max(Math.round(n), min), max);
};
const sourceParam = (v: unknown): RunSource | undefined => {
  if (v === undefined || v === '' || v === 'all') return undefined;
  if (v === 'studio' || v === 'ci') return v;
  throw new HttpError(400, 'source must be studio, ci or all');
};

const outcomeParam = (v: unknown): RunOutcome | undefined => {
  if (v === undefined || v === '' || v === 'all') return undefined;
  if (v === 'passed' || v === 'failed' || v === 'flaky') return v;
  throw new HttpError(400, 'outcome must be passed, failed, flaky or all');
};

/** ?cursor= of a paged list: the X-Next-Cursor of the page before. */
export const cursorParam = (v: unknown) => {
  if (v === undefined || v === '') return undefined;
  const c = parseCursor(String(v));
  if (!c) throw new HttpError(400, 'cursor must be the X-Next-Cursor of the page before');
  return c;
};
export const NEXT_CURSOR = 'X-Next-Cursor';

const browserParam = (v: unknown): BrowserName | undefined => {
  if (v === undefined || v === '' || v === 'all') return undefined;
  if ((BROWSER_NAMES as readonly unknown[]).includes(v)) return v as BrowserName;
  throw new HttpError(400, 'browser must be chromium, firefox, webkit or all');
};

/**
 * Run history and the flaky-test / AI-fix dashboard.
 *
 *   viewer  read the dashboard and run history
 *   editor  upload CI results (results.json) into a workspace
 */
export function mountInsightsRoutes(app: express.Express, d: InsightsRouteDeps) {
  const { store, access, wrap, who } = d;
  const insightsCache = new Map<string, { version: number; at: number; value: ReturnType<typeof computeInsights> }>();
  /** Role check, plus: the workspace must exist (admins pass role checks for any id). */
  const workspace = (req: express.Request, need: 'viewer' | 'editor') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };

  /** Current quarantine state (not cached: it changes without a new run). Flaky tests are marked, and every quarantined test is listed. */
  const withQuarantine = (workspaceId: string, value: ReturnType<typeof computeInsights>) => {
    const q = new Map(store.listTests(workspaceId).filter((t) => t.quarantine).map((t) => [t.id, t]));
    return {
      ...value,
      flaky: value.flaky.map((f) => { const t = q.get(f.testId.split('#')[0]); return t ? { ...f, quarantined: t.quarantine } : f; }),
      quarantined: [...q.values()].map((t) => ({ testId: t.id, testName: t.name, ...t.quarantine! })).sort((a, b) => b.at - a.at),
    };
  };
  app.get('/api/workspaces/:id/insights', wrap((req) => {
    workspace(req, 'viewer');
    const days = intParam(req.query.days, 1, 365, 30);
    const source = sourceParam(req.query.source);
    const minutesPerHeal = intParam(req.query.minutesPerHeal, 0, 480, d.minutesPerHeal);
    const tzOffsetMinutes = intParam(req.query.tz, -840, 840, 0);
    const browser = browserParam(req.query.browser);
    // The dashboard is the costliest read (every run in two windows). Its result is cached until
    // run history changes, and for at most a minute (the windows move with the clock).
    const key = `${req.params.id}|${days}|${source ?? ''}|${browser ?? ''}|${minutesPerHeal}|${tzOffsetMinutes}`;
    const version = store.runsVersion;
    const hit = insightsCache.get(key);
    if (hit && version !== undefined && hit.version === version && Date.now() - hit.at < 60_000) return withQuarantine(req.params.id, hit.value);
    const now = Date.now();
    // Two windows: the current one and the one before it, for the pass-rate change.
    const runs = store.listRuns({ workspaceId: req.params.id, since: now - 2 * days * 86_400_000, limit: 50_000 });
    const value = computeInsights(runs, store.listBatches(req.params.id, 50), { days, now, source, browser, minutesPerHeal, tzOffsetMinutes });
    if (version !== undefined) {
      if (insightsCache.size >= 200) insightsCache.delete(insightsCache.keys().next().value!);
      insightsCache.set(key, { version, at: now, value });
    }
    return withQuarantine(req.params.id, value);
  }));

  /** Newest first, a page at a time: when there are more, X-Next-Cursor holds the `cursor` for the next page. */
  app.get('/api/workspaces/:id/runs', wrap((req, res) => {
    workspace(req, 'viewer');
    const limit = intParam(req.query.limit, 1, 1000, 100);
    const runs = store.listRuns({
      workspaceId: req.params.id,
      testId: req.query.testId ? String(req.query.testId) : undefined,
      source: sourceParam(req.query.source),
      browser: browserParam(req.query.browser),
      outcome: outcomeParam(req.query.outcome),
      name: req.query.q ? String(req.query.q) : undefined,
      after: cursorParam(req.query.cursor),
      limit: limit + 1,
    });
    if (runs.length > limit) {
      runs.length = limit;
      const last = runs[limit - 1];
      res.setHeader(NEXT_CURSOR, encodeURIComponent(encodeCursor({ at: last.startedAt, id: last.id })));
    }
    return runs;
  }));

  app.get('/api/workspaces/:id/runs/counts', wrap((req): RunCounts => {
    workspace(req, 'viewer');
    const n: RunCounts = { total: 0, passed: 0, failed: 0, flaky: 0, ci: 0 };
    const since = req.query.since ? intParam(req.query.since, 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
    for (const r of store.listRuns({ workspaceId: req.params.id, since, source: sourceParam(req.query.source), limit: 50_000 })) { n.total++; n[r.outcome]++; if (r.source === 'ci') n.ci++; }
    return n;
  }));

  /** The latest results of every test that has run, by test id. Kept until run history changes. */
  const statusCache = new Map<string, { version: number; value: Record<string, TestStatus> }>();
  app.get('/api/workspaces/:id/test-status', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const version = store.runsVersion, hit = statusCache.get(ws);
    if (hit && hit.version === version) return hit.value;
    const by = new Map<string, TestStatus>();
    for (const r of store.listRuns({ workspaceId: ws, limit: 50_000 })) {
      const at = { id: r.id, outcome: r.outcome, startedAt: r.startedAt };
      const s = by.get(r.testId);
      if (!s) by.set(r.testId, { last: { ...at, source: r.source }, recent: [at] });
      else if (s.recent.length < 10) s.recent.push(at);
    }
    const value = Object.fromEntries(by);
    if (version !== undefined) {
      if (statusCache.size >= 200) statusCache.delete(statusCache.keys().next().value!);
      statusCache.set(ws, { version, value });
    }
    return value;
  }));

  app.get('/api/tests/:id/runs', wrap((req) => {
    const t = access.test(who(req), req.params.id, 'viewer');
    return store.listRuns({ workspaceId: t.projectId, testId: t.id, limit: intParam(req.query.limit, 1, 1000, 100) });
  }));

  /** Ingests a CI run's results.json. Uploading the same report again is a no-op. */
  app.post('/api/workspaces/:id/runs', wrap((req) => {
    const p = who(req);
    workspace(req, 'editor');
    let parsed;
    try { parsed = runsFromReport(req.body, req.params.id, p.user.id, d.tenant); }
    catch (e) { throw new HttpError(e instanceof UploadError ? 400 : 500, (e as Error).message); }
    const { batch, runs } = parsed;
    if (store.getBatch(batch.id)) return { batch: store.getBatch(batch.id), runs: 0, duplicate: true };
    try { d.prepareRuns?.(req.params.id, runs); } catch { /* best-effort */ }
    for (const r of runs) store.saveRun(r);
    store.saveBatch(batch);
    access.log(p, {
      workspaceId: req.params.id, action: 'ci.results_uploaded', targetType: 'workspace', targetId: req.params.id,
      details: { provider: batch.ci.provider, branch: batch.ci.branch ?? null, total: batch.totals.total, failed: batch.totals.failed, flaky: batch.totals.flaky },
    });
    d.broadcastTo(req.params.id, { t: 'runsChanged', workspaceId: req.params.id });
    d.onRuns?.(req.params.id, runs, batch);
    return { batch, runs: runs.length, duplicate: false };
  }));
}
