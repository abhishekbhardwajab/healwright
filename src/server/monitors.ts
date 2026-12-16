import express from 'express';
import { randomBytes } from 'node:crypto';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import { sha256, type Principal } from '../team/auth.js';
import type { Role } from '../team/types.js';
import { newId } from '../model/actions.js';
import type { AlertService } from '../integrations/alerts.js';
import { CronError, describeCron, isValidTimeZone, nextRun, parseCron } from '../scripts/cron.js';
import type { MonitorService } from '../monitor/service.js';
import {
  HTTP_METHODS, LOCAL_LOCATION, MONITOR_LIMITS, MONITOR_NOTIFY_WHEN, MonitorError,
  type HttpMethod, type Monitor, type MonitorIteration, type MonitorLoad, type MonitorLocation, type MonitorNotifyWhen, type MonitorSchedule, type MonitorTarget, type MonitorThresholds,
} from '../monitor/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface MonitorRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  monitors: MonitorService;
  alerts?: AlertService;
  /** Longest an agent poll is held open. Default 25 s. */
  pollMs?: number;
}

/** Agent tokens: "hwa_" and 32 random bytes. Only the hash is stored. */
export const AGENT_TOKEN_PREFIX = 'hwa_';
const newAgentToken = () => AGENT_TOKEN_PREFIX + randomBytes(32).toString('base64url');
/** Paths the agent API uses; they skip user sign-in and check the agent token instead. */
export const AGENT_PATH = /^\/api\/monitor-agent\/(poll|jobs\/[\w-]{1,80}\/(progress|result))$/;

const str = (v: unknown, name: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new HttpError(400, `${name} is required`); return undefined; }
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be text`);
  const s = v.trim();
  if (!s && required) throw new HttpError(400, `${name} is required`);
  if (s.length > max) throw new HttpError(400, `${name} is too long (at most ${max} characters)`);
  return s || undefined;
};
const int = (v: unknown, name: string, min: number, max: number, fallback: number): number => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
  return n;
};
const optInt = (v: unknown, name: string, min: number, max: number): number | undefined => (v === undefined || v === null || v === '' ? undefined : int(v, name, min, max, 0));

/** An http(s) URL, or a path starting with / when an environment gives the base URL. */
function checkUrl(v: unknown, envBase: boolean): string {
  const url = str(v, 'URL', 2000, true)!;
  if (url.startsWith('/') && !url.startsWith('//')) {
    if (!envBase) throw new HttpError(400, 'A path like /health needs an environment with a base URL; or give the full address (https://…)');
    return url;
  }
  let u: URL;
  try { u = new URL(url.replace(/\$\{[^}]*\}/g, 'x')); } catch { throw new HttpError(400, `"${url.slice(0, 80)}" is not a web address`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'Only http and https addresses can be monitored');
  return url;
}

/**
 * Synthetic monitors.
 *
 *   viewer  see monitors, locations, runs and their numbers
 *   editor  add, change, run and delete monitors (a monitor only reaches
 *           what a run from the studio could), cancel runs
 *   owner   add, rename and remove locations and their agent tokens; save a
 *           monitor that uses a protected environment (it runs unattended)
 *
 * Agents call /api/monitor-agent/* with their location's token instead of a
 * user's: they can only take jobs of their own location and report on them.
 */
export function mountMonitorRoutes(app: express.Express, d: MonitorRouteDeps) {
  const { store, access, wrap, who, monitors } = d;
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const monitorOf = (req: express.Request, need: Role) => {
    const ws = workspace(req, need);
    const m = store.getMonitor(req.params.mid);
    if (!m || m.workspaceId !== ws) throw notFound('monitor');
    return m;
  };
  const locationOf = (req: express.Request, need: Role) => {
    const ws = workspace(req, need);
    const l = store.getMonitorLocation(req.params.lid);
    if (!l || l.workspaceId !== ws) throw notFound('location');
    return l;
  };
  const runOf = (req: express.Request, need: Role) => {
    const ws = workspace(req, need);
    const r = store.getMonitorRun(req.params.rid);
    if (!r || r.workspaceId !== ws) throw notFound('run');
    return r;
  };
  const asHttp = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof MonitorError || e instanceof CronError) throw new HttpError(400, e.message); throw e; }
  };
  const publicLocation = (l: MonitorLocation) => { const { tokenHash: _h, ...rest } = l; return rest; };

  // --- input ------------------------------------------------------------------------------------

  function target(v: unknown, ws: string, envBase: boolean): MonitorTarget {
    const o = (v ?? {}) as Record<string, unknown>;
    if (o.kind === 'http') {
      const method = String(o.method ?? 'GET').toUpperCase() as HttpMethod;
      if (!HTTP_METHODS.includes(method)) throw new HttpError(400, `method must be one of ${HTTP_METHODS.join(', ')}`);
      const headers: Record<string, string> = {};
      if (o.headers !== undefined && o.headers !== null) {
        if (typeof o.headers !== 'object' || Array.isArray(o.headers)) throw new HttpError(400, 'headers must be an object of Name: value');
        const entries = Object.entries(o.headers as Record<string, unknown>);
        if (entries.length > 30) throw new HttpError(400, 'At most 30 headers');
        for (const [k, val] of entries) {
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(k)) throw new HttpError(400, `"${k.slice(0, 40)}" is not a header name`);
          if (typeof val !== 'string' || val.length > 4000 || /[\r\n\0]/.test(val)) throw new HttpError(400, `Header ${k} must be one line of text`);
          headers[k] = val;
        }
      }
      const body = o.body === undefined || o.body === null || o.body === '' ? undefined : typeof o.body === 'string' && o.body.length <= 100_000 ? o.body : (() => { throw new HttpError(400, 'body must be text, at most 100 KB'); })();
      let expectStatus: number[] | undefined;
      if (o.expectStatus !== undefined && o.expectStatus !== null && o.expectStatus !== '') {
        const list = Array.isArray(o.expectStatus) ? o.expectStatus : String(o.expectStatus).split(/[\s,]+/).filter(Boolean);
        if (list.length > 20) throw new HttpError(400, 'At most 20 expected status codes');
        expectStatus = list.map((x) => int(x, 'Expected status', 100, 599, 200));
      }
      return {
        kind: 'http', url: checkUrl(o.url, envBase), method, ...(Object.keys(headers).length ? { headers } : {}), ...(body !== undefined ? { body } : {}),
        ...(expectStatus?.length ? { expectStatus } : {}), ...(str(o.expectText, 'Expected text', 500) ? { expectText: str(o.expectText, 'Expected text', 500) } : {}),
        ...(o.followRedirects === false ? { followRedirects: false } : {}),
      };
    }
    if (o.kind === 'page') {
      return {
        kind: 'page', url: checkUrl(o.url, envBase),
        ...(str(o.waitFor, 'Wait for', 500) ? { waitFor: str(o.waitFor, 'Wait for', 500) } : {}),
        ...(str(o.expectText, 'Expected text', 500) ? { expectText: str(o.expectText, 'Expected text', 500) } : {}),
      };
    }
    if (o.kind === 'test') {
      const testId = str(o.testId, 'Test', 200, true)!;
      const t = store.getTest(testId);
      if (!t || t.projectId !== ws) throw new HttpError(400, 'Pick a test from this workspace');
      if (t.platform && t.platform !== 'web') throw new HttpError(400, 'Monitors run web tests (this one is a desktop or app test)');
      const actionStep = optInt(o.actionStep, 'Action step', 0, Math.max(0, t.actions.length - 1));
      return { kind: 'test', testId, ...(actionStep !== undefined ? { actionStep } : {}) };
    }
    throw new HttpError(400, 'target.kind must be http, page or test');
  }

  function load(v: unknown, prev?: MonitorLoad): MonitorLoad {
    const o = (v ?? {}) as Record<string, unknown>;
    const L = MONITOR_LIMITS;
    return {
      iterations: int(o.iterations, 'Iterations', 1, L.iterations, prev?.iterations ?? 10),
      concurrency: int(o.concurrency, 'Concurrency', 1, L.concurrency, prev?.concurrency ?? 1),
      intervalMs: int(o.intervalMs, 'Pause between iterations', 0, L.intervalMs, prev?.intervalMs ?? 0),
      timeoutMs: int(o.timeoutMs, 'Iteration time limit', 1000, L.timeoutMs, prev?.timeoutMs ?? 30_000),
    };
  }

  function thresholds(v: unknown): MonitorThresholds {
    const o = (v ?? {}) as Record<string, unknown>;
    const out: MonitorThresholds = {};
    const a = optInt(o.loadP95Ms, 'Load p95 budget', 1, 600_000); if (a !== undefined) out.loadP95Ms = a;
    const b = optInt(o.finishP95Ms, 'Finish p95 budget', 1, 600_000); if (b !== undefined) out.finishP95Ms = b;
    const c = optInt(o.maxFailurePct, 'Allowed failures (%)', 0, 100); if (c !== undefined) out.maxFailurePct = c;
    return out;
  }

  function locations(v: unknown, ws: string): string[] {
    const list = v === undefined ? [LOCAL_LOCATION] : v;
    if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Pick at least one location');
    if (list.length > MONITOR_LIMITS.locations) throw new HttpError(400, `At most ${MONITOR_LIMITS.locations} locations`);
    const out = [...new Set(list.map(String))];
    for (const id of out) {
      if (id === LOCAL_LOCATION) { if (!monitors.localEnabled) throw new HttpError(400, 'This server does not run monitors itself (MONITOR_LOCAL=off): pick an agent location'); continue; }
      const l = store.getMonitorLocation(id);
      if (!l || l.workspaceId !== ws) throw new HttpError(400, 'Pick locations from this workspace');
    }
    return out;
  }

  function schedules(v: unknown, prev: MonitorSchedule[]): MonitorSchedule[] {
    if (v === undefined) return prev;
    if (!Array.isArray(v)) throw new HttpError(400, 'schedules must be a list');
    if (v.length > MONITOR_LIMITS.schedulesPerMonitor) throw new HttpError(400, `At most ${MONITOR_LIMITS.schedulesPerMonitor} schedules per monitor`);
    return v.map((x: Record<string, unknown>) => {
      const cron = str(x?.cron, 'Schedule', 120, true)!;
      const timezone = str(x?.timezone, 'Time zone', 64) ?? 'UTC';
      if (!isValidTimeZone(timezone)) throw new HttpError(400, `Unknown time zone "${timezone}"`);
      const c = asHttp(() => parseCron(cron));
      if (nextRun(c, Date.now(), timezone) === undefined) throw new HttpError(400, `"${cron}" never runs`);
      const old = typeof x.id === 'string' ? prev.find((p) => p.id === x.id) : undefined;
      const same = old && old.cron === cron && old.timezone === timezone;
      return { id: old?.id ?? newId('msch'), cron, timezone, enabled: x.enabled !== false, ...(old ? { lastRunAt: old.lastRunAt, lastRunId: old.lastRunId } : {}), ...(same ? { nextRunAt: old!.nextRunAt, lastSkip: old!.lastSkip } : {}) };
    });
  }

  function notify(v: unknown, prev: Monitor['notify'], ws: string): Monitor['notify'] {
    if (v === undefined) return prev;
    if (!Array.isArray(v) || v.length > 20) throw new HttpError(400, 'notify must be a list of up to 20 destinations');
    const seen = new Set<string>();
    return v.map((x: Record<string, unknown>) => {
      const id = String(x?.integrationId ?? '');
      const i = store.getIntegration(id);
      if (!i || i.workspaceId !== ws) throw new HttpError(400, 'Pick a destination from this workspace\'s Alerts settings');
      const p = d.alerts?.providers.get(i.kind);
      if (!p?.supportedEvents.includes('monitor.run')) throw new HttpError(400, `${p?.label ?? i.kind} destinations cannot receive monitor results`);
      if (seen.has(id)) throw new HttpError(400, `"${i.name}" is listed twice`);
      seen.add(id);
      const when = (x.when ?? 'failure') as MonitorNotifyWhen;
      if (!MONITOR_NOTIFY_WHEN.includes(when)) throw new HttpError(400, 'when must be failure, change or always');
      return { integrationId: id, when };
    });
  }

  function apply(body: Record<string, unknown>, base: Monitor, p: Principal): Monitor {
    const ws = base.workspaceId;
    const environmentId = body.environmentId === undefined ? base.environmentId : str(body.environmentId, 'Environment', 200);
    const env = environmentId ? store.getEnvironment(environmentId) : undefined;
    if (environmentId && (!env || env.workspaceId !== ws)) throw new HttpError(400, 'Pick an environment from this workspace');
    // A monitor runs unattended, again and again: pointing one at production is an owner's call.
    if (env?.protected && environmentId !== base.environmentId && access.roleIn(p, ws) !== 'owner') {
      throw new HttpError(403, `"${env.name}" is a protected environment: only a workspace owner can point a monitor at it`);
    }
    const next: Monitor = {
      ...base,
      name: body.name === undefined ? base.name : str(body.name, 'Name', 120, true)!,
      description: body.description === undefined ? base.description : str(body.description, 'Description', 2000),
      target: body.target === undefined ? base.target : target(body.target, ws, !!env?.baseUrl),
      load: body.load === undefined ? base.load : load(body.load, base.load),
      thresholds: body.thresholds === undefined ? base.thresholds : thresholds(body.thresholds),
      locations: body.locations === undefined ? base.locations : locations(body.locations, ws),
      environmentId,
      schedules: schedules(body.schedules, base.schedules),
      notify: notify(body.notify, base.notify, ws),
      enabled: body.enabled === undefined ? base.enabled : body.enabled !== false,
      updatedAt: Date.now(), updatedBy: p.user.id,
    };
    if (!next.environmentId) delete next.environmentId;
    if (!next.name) throw new HttpError(400, 'Name is required');
    // A relative URL needs the environment's base URL, also when only the environment changed.
    if ((next.target.kind === 'http' || next.target.kind === 'page') && next.target.url.startsWith('/') && !env?.baseUrl) {
      throw new HttpError(400, 'A path like /health needs an environment with a base URL');
    }
    return monitors.planSchedules(next);
  }

  // --- info -------------------------------------------------------------------------------------

  app.get('/api/monitors/info', wrap((req) => {
    who(req);
    return { local: monitors.localEnabled, limits: MONITOR_LIMITS, ...monitors.stats() };
  }));

  app.post('/api/monitors/cron', wrap((req) => {
    who(req);
    const cron = str(req.body?.cron, 'Schedule', 120, true)!;
    const tz = str(req.body?.timezone, 'Time zone', 64) ?? 'UTC';
    if (!isValidTimeZone(tz)) throw new HttpError(400, `Unknown time zone "${tz}"`);
    const c = asHttp(() => parseCron(cron));
    return { description: describeCron(cron), next: nextRun(c, Date.now(), tz) };
  }));

  // --- locations ----------------------------------------------------------------------------------

  app.get('/api/workspaces/:id/monitor-locations', wrap((req) => monitors.locations(workspace(req, 'viewer'))));

  app.post('/api/workspaces/:id/monitor-locations', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (store.listMonitorLocations(ws).length >= MONITOR_LIMITS.locationsPerWorkspace) throw new HttpError(400, `A workspace can have at most ${MONITOR_LIMITS.locationsPerWorkspace} locations`);
    const name = str(req.body?.name, 'Name', 60, true)!;
    if (name.toLowerCase() === 'studio' || store.listMonitorLocations(ws).some((l) => l.name.toLowerCase() === name.toLowerCase())) throw new HttpError(400, `There is already a location called "${name}"`);
    const token = newAgentToken();
    const l: MonitorLocation = {
      id: newId('mloc'), workspaceId: ws, name, ...(str(req.body?.region, 'Region', 80) ? { region: str(req.body?.region, 'Region', 80) } : {}),
      tokenHash: sha256(token), tokenHint: token.slice(-4), enabled: true, createdAt: Date.now(), createdBy: p.user.id,
    };
    store.saveMonitorLocation(l);
    access.log(p, { workspaceId: ws, action: 'monitor.location_created', targetType: 'monitor-location', targetId: l.id, details: { name: l.name } });
    // The token is shown this once.
    return { location: publicLocation(l), token };
  }));

  app.patch('/api/workspaces/:id/monitor-locations/:lid', wrap((req) => {
    const p = who(req);
    const l = locationOf(req, 'owner');
    const name = req.body?.name === undefined ? l.name : str(req.body.name, 'Name', 60, true)!;
    if (name.toLowerCase() !== l.name.toLowerCase() && (name.toLowerCase() === 'studio' || store.listMonitorLocations(l.workspaceId).some((x) => x.name.toLowerCase() === name.toLowerCase()))) throw new HttpError(400, `There is already a location called "${name}"`);
    const region = req.body?.region === undefined ? l.region : str(req.body.region, 'Region', 80);
    const next: MonitorLocation = { ...l, name, enabled: req.body?.enabled === undefined ? l.enabled : req.body.enabled !== false };
    if (region) next.region = region; else delete next.region;
    store.saveMonitorLocation(next);
    access.log(p, { workspaceId: l.workspaceId, action: 'monitor.location_updated', targetType: 'monitor-location', targetId: l.id, details: { name } });
    return publicLocation(next);
  }));

  app.post('/api/workspaces/:id/monitor-locations/:lid/token', wrap((req) => {
    const p = who(req);
    const l = locationOf(req, 'owner');
    const token = newAgentToken();
    store.saveMonitorLocation({ ...l, tokenHash: sha256(token), tokenHint: token.slice(-4) });
    access.log(p, { workspaceId: l.workspaceId, action: 'monitor.location_token_rotated', targetType: 'monitor-location', targetId: l.id, details: { name: l.name } });
    return { token };
  }));

  app.delete('/api/workspaces/:id/monitor-locations/:lid', wrap((req) => {
    const p = who(req);
    const l = locationOf(req, 'owner');
    store.deleteMonitorLocation(l.id);
    // Monitors forget it; one left with no location is turned off until someone picks another.
    for (const m of store.listMonitors(l.workspaceId)) {
      if (!m.locations.includes(l.id)) continue;
      const locs = m.locations.filter((x) => x !== l.id);
      store.saveMonitor({ ...m, locations: locs, ...(locs.length ? {} : { enabled: false }) });
    }
    access.log(p, { workspaceId: l.workspaceId, action: 'monitor.location_deleted', targetType: 'monitor-location', targetId: l.id, details: { name: l.name } });
    return { ok: true };
  }));

  // --- monitors -----------------------------------------------------------------------------------

  app.get('/api/workspaces/:id/monitors', wrap((req) => store.listMonitors(workspace(req, 'viewer'))));

  app.post('/api/workspaces/:id/monitors', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'editor');
    if (store.listMonitors(ws).length >= MONITOR_LIMITS.monitorsPerWorkspace) throw new HttpError(400, `A workspace can have at most ${MONITOR_LIMITS.monitorsPerWorkspace} monitors`);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.target === undefined) throw new HttpError(400, 'target is required (http, page or test)');
    const now = Date.now();
    const base: Monitor = {
      id: newId('mon'), workspaceId: ws, name: '', target: { kind: 'http', url: 'https://example.com' }, load: load({}), thresholds: {},
      locations: monitors.localEnabled ? [LOCAL_LOCATION] : [], schedules: [], notify: [], enabled: true,
      createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id,
    };
    const m = apply({ locations: base.locations.length ? undefined : [], ...body }, base, p);
    store.saveMonitor(m);
    access.log(p, { workspaceId: ws, action: 'monitor.created', targetType: 'monitor', targetId: m.id, details: { name: m.name, kind: m.target.kind } });
    return m;
  }));

  app.get('/api/workspaces/:id/monitors/:mid', wrap((req) => monitorOf(req, 'viewer')));

  app.patch('/api/workspaces/:id/monitors/:mid', wrap((req) => {
    const p = who(req);
    const m = monitorOf(req, 'editor');
    const fresh = apply((req.body ?? {}) as Record<string, unknown>, m, p);
    store.saveMonitor(fresh);
    access.log(p, { workspaceId: m.workspaceId, action: 'monitor.updated', targetType: 'monitor', targetId: m.id, details: { name: fresh.name } });
    return fresh;
  }));

  app.delete('/api/workspaces/:id/monitors/:mid', wrap((req) => {
    const p = who(req);
    const m = monitorOf(req, 'editor');
    for (const r of store.listMonitorRuns({ workspaceId: m.workspaceId, monitorId: m.id, limit: 20 })) if (monitors.isActive(r.id)) monitors.cancel(r.id);
    store.deleteMonitor(m.id);
    access.log(p, { workspaceId: m.workspaceId, action: 'monitor.deleted', targetType: 'monitor', targetId: m.id, details: { name: m.name } });
    return { ok: true };
  }));

  app.post('/api/workspaces/:id/monitors/:mid/runs', wrap((req) => {
    const p = who(req);
    const m = monitorOf(req, 'editor');
    if (monitors.isBusy(m.id)) throw new HttpError(409, 'This monitor is already running; wait for it to finish or cancel it');
    const run = asHttp(() => monitors.enqueue(m, { trigger: p.via === 'api-token' ? 'api' : 'manual', actorId: p.user.id }));
    access.log(p, { workspaceId: m.workspaceId, action: 'monitor.run_started', targetType: 'monitor', targetId: m.id, details: { name: m.name, runId: run.id } });
    return run;
  }));

  app.get('/api/workspaces/:id/monitor-runs', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 500);
    // Lists leave out each iteration; open a run for those.
    return store.listMonitorRuns({ workspaceId: ws, monitorId: req.query.monitorId ? String(req.query.monitorId) : undefined, limit })
      .map((r) => ({ ...r, locations: r.locations.map(({ iterations, ...l }) => ({ ...l, done: iterations.length })) }));
  }));

  app.get('/api/workspaces/:id/monitor-runs/:rid', wrap((req) => runOf(req, 'viewer')));

  app.post('/api/workspaces/:id/monitor-runs/:rid/cancel', wrap((req) => {
    const p = who(req);
    const r = runOf(req, 'editor');
    if (!monitors.cancel(r.id)) throw new HttpError(409, 'This run has already finished');
    access.log(p, { workspaceId: r.workspaceId, action: 'monitor.run_cancelled', targetType: 'monitor', targetId: r.monitorId, details: { runId: r.id } });
    return { ok: true };
  }));

  // --- agent API ----------------------------------------------------------------------------------

  /** The agent's location, from its bearer token. 401 for anything else. */
  const agent = (req: express.Request): MonitorLocation => {
    const h = String(req.headers.authorization ?? '');
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!token.startsWith(AGENT_TOKEN_PREFIX) || token.length > 200) throw new HttpError(401, 'Send the location\'s agent token as "Authorization: Bearer hwa_…"');
    const l = store.findMonitorLocationByToken(sha256(token));
    if (!l || !store.getWorkspace(l.workspaceId)) throw new HttpError(401, 'Unknown agent token (the location was deleted or its token was replaced)');
    return l;
  };
  const iterationsIn = (v: unknown): MonitorIteration[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MONITOR_LIMITS.iterations) throw new HttpError(400, `iterations must be a list of at most ${MONITOR_LIMITS.iterations}`);
    return v.filter((x) => x && typeof x === 'object') as MonitorIteration[];
  };
  const skewIn = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 86_400_000 ? Math.round(v) : undefined);

  app.post('/api/monitor-agent/poll', wrap(async (req, res) => {
    const l = agent(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    monitors.touch(l, { version: b.version as string, hostname: b.hostname as string, platform: b.platform as string, browser: b.browser === true, ip: req.socket.remoteAddress, maxConcurrency: Number(b.maxConcurrency) });
    if (!l.enabled) return { job: null, serverNow: Date.now(), paused: true, location: { name: l.name, region: l.region } };
    const wait = Math.min(Math.max(Number(b.waitMs ?? d.pollMs ?? 25_000) || 0, 0), d.pollMs ?? 25_000);
    // Stop waiting if the agent hangs up.
    let gone = false;
    res.on('close', () => { gone = true; });
    const job = await monitors.nextJob(l, wait);
    if (gone && job) {
      // Nobody is there to run it: put the location back to waiting by failing fast.
      const j = monitors.jobFor(l, job.jobId);
      if (j) monitors.finishLocation(j, [], 'The agent disconnected while taking the job', true);
      return undefined;
    }
    return { job: job ?? null, serverNow: Date.now(), location: { name: l.name, region: l.region } };
  }));

  app.post('/api/monitor-agent/jobs/:jobId/progress', wrap((req) => {
    const l = agent(req);
    const j = monitors.jobFor(l, req.params.jobId);
    if (!j) throw new HttpError(410, 'This job is over (finished, cancelled or timed out): stop running it');
    monitors.progress(j, iterationsIn(req.body?.iterations), skewIn(req.body?.clockSkewMs));
    return { ok: true };
  }));

  app.post('/api/monitor-agent/jobs/:jobId/result', wrap((req) => {
    const l = agent(req);
    const j = monitors.jobFor(l, req.params.jobId);
    if (!j) throw new HttpError(410, 'This job is over (finished, cancelled or timed out)');
    const error = str(req.body?.error, 'error', 1000);
    monitors.finishLocation(j, iterationsIn(req.body?.iterations), error, !!error, undefined, skewIn(req.body?.clockSkewMs));
    return { ok: true };
  }));
}
