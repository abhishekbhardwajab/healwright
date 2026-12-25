import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { newId, type TestCase } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import type { AlertService } from '../integrations/alerts.js';
import type { AlertMonitorRun } from '../integrations/types.js';
import type { BrowserNetworkPolicy } from '../net/browserGuard.js';
import type { ResolvedEnvironment } from '../envs/types.js';
import { applyEnvironment } from '../envs/apply.js';
import { nextRun, parseCron } from '../scripts/cron.js';
import { breaches, summarize } from './stats.js';
import { runProbe, stepNames, targetLabel } from './probe.js';
import {
  LOCAL_LOCATION, MONITOR_FINISHED, MONITOR_LIMITS, MonitorError,
  type Monitor, type MonitorIteration, type MonitorJob, type MonitorLocation, type MonitorLocationRun, type MonitorRun, type MonitorRunStatus, type MonitorTrigger,
} from './types.js';

export interface MonitorServiceOptions {
  /** false: the workspace switched monitors off, so its schedules are skipped. */
  allowed?: (workspaceId: string) => boolean;
  store: Store;
  /** What the studio's own location may reach (BROWSER_NETWORK). */
  network: BrowserNetworkPolicy;
  /** false: the studio does not run monitors itself (agents only; MONITOR_LOCAL=off). */
  localLocation?: boolean;
  /** Local location jobs at once (more wait in a queue). Default 2. */
  maxLocalRunning?: number;
  /** Iterations the studio's own location runs at once, per job. Default: no extra cap (MONITOR_LIMITS.concurrency). */
  maxLocalConcurrency?: number;
  /** An agent that does not take its job within this long is reported offline. Default 60 s. */
  pickupTimeoutMs?: number;
  /** Lead time so every location can start together. Default 3 s. */
  startLeadMs?: number;
  /** Agents seen within this long count as online. Default 90 s. */
  onlineWindowMs?: number;
  /** Environment for page and test targets (resolved with secrets). */
  environment?: (workspaceId: string, environmentId: string) => ResolvedEnvironment | undefined;
  /** The test with shared steps filled in (only from its own workspace). */
  resolveTest?: (t: TestCase) => TestCase;
  /** Passwords remembered for a test. Used only when the studio runs the monitor itself: they are not sent to agents. */
  remembered?: (t: TestCase) => Record<string, { value: string; origins: string[] }>;
  alerts?: AlertService;
  publicUrl?: string;
  workDir: string;
  broadcast?: (workspaceId: string, msg: object) => void;
  /** Scheduler tick; 0 turns it off (tests call tick()). Default 20 s. */
  tickMs?: number;
  now?: () => number;
  warn?: (m: string) => void;
}

interface Job {
  job: MonitorJob;
  locationId: string;
  workspaceId: string;
  state: 'waiting' | 'taken';
  queuedAt: number;
  takenAt?: number;
  /** Past this (studio clock), the location is given up on. */
  deadline: number;
  /** Longest the location may run once it has the job. */
  budget: number;
  /** Secrets to mask in what comes back. */
  secrets: string[];
  abort?: AbortController;
}

const err = (m: string) => new MonitorError(m);

/**
 * Runs synthetic monitors. A run fans out to its locations: the studio's own
 * ("local", run in this process) and regional agents, which long-poll for
 * jobs over HTTPS. Every location gets the same start time, so the
 * measurements are taken at the same moment. Iterations stream back as they
 * finish; when every location is done the run gets its stats, thresholds are
 * checked, and destinations hear about failures and recoveries.
 */
export class MonitorService {
  private jobs = new Map<string, Job>();
  /** Long-polling agents, by location id. */
  private waiters = new Map<string, Array<(j: Job | undefined) => void>>();
  private localQueue: Job[] = [];
  private localRunning = 0;
  private timer?: NodeJS.Timeout;
  private pending = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private o: MonitorServiceOptions) {
    // Runs in flight when the studio stopped never finish now.
    for (const m of o.store.listMonitors()) {
      for (const r of o.store.listMonitorRuns({ workspaceId: m.workspaceId, monitorId: m.id, limit: 10 })) {
        if (!MONITOR_FINISHED.includes(r.status)) {
          o.store.saveMonitorRun({ ...r, status: 'error', reason: 'The studio restarted before this run finished', finishedAt: r.finishedAt ?? this.now(),
            locations: r.locations.map((l) => (['pending', 'running'].includes(l.status) ? { ...l, status: 'error', reason: 'The studio restarted' } : l)) });
        }
      }
    }
    mkdirSync(o.workDir, { recursive: true });
    const tick = o.tickMs ?? 20_000;
    if (tick > 0) { this.timer = setInterval(() => this.tick(), Math.min(tick, 5000)); this.timer.unref?.(); }
  }

  private now() { return this.o.now?.() ?? Date.now(); }
  private warn(m: string) { (this.o.warn ?? console.warn)(m); }
  get localEnabled() { return this.o.localLocation !== false; }

  /** Locations a workspace may pick: the studio (unless off) and its agents, with online state. */
  locations(workspaceId: string) {
    const window = this.o.onlineWindowMs ?? 90_000;
    const out: Array<{ id: string; name: string; region?: string; kind: 'local' | 'agent'; online: boolean; enabled: boolean; agent?: MonitorLocation['agent']; tokenHint?: string; createdAt?: number; maxConcurrency: number; queued?: number; running?: number }> = [];
    if (this.localEnabled) out.push({ id: LOCAL_LOCATION, name: 'Studio', region: 'This server', kind: 'local', online: true, enabled: true, maxConcurrency: this.o.maxLocalConcurrency ?? MONITOR_LIMITS.concurrency, queued: this.localQueue.length, running: this.localRunning });
    for (const l of this.o.store.listMonitorLocations(workspaceId)) {
      out.push({ id: l.id, name: l.name, region: l.region, kind: 'agent', online: !!l.agent && this.now() - l.agent.lastSeenAt < window, enabled: l.enabled, agent: l.agent, tokenHint: l.tokenHint, createdAt: l.createdAt, maxConcurrency: Math.min(l.agent?.maxConcurrency ?? MONITOR_LIMITS.concurrency, MONITOR_LIMITS.concurrency) });
    }
    return out;
  }

  // --- schedules --------------------------------------------------------------------------------

  planSchedules(m: Monitor): Monitor {
    const now = this.now();
    return { ...m, schedules: m.schedules.map((s) => {
      if (!s.enabled) return { ...s, nextRunAt: undefined };
      if (s.nextRunAt && s.nextRunAt > now) return s;
      try { return { ...s, nextRunAt: nextRun(parseCron(s.cron), now, s.timezone) }; } catch { return { ...s, nextRunAt: undefined }; }
    }) };
  }

  /** Starts due scheduled runs and gives up on locations past their deadline. */
  tick() {
    if (this.closed) return;
    const now = this.now();
    for (const j of [...this.jobs.values()]) {
      if (now <= j.deadline) continue;
      j.abort?.abort();
      const why = j.state === 'waiting'
        ? (j.locationId === LOCAL_LOCATION ? 'The studio was too busy to start this location in time' : 'The agent did not pick up the job. Is `healwright agent` running for this location?')
        : 'The location did not report back in time';
      this.finishLocation(j, [], why, true);
    }
    for (const m of this.o.store.listMonitors()) {
      if (!m.enabled) continue;
      let next = m;
      let changed = false;
      for (const s of m.schedules) {
        if (!s.enabled || !s.nextRunAt || s.nextRunAt > now) continue;
        const upd: Partial<typeof s> = { nextRunAt: undefined };
        if (this.o.allowed?.(m.workspaceId) === false) upd.lastSkip = { at: now, reason: 'Synthetic monitors are turned off for this workspace' };
        else if (this.isBusy(m.id)) upd.lastSkip = { at: now, reason: 'The previous run of this monitor was still going' };
        else {
          try { const r = this.enqueue(m, { trigger: 'schedule', actorId: m.updatedBy || m.createdBy, scheduleId: s.id }); upd.lastRunAt = now; upd.lastRunId = r.id; }
          catch (e) { upd.lastSkip = { at: now, reason: (e as Error).message }; }
        }
        next = { ...next, schedules: next.schedules.map((x) => (x.id === s.id ? { ...x, ...upd } : x)) };
        changed = true;
      }
      if (changed) {
        const fresh = this.o.store.getMonitor(m.id);
        if (fresh) this.o.store.saveMonitor(this.planSchedules({ ...fresh, lastRun: this.o.store.getMonitor(m.id)?.lastRun, schedules: fresh.schedules.map((x) => next.schedules.find((y) => y.id === x.id) ?? x) }));
      }
    }
  }

  isBusy(monitorId: string) {
    return [...this.jobs.values()].some((j) => this.o.store.getMonitorRun(j.job.runId)?.monitorId === monitorId);
  }

  // --- runs ---------------------------------------------------------------------------------------

  /** Builds the job and hands it to every location. */
  enqueue(m: Monitor, o: { trigger: MonitorTrigger; actorId: string; scheduleId?: string }): MonitorRun {
    if (this.closed) throw err('The studio is shutting down');
    if (!m.enabled) throw err('This monitor is turned off');
    if (!m.locations.length) throw err('Pick at least one location');
    const locs = m.locations.map((id) => {
      if (id === LOCAL_LOCATION) {
        if (!this.localEnabled) throw err('The studio does not run monitors itself on this server (MONITOR_LOCAL=off): pick an agent location');
        return { id, name: 'Studio', region: 'This server' };
      }
      const l = this.o.store.getMonitorLocation(id);
      if (!l || l.workspaceId !== m.workspaceId) throw err('A location of this monitor was deleted: edit the monitor and pick its locations again');
      return { id, name: l.name, region: l.region, enabled: l.enabled };
    });
    const { target, secrets, label } = this.buildTarget(m);
    const now = this.now();
    const startAt = now + (this.o.startLeadMs ?? 3000);
    const run: MonitorRun = {
      id: newId('mrun'), monitorId: m.id, monitorName: m.name, workspaceId: m.workspaceId, trigger: o.trigger, ...(o.scheduleId ? { scheduleId: o.scheduleId } : {}),
      actorId: o.actorId, status: 'queued', queuedAt: now, startAt, target: m.target, targetLabel: label, load: m.load, thresholds: m.thresholds,
      locations: locs.map((l) => ({ locationId: l.id, locationName: l.name, ...(l.region ? { region: l.region } : {}), status: 'pending', iterations: [] } as MonitorLocationRun)),
    };
    this.o.store.saveMonitorRun(run);
    // Longest a location can need: iterations one after the other per worker, each up to its timeout plus the pause.
    const perWorker = Math.ceil(m.load.iterations / Math.max(1, m.load.concurrency));
    const budget = perWorker * (m.load.timeoutMs + m.load.intervalMs) + 60_000;
    for (const l of locs) {
      const job: Job = {
        job: { jobId: newId('mjob'), runId: run.id, monitorName: m.name, serverNow: now, startAt, target, load: m.load },
        locationId: l.id, workspaceId: m.workspaceId, state: 'waiting', queuedAt: now, secrets,
        deadline: startAt + (this.o.pickupTimeoutMs ?? 60_000), budget,
      };
      if ((l as { enabled?: boolean }).enabled === false) { this.jobs.set(job.job.jobId, job); this.finishLocation(job, [], 'This location is turned off', true); continue; }
      this.jobs.set(job.job.jobId, job);
      if (l.id === LOCAL_LOCATION) this.localQueue.push(job);
      else this.offer(job);
    }
    this.changed(run);
    this.pumpLocal();
    return run;
  }

  /** The job's target with environment, variables and the test filled in. */
  private buildTarget(m: Monitor): { target: MonitorJob['target']; secrets: string[]; label: string; names?: string[] } {
    const env = m.environmentId ? this.o.environment?.(m.workspaceId, m.environmentId) : undefined;
    if (m.environmentId && !env) throw err('The environment this monitor uses was deleted: edit the monitor');
    const secrets = Object.values(env?.secrets ?? {}).filter((v) => v && v.length >= 4);
    const fill = (s: string) => s
      .replace(/\$\{secret\.(\w+)\}/g, (_m, n: string) => { const v = env?.secrets[n]; if (v === undefined) throw err(`Secret ${n} is not set in ${env ? `environment "${env.name}"` : 'any environment (pick one for this monitor)'}`); return v; })
      .replace(/\$\{(\w+)\}/g, (all, n: string) => env?.variables[n] ?? all);
    const t = m.target;
    if (t.kind === 'http') {
      const url = fill(t.url);
      return { target: { ...t, url: env?.baseUrl && url.startsWith('/') ? env.baseUrl.replace(/\/+$/, '') + url : url, headers: Object.fromEntries(Object.entries(t.headers ?? {}).map(([k, v]) => [k, fill(v)])), ...(t.body !== undefined ? { body: fill(t.body) } : {}) }, secrets, label: targetLabel(t) };
    }
    if (t.kind === 'page') {
      const url = fill(t.url);
      return { target: { ...t, url: env?.baseUrl && url.startsWith('/') ? env.baseUrl.replace(/\/+$/, '') + url : url }, secrets, label: targetLabel(t) };
    }
    const stored = this.o.store.getTest(t.testId);
    if (!stored || stored.projectId !== m.workspaceId) throw err('The test this monitor runs was deleted');
    if (stored.platform && stored.platform !== 'web') throw err('Monitors run web tests (this one is a desktop or app test)');
    const full = this.o.resolveTest ? this.o.resolveTest(stored) : stored;
    const { test, variables } = applyEnvironment(full, env);
    const bound = m.locations.every((l) => l === LOCAL_LOCATION) ? this.o.remembered?.(stored) ?? {} : {};
    secrets.push(...Object.values(bound).map((b) => b.value).filter((v) => v.length >= 4));
    return { target: { kind: 'test', test, ...(Object.keys(bound).length ? { bound } : {}), ...(t.actionStep !== undefined ? { actionStep: t.actionStep } : {}), variables, secrets: env?.secrets ?? {} }, secrets, label: targetLabel(t, stored.name), names: stepNames(test) };
  }

  cancel(runId: string): boolean {
    const mine = [...this.jobs.values()].filter((j) => j.job.runId === runId);
    if (!mine.length) return false;
    for (const j of mine) { j.abort?.abort(); this.finishLocation(j, [], 'Cancelled', true, 'cancelled'); }
    return true;
  }

  isActive(runId: string) { return [...this.jobs.values()].some((j) => j.job.runId === runId); }
  stats() { return { running: [...this.jobs.values()].filter((j) => j.state === 'taken').length, waiting: [...this.jobs.values()].filter((j) => j.state === 'waiting').length }; }

  private pumpLocal() {
    const max = this.o.maxLocalRunning ?? 2;
    while (!this.closed && this.localRunning < max && this.localQueue.length) {
      const j = this.localQueue.shift()!;
      if (!this.jobs.has(j.job.jobId)) continue; // cancelled while waiting
      this.localRunning++;
      this.take(j);
      const abort = new AbortController();
      j.abort = abort;
      const workDir = path.join(this.o.workDir, j.job.jobId);
      const cap = this.o.maxLocalConcurrency;
      if (cap && j.job.load.concurrency > cap) {
        j.job = { ...j.job, load: { ...j.job.load, concurrency: cap } };
        this.updateRun(j.job.runId, (r) => ({ ...r, locations: r.locations.map((x) => (x.locationId === LOCAL_LOCATION ? { ...x, concurrencyUsed: cap } : x)) }), true);
      }
      const p = runProbe(j.job, {
        network: this.o.network, signal: abort.signal, workDir,
        onIteration: (it) => this.progress(j, [it]),
      }).then((its) => this.finishLocation(j, its), (e) => this.finishLocation(j, [], `Could not run: ${(e as Error).message}`, true))
        .finally(() => { rmSync(workDir, { recursive: true, force: true }); this.localRunning--; this.pending.delete(p); this.pumpLocal(); });
      this.pending.add(p);
    }
  }

  // --- agents -------------------------------------------------------------------------------------

  /** An agent checked in (every poll): remember what it is and when it was seen. */
  touch(l: MonitorLocation, info: { version?: string; hostname?: string; platform?: string; browser?: boolean; ip?: string; maxConcurrency?: number }) {
    const fresh = this.o.store.getMonitorLocation(l.id);
    if (!fresh) return;
    const prev = fresh.agent;
    const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.slice(0, n) : undefined);
    const agent = { version: clip(info.version, 40), hostname: clip(info.hostname, 120), platform: clip(info.platform, 40), browser: info.browser === true, ip: clip(info.ip, 60), lastSeenAt: this.now(),
      ...(Number.isInteger(info.maxConcurrency) && info.maxConcurrency! > 0 ? { maxConcurrency: Math.min(info.maxConcurrency!, 1000) } : {}) };
    // The store is written at most every 15 s per agent (polls are frequent).
    if (prev && this.now() - prev.lastSeenAt < 15_000 && prev.version === agent.version && prev.hostname === agent.hostname && prev.maxConcurrency === agent.maxConcurrency) return;
    this.o.store.saveMonitorLocation({ ...fresh, agent });
    this.o.broadcast?.(fresh.workspaceId, { t: 'monitorLocation', workspaceId: fresh.workspaceId, locationId: fresh.id });
  }

  /** Long poll: resolves with the next job for this location, or undefined after waitMs. */
  nextJob(l: MonitorLocation, waitMs: number): Promise<MonitorJob | undefined> {
    const ready = [...this.jobs.values()].find((j) => j.locationId === l.id && j.state === 'waiting');
    if (ready) { this.take(ready); return Promise.resolve(this.forAgent(ready, l)); }
    if (this.closed || waitMs <= 0) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const list = this.waiters.get(l.id) ?? [];
      const fn = (j: Job | undefined) => { clearTimeout(t); resolve(j ? this.forAgent(j, l) : undefined); };
      const t = setTimeout(() => { const now = this.waiters.get(l.id) ?? []; this.waiters.set(l.id, now.filter((x) => x !== fn)); resolve(undefined); }, waitMs);
      list.push(fn);
      this.waiters.set(l.id, list);
    });
  }

  /** The job as the agent gets it: never more at once than that agent says it can run. */
  private forAgent(j: Job, l: MonitorLocation): MonitorJob {
    const max = this.o.store.getMonitorLocation(l.id)?.agent?.maxConcurrency;
    if (max && j.job.load.concurrency > max) {
      j.job = { ...j.job, load: { ...j.job.load, concurrency: max } };
      this.updateRun(j.job.runId, (r) => ({ ...r, locations: r.locations.map((x) => (x.locationId === l.id ? { ...x, concurrencyUsed: max } : x)) }), true);
    }
    return { ...j.job, serverNow: this.now() };
  }

  private offer(j: Job) {
    const list = this.waiters.get(j.locationId);
    const fn = list?.shift();
    if (fn) { this.take(j); fn(j); }
  }

  private take(j: Job) {
    j.state = 'taken';
    j.takenAt = this.now();
    j.deadline = Math.max(j.job.startAt, j.takenAt) + j.budget;
    this.updateRun(j.job.runId, (r) => ({
      ...r, status: 'running', startedAt: r.startedAt ?? Math.max(j.job.startAt, this.now()),
      locations: r.locations.map((x) => (x.locationId === j.locationId ? { ...x, status: 'running', startedAt: j.job.startAt } : x)),
    }));
  }

  /** The job, if it belongs to this location and is still running. */
  jobFor(l: MonitorLocation, jobId: string): Job | undefined {
    const j = this.jobs.get(jobId);
    return j && j.locationId === l.id && j.workspaceId === l.workspaceId ? j : undefined;
  }

  /** Iterations as they finish (an agent sends them in small batches). */
  progress(j: Job, its: MonitorIteration[], clockSkewMs?: number) {
    if (!this.jobs.has(j.job.jobId)) return;
    const clean = its.map((x) => this.cleanIteration(x, j));
    this.updateRun(j.job.runId, (r) => ({
      ...r, locations: r.locations.map((x) => {
        if (x.locationId !== j.locationId) return x;
        const seen = new Set(x.iterations.map((y) => y.i));
        const merged = [...x.iterations, ...clean.filter((y) => !seen.has(y.i))].sort((a, b) => a.i - b.i);
        return { ...x, iterations: merged, ...(clockSkewMs !== undefined ? { clockSkewMs } : {}) };
      }),
    }), true);
  }

  /** What an agent says about an iteration is checked and clipped before it is stored. */
  private cleanIteration(x: MonitorIteration, j: Job): MonitorIteration {
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 86_400_000 ? Math.round(v * 10) / 10 : undefined);
    const mask = (s: string) => { let out = s; for (const v of j.secrets) out = out.split(v).join('••••'); return out; };
    const i = Number.isInteger(x?.i) && x.i >= 0 && x.i < j.job.load.iterations ? x.i : -1;
    const it: MonitorIteration = { i, ok: x?.ok === true, startedAt: num(x?.startedAt) ?? (typeof x?.startedAt === 'number' ? x.startedAt : this.now()) };
    if (typeof x?.startedAt === 'number' && Number.isFinite(x.startedAt)) it.startedAt = x.startedAt;
    const load = num(x?.loadMs), finish = num(x?.finishMs);
    if (load !== undefined) it.loadMs = load;
    if (finish !== undefined) it.finishMs = finish;
    if (Number.isInteger(x?.status) && x.status! >= 0 && x.status! < 1000) it.status = x.status;
    if (typeof x?.error === 'string') it.error = mask(x.error.slice(0, 500));
    if (x?.timings && typeof x.timings === 'object') {
      const t: NonNullable<MonitorIteration['timings']> = {};
      for (const k of ['dnsMs', 'connectMs', 'tlsMs', 'ttfbMs', 'domContentLoadedMs', 'firstPaintMs', 'bytes'] as const) { const v = k === 'bytes' ? (Number.isInteger(x.timings[k]) && x.timings[k]! >= 0 ? x.timings[k] : undefined) : num(x.timings[k]); if (v !== undefined) t[k] = v; }
      it.timings = t;
    }
    if (Array.isArray(x?.steps)) it.steps = x.steps.slice(0, 500).map((s) => ({ index: Number.isInteger(s?.index) ? s.index : -1, ...(num(s?.durationMs) !== undefined ? { durationMs: num(s.durationMs) } : {}), status: String(s?.status ?? '').slice(0, 20) })).filter((s) => s.index >= 0);
    return it;
  }

  /** A location finished (all iterations in), failed to run, or was given up on. */
  finishLocation(j: Job, its: MonitorIteration[], reason?: string, isError = false, status?: 'cancelled', clockSkewMs?: number) {
    if (!this.jobs.delete(j.job.jobId)) return;
    const qi = this.localQueue.indexOf(j);
    if (qi >= 0) this.localQueue.splice(qi, 1);
    const clean = its.map((x) => this.cleanIteration(x, j)).filter((x) => x.i >= 0);
    let finished: MonitorRun | undefined;
    this.updateRun(j.job.runId, (r) => {
      const names = j.job.target.kind === 'test' ? stepNames(j.job.target.test) : undefined;
      const locations = r.locations.map((x): MonitorLocationRun => {
        if (x.locationId !== j.locationId) return x;
        const seen = new Map(x.iterations.map((y) => [y.i, y]));
        for (const y of clean) seen.set(y.i, y);
        const all = [...seen.values()].sort((a, b) => a.i - b.i);
        const stats = all.length ? summarize(all, names) : undefined;
        const br = stats && !isError && status !== 'cancelled' ? breaches(stats, r.thresholds) : [];
        if (stats && !isError && all.length < r.load.iterations && status !== 'cancelled') br.unshift(`Only ${all.length} of ${r.load.iterations} iterations ran`);
        const st = status ?? (isError ? 'error' : br.length ? 'failed' : 'passed');
        return {
          ...x, iterations: all, status: st, finishedAt: this.now(), ...(stats ? { stats } : {}), ...(br.length ? { breaches: br } : {}),
          ...(reason || br.length ? { reason: reason ?? br.join('; ') } : {}), ...(clockSkewMs !== undefined ? { clockSkewMs } : {}),
        };
      });
      const done = locations.every((x) => !['pending', 'running'].includes(x.status));
      if (!done) return { ...r, locations };
      const allIts = locations.flatMap((x) => x.iterations);
      const statuses = locations.map((x) => x.status);
      const overall: MonitorRunStatus = statuses.every((s) => s === 'cancelled') ? 'cancelled' : statuses.includes('failed') ? 'failed' : statuses.includes('error') ? 'error' : statuses.includes('cancelled') ? 'cancelled' : 'passed';
      const bad = locations.filter((x) => x.status !== 'passed' && x.reason);
      finished = {
        ...r, locations, status: overall, finishedAt: this.now(), ...(allIts.length ? { stats: summarize(allIts, names) } : {}),
        ...(bad.length ? { reason: bad.map((x) => `${x.locationName}: ${x.reason}`).join(' · ').slice(0, 1000) } : {}),
      };
      return finished;
    });
    if (finished) this.onFinished(finished);
  }

  private updateRun(runId: string, fn: (r: MonitorRun) => MonitorRun, quiet = false) {
    const r = this.o.store.getMonitorRun(runId);
    if (!r || MONITOR_FINISHED.includes(r.status)) return;
    const next = fn(r);
    this.o.store.saveMonitorRun(next);
    if (!quiet || next.status !== r.status) this.changed(next);
    else this.o.broadcast?.(next.workspaceId, { t: 'monitorProgress', workspaceId: next.workspaceId, monitorId: next.monitorId, runId: next.id });
  }

  private changed(r: MonitorRun) { this.o.broadcast?.(r.workspaceId, { t: 'monitorRun', workspaceId: r.workspaceId, monitorId: r.monitorId, runId: r.id, status: r.status }); }

  private onFinished(r: MonitorRun) {
    const m = this.o.store.getMonitor(r.monitorId);
    if (!m) return;
    const prev = m.lastRun;
    this.o.store.saveMonitor({ ...m, lastRun: { id: r.id, status: r.status, at: r.finishedAt ?? this.now(), summary: r.stats ? { count: r.stats.count, failed: r.stats.failed, loadP95: r.stats.load?.p95, finishP95: r.stats.finish?.p95 } : undefined } });
    if (!this.o.alerts || r.status === 'cancelled') return;
    const changedStatus = !!prev && prev.status !== r.status;
    const alert: AlertMonitorRun = {
      monitorId: m.id, monitorName: m.name, runId: r.id, status: r.status as AlertMonitorRun['status'], trigger: r.trigger, target: r.targetLabel, iterations: r.load.iterations,
      locations: r.locations.map((l) => ({ name: l.locationName + (l.region ? ` (${l.region})` : ''), status: l.status, passed: l.stats?.passed ?? 0, count: l.stats?.count ?? 0, loadP95: l.stats?.load?.p95, finishP95: l.stats?.finish?.p95, ...(l.status !== 'passed' && l.reason ? { reason: l.reason } : {}) })),
      ...(changedStatus ? { previous: prev!.status === 'passed' ? 'passing' : prev!.status } : {}),
    };
    const runUrl = this.o.publicUrl ? `${this.o.publicUrl.replace(/\/+$/, '')}/#/monitors?run=${encodeURIComponent(r.id)}` : undefined;
    for (const n of m.notify) {
      const send = n.when === 'always' || (n.when === 'failure' && r.status !== 'passed') || (n.when === 'change' && (changedStatus || (!prev && r.status !== 'passed')))
        // "failure" also tells people when it is healthy again, so a red alert never hangs without its green one.
        || (n.when === 'failure' && r.status === 'passed' && !!prev && prev.status !== 'passed');
      if (!send) continue;
      const p = this.o.alerts.sendMonitorRun(n.integrationId, alert, { runUrl }).catch((e) => this.warn(`monitors: alert failed: ${(e as Error).message}`));
      this.pending.add(p);
      void p.finally(() => this.pending.delete(p));
    }
  }

  /** Resolves when nothing is running (tests). */
  async idle(timeoutMs = 60_000) {
    const until = Date.now() + timeoutMs;
    while ((this.jobs.size || this.pending.size) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  }

  async close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const list of this.waiters.values()) for (const fn of list) fn(undefined);
    this.waiters.clear();
    for (const j of [...this.jobs.values()]) { j.abort?.abort(); this.finishLocation(j, [], 'The studio is shutting down', true); }
    await Promise.allSettled([...this.pending]);
  }
}

