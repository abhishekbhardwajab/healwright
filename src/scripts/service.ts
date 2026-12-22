import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, constants as fsc, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { newId } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import type { RunBatch, RunRecord } from '../insights/types.js';
import type { CiMetadata } from '../ci/types.js';
import type { AlertService } from '../integrations/alerts.js';
import type { AlertSuiteRun } from '../integrations/types.js';
import { describeCron, nextRun, parseCron } from './cron.js';
import type { ScriptExecutor } from './executor.js';
import { hostBaseEnv } from './executor.js';
import { findFiles } from './glob.js';
import { MAX_RESULT_FILE_BYTES, mergeResults, parseResultFile, totalsOf } from './results.js';
import { gitClone, writeFiles, type GitPolicy, type SuiteSourceStore } from './sources.js';
import type { ArchiveFile } from './archive.js';
import { FINISHED, runtimePreset, SuiteError, type LocalRunInfo, type PublicSuite, type ScriptRun, type ScriptRunStatus, type ScriptSuite, type ScriptTestResult, type ScriptTrigger, type SuiteSchedule } from './types.js';

/** Inline log kept on the run record (the full log is a file next to it). */
export const LOG_TAIL_BYTES = 64 * 1024;
/** Full log file cap. */
export const LOG_FILE_BYTES = 5 * 1024 * 1024;

export interface ScriptServiceOptions {
  /** false: the workspace switched script suites off, so its schedules are skipped. */
  allowed?: (workspaceId: string) => boolean;
  store: Store;
  tenant: string;
  keys: KeyProvider;
  executor: ScriptExecutor;
  sources: SuiteSourceStore;
  /** Run folders and logs live under here. */
  runsDir: string;
  alerts?: AlertService;
  /** Studio address for "Open run" links. */
  publicUrl?: string;
  /** Suite runs at once. Default 2. */
  maxRunning?: number;
  /** Runs that may wait, per workspace. Default 20. */
  maxQueuedPerWorkspace?: number;
  /** Upper bound on a suite's timeout. Default 180 minutes. */
  maxTimeoutMinutes?: number;
  git?: GitPolicy;
  /** Grid address handed to runs with useGrid (what the run can reach: host.docker.internal for docker). */
  gridUrl?: () => string | undefined;
  /** A short-lived credential for the grid on behalf of a user; revoke() after the run. */
  gridCredential?: (userId: string, ttlMs: number, workspaceId: string) => { token: string; revoke: () => void } | undefined;
  /** Live updates to the UI. */
  broadcast?: (workspaceId: string, msg: object) => void;
  /** Scheduler tick. Default 20 s; 0 turns the scheduler off (tests drive it with tick()). */
  tickMs?: number;
  /** Host environment variables runs may also see (SCRIPTS_PASS_ENV). */
  passEnv?: string[];
  warn?: (msg: string) => void;
  now?: () => number;
}

interface Active { run: ScriptRun; abort: AbortController }

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/**
 * Runs script suites: one queue for the studio, a fixed number at once,
 * schedules checked on a timer. Every run gets a fresh folder, the suite's
 * files (or a fresh clone), a scrubbed environment and a time limit; its
 * results go into run history (dashboard, flaky ranking, alerts) and to the
 * destinations the suite chose.
 */
export class ScriptService {
  private queue: Array<{ run: ScriptRun; envExtra?: Record<string, string> }> = [];
  private active = new Map<string, Active>();
  private timer?: NodeJS.Timeout;
  private pending = new Set<Promise<void>>();
  private closed = false;

  constructor(private o: ScriptServiceOptions) {
    // Runs that were queued or running when the studio stopped never finish now.
    for (const s of o.store.listSuites()) {
      for (const r of o.store.listScriptRuns({ workspaceId: s.workspaceId, suiteId: s.id, limit: 20 })) {
        if (!FINISHED.includes(r.status)) {
          o.store.saveScriptRun({ ...r, status: 'error', reason: 'The studio restarted before this run finished', finishedAt: r.finishedAt ?? this.now() });
          // Files sent from someone's machine for a run that never happened.
          if (r.local) rmSync(path.join(o.runsDir, r.id.replace(/[^a-zA-Z0-9_-]/g, ''), 'local'), { recursive: true, force: true });
        }
      }
    }
    const tick = o.tickMs ?? 20_000;
    if (tick > 0) { this.timer = setInterval(() => this.tick(), tick); this.timer.unref?.(); }
  }

  get executorId() { return this.o.executor.id; }
  describeExecutor() { return this.o.executor.describe(); }
  get gridAvailable() { return !!this.o.gridUrl?.(); }
  private now() { return this.o.now?.() ?? Date.now(); }
  private warn(m: string) { (this.o.warn ?? console.warn)(m); }

  // --- secrets --------------------------------------------------------------------------------

  sealEnv(s: Pick<ScriptSuite, 'id' | 'workspaceId'>, env: Record<string, string>): Sealed | undefined {
    const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === 'string' && v !== ''));
    if (!Object.keys(clean).length) return undefined;
    return seal(JSON.stringify({ v: 1, suiteId: s.id, workspaceId: s.workspaceId, env: clean }), this.o.keys, this.o.tenant);
  }

  openEnv(s: Pick<ScriptSuite, 'id' | 'workspaceId' | 'secretEnv'>): Record<string, string> {
    if (!s.secretEnv) return {};
    const o = JSON.parse(unseal(s.secretEnv, this.o.keys, this.o.tenant)) as { suiteId: string; workspaceId: string; env: Record<string, string> };
    if (o.suiteId !== s.id || o.workspaceId !== s.workspaceId) throw new SuiteError('Suite secrets do not belong to this suite');
    return o.env;
  }

  publicSuite(s: ScriptSuite): PublicSuite {
    const { secretEnv: _s, ...rest } = s;
    return rest;
  }

  // --- schedules ------------------------------------------------------------------------------

  /** Fills nextRunAt for schedules that lack it (new, edited, re-enabled). */
  planSchedules(s: ScriptSuite): ScriptSuite {
    const now = this.now();
    return { ...s, schedules: s.schedules.map((x) => (x.enabled && s.enabled ? { ...x, nextRunAt: x.nextRunAt && x.nextRunAt > now ? x.nextRunAt : nextRun(parseCron(x.cron), now, x.timezone) } : { ...x, nextRunAt: undefined })) };
  }

  /** Starts every schedule that is due. Called on a timer; tests call it directly. */
  tick() {
    if (this.closed) return;
    const now = this.now();
    for (const s0 of this.o.store.listSuites()) {
      if (!s0.enabled) continue;
      let s = s0, changed = false;
      for (const sch of s0.schedules) {
        if (!sch.enabled) continue;
        if (!sch.nextRunAt) { changed = true; continue; }
        if (sch.nextRunAt > now) continue;
        // Missed by more than one interval (the studio was down): skip to the next one rather than run a burst.
        const late = now - sch.nextRunAt > 10 * 60_000;
        const upd: Partial<SuiteSchedule> = { nextRunAt: nextRun(parseCron(sch.cron), now, sch.timezone) };
        if (late) upd.lastSkip = { at: now, reason: `Missed the ${new Date(sch.nextRunAt).toISOString()} run (the studio was not running)` };
        else if (this.o.allowed?.(s.workspaceId) === false) upd.lastSkip = { at: now, reason: 'Script suites are turned off for this workspace' };
        else {
          // Someone's IDE run of the suite's settings does not hold up the schedule.
          const busy = [...this.active.values()].some((a) => a.run.suiteId === s.id && !a.run.local) || this.queue.some((q) => q.run.suiteId === s.id && !q.run.local);
          if (busy) upd.lastSkip = { at: now, reason: 'The previous run of this suite was still going' };
          else {
            try {
              const run = this.enqueue(s, { trigger: 'schedule', scheduleId: sch.id, actorId: s.updatedBy || s.createdBy, env: sch.env });
              upd.lastRunAt = now; upd.lastRunId = run.id;
            } catch (e) { upd.lastSkip = { at: now, reason: (e as Error).message }; }
          }
        }
        s = { ...s, schedules: s.schedules.map((x) => (x.id === sch.id ? { ...x, ...upd } : x)) };
        changed = true;
      }
      if (changed) {
        const fresh = this.o.store.getSuite(s.id);
        if (fresh) this.o.store.saveSuite(this.planSchedules({ ...fresh, schedules: fresh.schedules.map((x) => s.schedules.find((y) => y.id === x.id) ?? x) }));
      }
    }
  }

  // --- runs -----------------------------------------------------------------------------------

  /**
   * Queues a run. With `local`, the run uses files sent from someone's machine
   * (written to the run's own folder now, never to the suite's files) and the
   * suite's settings: runtime, image, results, variables, time limit.
   */
  enqueue(s: ScriptSuite, o: { trigger: ScriptTrigger; actorId: string; scheduleId?: string; env?: Record<string, string>; local?: { files: ArchiveFile[] } & Omit<LocalRunInfo, 'files' | 'bytes'> }): ScriptRun {
    if (this.closed) throw new SuiteError('The studio is shutting down');
    if (!s.enabled) throw new SuiteError('This suite is turned off');
    const waiting = this.queue.filter((q) => q.run.workspaceId === s.workspaceId).length;
    if (waiting >= (this.o.maxQueuedPerWorkspace ?? 20)) throw new SuiteError(`This workspace already has ${waiting} suite runs waiting; try again later`);
    const run: ScriptRun = {
      id: newId('srun'), suiteId: s.id, suiteName: s.name, workspaceId: s.workspaceId, trigger: o.trigger, ...(o.scheduleId ? { scheduleId: o.scheduleId } : {}),
      actorId: o.actorId, status: 'queued', queuedAt: this.now(), executor: this.o.executor.id, tests: [], resultFiles: [], log: '',
    };
    if (o.local) {
      if (s.localRuns === false) throw new SuiteError('The suite owner has turned off runs from local files for this suite');
      const { files, ...info } = o.local;
      if (!files.length) throw new SuiteError('No files were sent');
      run.local = { ...info, files: files.length, bytes: files.reduce((n, f) => n + f.data.length, 0) };
      writeFiles(this.localDir(run.id), files);
    }
    this.o.store.saveScriptRun(run);
    this.queue.push({ run, envExtra: o.env });
    this.changed(run);
    this.pump();
    return run;
  }

  cancel(runId: string): boolean {
    const qi = this.queue.findIndex((q) => q.run.id === runId);
    if (qi >= 0) {
      const [q] = this.queue.splice(qi, 1);
      const r = { ...q.run, status: 'cancelled' as const, finishedAt: this.now(), reason: 'Cancelled before it started' };
      if (r.local) rmSync(this.localDir(r.id), { recursive: true, force: true });
      this.o.store.saveScriptRun(r);
      this.changed(r);
      return true;
    }
    const a = this.active.get(runId);
    if (!a) return false;
    a.abort.abort();
    return true;
  }

  isActive(runId: string) { return this.active.has(runId) || this.queue.some((q) => q.run.id === runId); }
  stats() { return { running: this.active.size, queued: this.queue.length, maxRunning: this.o.maxRunning ?? 2 }; }

  private localDir(runId: string) { return path.join(this.o.runsDir, runId.replace(/[^a-zA-Z0-9_-]/g, ''), 'local'); }

  /** Path of a run's full log file. */
  logFile(runId: string) { return path.join(this.o.runsDir, runId.replace(/[^a-zA-Z0-9_-]/g, ''), 'output.log'); }

  private pump() {
    while (!this.closed && this.active.size < (this.o.maxRunning ?? 2) && this.queue.length) {
      const next = this.queue.shift()!;
      const abort = new AbortController();
      this.active.set(next.run.id, { run: next.run, abort });
      const p = this.execute(next.run, abort.signal, next.envExtra)
        .catch((e) => this.warn(`scripts: run ${next.run.id} crashed: ${(e as Error).message}`))
        .finally(() => { this.active.delete(next.run.id); this.pending.delete(p); this.pump(); });
      this.pending.add(p);
    }
  }

  private changed(r: ScriptRun) { this.o.broadcast?.(r.workspaceId, { t: 'scriptRun', workspaceId: r.workspaceId, suiteId: r.suiteId, runId: r.id, status: r.status }); }

  private async execute(queued: ScriptRun, signal: AbortSignal, envExtra?: Record<string, string>) {
    const suite = this.o.store.getSuite(queued.suiteId);
    let run: ScriptRun = { ...queued, status: 'running', startedAt: this.now() };
    const save = () => { this.o.store.saveScriptRun(run); this.changed(run); };
    if (!suite) {
      run = { ...run, status: 'error', reason: 'The suite was deleted', finishedAt: this.now() }; save();
      if (run.local) rmSync(path.join(this.o.runsDir, run.id), { recursive: true, force: true });
      return;
    }
    const local = run.local;
    const setup = local ? (local.setup ?? suite.setup) : suite.setup;
    const command = local?.command ?? suite.command;
    save();

    const base = path.join(this.o.runsDir, run.id);
    const work = path.join(base, 'work');
    mkdirSync(work, { recursive: true });
    const logPath = this.logFile(run.id);
    let secrets: Record<string, string> = {};
    let tail = '', logBytes = 0, truncated = false;
    const mask = (s: string) => { let out = s; for (const v of Object.values(secrets)) if (v && v.length >= 4) out = out.split(v).join('••••'); return out; };
    let pendingLine = '';
    const out = (chunk: string) => {
      // Mask whole lines, so a secret split across two chunks is still caught.
      const text = pendingLine + chunk;
      const cut = text.lastIndexOf('\n');
      if (cut < 0 && text.length < 8192) { pendingLine = text; return; }
      const ready = cut < 0 ? text : text.slice(0, cut + 1);
      pendingLine = cut < 0 ? '' : text.slice(cut + 1);
      write(mask(ready));
    };
    const write = (s: string) => {
      tail = (tail + s).slice(-LOG_TAIL_BYTES);
      if (logBytes < LOG_FILE_BYTES) {
        const part = s.slice(0, LOG_FILE_BYTES - logBytes);
        try { appendFileSync(logPath, part); } catch { /* disk trouble: the tail still has it */ }
        logBytes += Buffer.byteLength(part);
        if (part.length < s.length) { truncated = true; try { appendFileSync(logPath, '\n[healwright] log cut at 5 MB\n'); } catch { /* ignore */ } }
      } else truncated = true;
    };
    const note = (m: string) => out(`[healwright] ${m}\n`);
    let grid: { token: string; revoke: () => void } | undefined;
    let status: ScriptRunStatus = 'error';
    let reason: string | undefined;
    let tests: ScriptTestResult[] = [];
    let resultFiles: string[] = [];
    let exitCode: number | null | undefined;
    const t0 = this.now();
    try {
      // Files from someone's machine get the suite's secrets only when an owner sent them.
      secrets = !local || local.secrets ? this.openEnv(suite) : {};
      if (local && !local.secrets && suite.secretEnv) note(`The suite's secret variables (${Object.keys(suite.secretHints).join(', ')}) are not given to runs of local files started by an editor`);
      // 1. Files.
      if (local) {
        rmSync(work, { recursive: true, force: true });
        renameSync(this.localDir(run.id), work);
        note(`Using ${local.files} file(s) sent from ${local.label ? `"${local.label}"` : 'a local folder'} with the suite's settings${local.command ? ' and a command of their own' : ''}`);
      } else if (suite.source.kind === 'upload') {
        if (!(await this.o.sources.copyTo(this.o.tenant, suite.id, work))) throw new SuiteError('The suite has no uploaded files; upload them again');
        note(`Copied ${suite.source.files} uploaded file(s) (${suite.source.fileName})`);
      } else if (suite.source.kind === 'git') {
        const repo = path.join(base, 'repo');
        const { commit } = await gitClone({ url: suite.source.url, ref: suite.source.ref, token: secrets.GIT_TOKEN, dest: repo, policy: this.o.git, onOutput: out, timeoutMs: 5 * 60_000 });
        if (commit) run = { ...run, commit };
        // The run folder is the repository (or a folder inside it).
        rmSync(work, { recursive: true, force: true });
        const dir = suite.source.dir ? path.join(repo, ...suite.source.dir.split('/')) : repo;
        if (!path.resolve(dir).startsWith(path.resolve(repo)) || !existsSync(dir)) throw new SuiteError(`Folder "${suite.source.dir}" is not in the repository`);
        rmSync(path.join(repo, '.git'), { recursive: true, force: true });
        renameSync(dir, work);
        note(`Checked out ${suite.source.url}${suite.source.ref ? ` @ ${suite.source.ref}` : ''}${commit ? ` (${commit.slice(0, 12)})` : ''}`);
      }
      if (signal.aborted) throw new SuiteError('Cancelled');

      // 2. Environment: nothing of the studio's own, only what the suite set.
      const env: Record<string, string> = {
        ...(this.o.executor.id === 'local' ? hostBaseEnv(work, this.o.passEnv) : Object.fromEntries((this.o.passEnv ?? []).filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]!]))),
        CI: 'true', HEALWRIGHT: '1', HEALWRIGHT_RUN_ID: run.id, HEALWRIGHT_SUITE: suite.name, HEALWRIGHT_TRIGGER: run.trigger,
        ...(local ? { HEALWRIGHT_LOCAL_RUN: '1' } : {}),
        ...suite.env, ...(envExtra ?? {}), ...secrets,
      };
      delete env.GIT_TOKEN;
      const gridUrl = this.o.gridUrl?.();
      if (suite.useGrid && !gridUrl) note('This suite asks for the WebDriver grid, but the grid is off or not reachable from runs (see SCRIPTS_GRID_URL)');
      if (suite.useGrid && gridUrl) {
        grid = this.o.gridCredential?.(run.actorId, suite.timeoutMinutes * 60_000 + 5 * 60_000, suite.workspaceId);
        const u = new URL(gridUrl);
        if (grid) { u.username = 'healwright'; u.password = grid.token; secrets = { ...secrets, __grid: grid.token }; }
        const hub = u.toString().replace(/\/$/, '');
        Object.assign(env, {
          HEALWRIGHT_GRID_URL: hub, SELENIUM_REMOTE_URL: hub, SELENIUM_GRID_URL: hub, REMOTE_WEBDRIVER_URL: hub,
          ...(grid ? { HEALWRIGHT_TOKEN: grid.token } : {}),
        });
        note(`WebDriver grid: ${gridUrl} (credentials in HEALWRIGHT_GRID_URL / SELENIUM_REMOTE_URL)`);
      }

      // 3. Run.
      // The suite's image, else its runtime's (a suite made through the API without one).
      const image = suite.image ?? runtimePreset(suite.runtime)?.image;
      note(`Running on: ${this.o.executor.describe()}${image ? `, image ${image}` : ''}`);
      const res = await this.o.executor.run({
        runId: run.id, workDir: work, setup, command, env,
        timeoutMs: suite.timeoutMinutes * 60_000, image, onOutput: out, signal,
      });
      exitCode = res.exitCode;
      if (pendingLine) { write(mask(pendingLine)); pendingLine = ''; }

      // 4. Results.
      resultFiles = findFiles(work, suite.results);
      const lists: ScriptTestResult[][] = [];
      for (const f of resultFiles) {
        try {
          const text = readInside(work, f);
          const parsed = parseResultFile(f, text);
          if (parsed.format === 'none') { note(`${f}: not JUnit XML, TRX or results.json; skipped`); continue; }
          lists.push(parsed.tests);
          note(`${f}: ${parsed.tests.length} test(s) (${parsed.format})`);
        } catch (e) { note(`${f}: could not read results: ${(e as Error).message}`); }
      }
      tests = mergeResults(lists);

      if (res.startError) { status = 'error'; reason = res.startError; }
      else if (res.cancelled) { status = 'cancelled'; reason = 'Cancelled'; }
      else if (res.timedOut) { status = 'timeout'; reason = `Stopped after the ${suite.timeoutMinutes}-minute time limit${res.phase === 'setup' ? ' (still in setup)' : ''}`; }
      else if (res.phase === 'setup') { status = 'error'; reason = `Setup failed with exit code ${res.exitCode} (${setup})`; }
      else if (tests.length) {
        const t = totalsOf(tests);
        status = t.failed ? 'failed' : res.exitCode === 0 ? 'passed' : 'failed';
        if (!t.failed && res.exitCode !== 0) reason = `Every test passed but the command exited with code ${res.exitCode}`;
      } else {
        status = res.exitCode === 0 ? 'passed' : 'failed';
        if (!resultFiles.length && suite.results.length) note(`No result files matched ${suite.results.join(', ')}; the exit code decides the result`);
        reason = res.exitCode === 0 ? undefined : `The command exited with code ${res.exitCode}`;
      }
    } catch (e) {
      status = signal.aborted ? 'cancelled' : 'error';
      reason = signal.aborted ? 'Cancelled' : (e as Error).message;
      note(reason);
    } finally {
      grid?.revoke();
      if (pendingLine) write(mask(pendingLine));
      try { rmSync(work, { recursive: true, force: true }); rmSync(path.join(base, 'repo'), { recursive: true, force: true }); rmSync(path.join(base, 'home'), { recursive: true, force: true }); rmSync(path.join(base, 'tmp'), { recursive: true, force: true }); rmSync(path.join(base, 'local'), { recursive: true, force: true }); }
      catch (e) { this.warn(`scripts: could not clean up ${base}: ${(e as Error).message}`); }
    }

    const finishedAt = this.now();
    // Masks secrets in test errors too (a test may print a password it was given).
    tests = tests.map((t) => (t.error ? { ...t, error: mask(t.error) } : t));
    const totals = totalsOf(tests);
    run = {
      ...run, status, finishedAt, exitCode, ...(reason ? { reason: mask(reason) } : {}), tests, resultFiles,
      totals, log: mask(tail), ...(truncated ? { logTruncated: true } : {}),
    };
    // "Changed since last time" compares with the suite's own runs, not someone's work in progress.
    const prev = this.o.store.listScriptRuns({ workspaceId: suite.workspaceId, suiteId: suite.id, limit: 20 }).find((r) => r.id !== run.id && !r.local && FINISHED.includes(r.status) && r.status !== 'cancelled');

    // 5. History: one record per test (or one for the whole suite), so the dashboard, flaky ranking and alerts see script runs.
    // Local runs stay out of history unless the sender asked (they are work in progress).
    const { batch, records } = local && !local.history ? { batch: undefined, records: [] as RunRecord[] } : this.toHistory(suite, run, t0, finishedAt);
    if (batch && records.length) {
      for (const r of records) this.o.store.saveRun(r);
      this.o.store.saveBatch(batch);
      run.batchId = batch.id;
      this.o.broadcast?.(suite.workspaceId, { t: 'runsChanged', workspaceId: suite.workspaceId });
    }
    this.o.store.saveScriptRun(run);
    const latest = local ? undefined : this.o.store.getSuite(suite.id);
    if (latest) this.o.store.saveSuite({ ...latest, lastRun: { id: run.id, status: run.status, at: finishedAt, totals } });
    this.changed(run);

    // 6. Tell people.
    if (this.o.alerts && status !== 'cancelled' && (!local || local.notify)) {
      const explicit = new Set(suite.notify.map((n) => n.integrationId));
      const subscribed = this.o.store.listIntegrations(suite.workspaceId).filter((i) => i.enabled && i.events.includes('suite.run') && !explicit.has(i.id));
      const targets = [
        ...suite.notify.filter((n) => n.when === 'always' || (n.when === 'failure' && status !== 'passed') || (n.when === 'change' && (!prev || prev.status !== status))).map((n) => n.integrationId),
        ...subscribed.map((i) => i.id),
      ];
      const ci = batch?.ci;
      if (batch && records.length) this.o.alerts.onRuns(suite.workspaceId, records, batch, { exclude: new Set([...explicit, ...subscribed.map((i) => i.id)]) });
      if (targets.length) {
        const report: AlertSuiteRun = {
          suiteId: suite.id, suiteName: suite.name, runId: run.id, status: status as AlertSuiteRun['status'], trigger: run.trigger,
          ...(run.scheduleId ? { schedule: describeCron(suite.schedules.find((x) => x.id === run.scheduleId)?.cron ?? '') } : {}),
          ...(local?.label ? { localLabel: local.label } : {}),
          ...(suite.framework ? { framework: suite.framework } : {}),
          durationMs: finishedAt - t0, exitCode, ...(run.reason ? { reason: run.reason } : {}), ...(run.commit ? { commit: run.commit } : {}),
          totals, failures: tests.filter((t) => t.outcome === 'failed').slice(0, 10).map((t) => ({ name: t.id, ...(t.error ? { error: t.error } : {}) })),
          ...(prev && prev.status !== status ? { previous: prev.status } : {}),
        };
        const runUrl = this.runUrl(run);
        const results = await Promise.all(targets.map(async (id) => {
          try {
            const d = await this.o.alerts!.sendSuiteRun(id, report, { ci, runUrl });
            return d ? { integrationId: id, ok: d.ok, ...(d.detail ? { detail: d.detail } : {}) } : undefined;
          } catch (e) { return { integrationId: id, ok: false, detail: (e as Error).message }; }
        }));
        const notified = results.filter((x): x is NonNullable<typeof x> => !!x);
        if (notified.length) {
          run = { ...run, notified };
          this.o.store.saveScriptRun(run);
          this.changed(run);
        }
      }
    }
  }

  runUrl(r: Pick<ScriptRun, 'id'>) {
    const base = this.o.publicUrl?.replace(/\/+$/, '');
    return base ? `${base}/#/scripts?run=${encodeURIComponent(r.id)}` : undefined;
  }

  /** Run history records for a finished run (skipped tests are left out). */
  toHistory(suite: ScriptSuite, run: ScriptRun, startedAt: number, finishedAt: number): { batch: RunBatch; records: RunRecord[] } {
    const ci: CiMetadata = {
      provider: 'scripts',
      ...(suite.source.kind === 'git' && suite.source.ref ? { branch: suite.source.ref } : {}),
      ...(run.commit ? { commit: run.commit } : {}),
      runId: run.id, ...(this.runUrl(run) ? { runUrl: this.runUrl(run) } : {}),
      ...(suite.source.kind === 'git' ? { repository: suite.source.url.replace(/^https?:\/\//, '').replace(/\.git$/, '') } : {}),
    };
    const batchId = `scripts-${run.id}`;
    const records: RunRecord[] = [];
    const add = (key: string, name: string, outcome: RunRecord['outcome'], durationMs: number, attempts: number, error?: string) => {
      records.push({
        id: `${batchId}:${sha(key)}`, workspaceId: suite.workspaceId, testId: `script:${suite.id}:${sha(key)}`, testName: name.slice(0, 300),
        source: 'ci', outcome, startedAt, finishedAt: startedAt + durationMs, durationMs, attempts, actorId: run.actorId, batchId, ci,
        ...(error ? { error: error.slice(0, 1000) } : {}), steps: [], heals: [],
      });
    };
    if (run.status === 'cancelled') return { batch: this.batchOf(batchId, suite, run, ci, startedAt, finishedAt, []), records };
    if (run.tests.length) {
      for (const t of run.tests) {
        if (t.outcome === 'skipped') continue;
        add(t.id, `${suite.name} › ${t.id}`, t.outcome, t.durationMs, t.attempts ?? (t.outcome === 'flaky' ? 2 : 1), t.error);
      }
    } else {
      add('(suite)', suite.name, run.status === 'passed' ? 'passed' : 'failed', finishedAt - startedAt, 1, run.reason);
    }
    return { batch: this.batchOf(batchId, suite, run, ci, startedAt, finishedAt, records), records };
  }

  private batchOf(id: string, suite: ScriptSuite, run: ScriptRun, ci: CiMetadata, startedAt: number, finishedAt: number, records: RunRecord[]): RunBatch {
    return {
      id, workspaceId: suite.workspaceId, uploadedAt: finishedAt, uploadedBy: run.actorId, startedAt, finishedAt, ci,
      totals: {
        total: records.length, passed: records.filter((r) => r.outcome === 'passed').length, failed: records.filter((r) => r.outcome === 'failed').length,
        flaky: records.filter((r) => r.outcome === 'flaky').length, healedSteps: 0,
      },
    };
  }

  /** Waits for running and queued runs (tests). */
  async idle() {
    while (this.pending.size || this.queue.length) await Promise.allSettled([...this.pending]);
    await this.o.alerts?.idle();
  }

  async close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const q of this.queue.splice(0)) this.o.store.saveScriptRun({ ...q.run, status: 'cancelled', finishedAt: this.now(), reason: 'The studio shut down' });
    for (const a of this.active.values()) a.abort.abort();
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((r) => setTimeout(r, 10_000))]);
  }
}

/** Reads a result file without following links, and only if it is a regular file under the size cap. */
function readInside(root: string, rel: string): string {
  const full = path.join(root, ...rel.split('/'));
  if (!path.resolve(full).startsWith(path.resolve(root) + path.sep)) throw new Error('outside the run folder');
  const fd = openSync(full, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0)); // a pipe swapped in must not block the server
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > MAX_RESULT_FILE_BYTES) throw new Error(`larger than ${MAX_RESULT_FILE_BYTES / 1048576} MB`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (!n) break; off += n; }
    return buf.subarray(0, off).toString('utf8');
  } finally { closeSync(fd); }
}

