import express from 'express';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { newId } from '../model/actions.js';
import type { AlertService } from '../integrations/alerts.js';
import { secretHint } from '../integrations/secrets.js';
import { unpackArchive } from '../scripts/archive.js';
import { CronError, describeCron, isValidTimeZone, nextRun, parseCron } from '../scripts/cron.js';
import { checkGlob } from '../scripts/glob.js';
import { inspectRepo, inspectUpload } from '../scripts/inspect.js';
import type { ScriptService } from '../scripts/service.js';
import { checkGitUrl, GIT_REF_RE, type GitPolicy, type SuiteSourceStore } from '../scripts/sources.js';
import { NOTIFY_WHEN, RUNTIMES, runtimePreset, SuiteError, type NotifyWhen, type ScriptSuite, type SuiteNotify, type SuiteSchedule, type SuiteSource } from '../scripts/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface ScriptRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  scripts: ScriptService;
  sources: SuiteSourceStore;
  alerts?: AlertService;
  tenant: string;
  git?: GitPolicy;
  /** Largest upload. Default 100 MB. */
  maxUploadBytes?: number;
  maxTimeoutMinutes?: number;
}

export const MAX_SUITES_PER_WORKSPACE = 100;
export const MAX_SCHEDULES_PER_SUITE = 10;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
/** Names the runner itself sets: a suite cannot override them. */
const RESERVED_ENV = new Set(['HW_SETUP', 'HW_COMMAND', 'HEALWRIGHT_RUN_ID', 'HEALWRIGHT_GRID_URL', 'HEALWRIGHT_TOKEN', 'HOME', 'TMPDIR']);

const str = (v: unknown, name: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new HttpError(400, `${name} is required`); return undefined; }
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be text`);
  const s = v.trim();
  if (!s && required) throw new HttpError(400, `${name} is required`);
  if (s.length > max) throw new HttpError(400, `${name} is too long (at most ${max} characters)`);
  return s || undefined;
};

function envMap(v: unknown, name: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, `${name} must be an object of NAME: value`);
  const out: Record<string, string> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 100) throw new HttpError(400, `${name}: at most 100 variables`);
  for (const [k, val] of entries) {
    if (!ENV_NAME.test(k)) throw new HttpError(400, `${name}: "${k.slice(0, 60)}" is not a valid variable name`);
    if (RESERVED_ENV.has(k)) throw new HttpError(400, `${name}: ${k} is set by healwright`);
    if (typeof val !== 'string') throw new HttpError(400, `${name}: ${k} must be text`);
    if (val.length > 10_000 || val.includes('\0')) throw new HttpError(400, `${name}: ${k} is too long`);
    out[k] = val;
  }
  return out;
}

/**
 * Script suites: bring existing tests in any language, run them here, on a
 * schedule, and send the results where the team wants them.
 *
 *   viewer  see suites, runs, logs and results
 *   editor  run a suite now, cancel a run
 *   owner   add, change and delete suites, upload their files, set
 *           schedules, secrets and destinations (a suite's command runs
 *           code, so configuring one is an owner's call)
 *
 * Runs of local files (`healwright run-scripts` from an IDE): an editor may
 * send their own copy of the tests and run it with a suite's settings, in the
 * same sandbox as every other run. The suite's files are not touched, its
 * secrets go only to runs an owner sends, and the results stay out of history
 * and notifications unless the sender asks.
 */
export function mountScriptRoutes(app: express.Express, d: ScriptRouteDeps) {
  const { store, access, wrap, who, scripts } = d;
  const maxTimeout = d.maxTimeoutMinutes ?? 180;
  const workspace = (req: express.Request, need: 'viewer' | 'editor' | 'owner') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const suiteOf = (req: express.Request, need: 'viewer' | 'editor' | 'owner') => {
    const ws = workspace(req, need);
    const s = store.getSuite(req.params.sid);
    if (!s || s.workspaceId !== ws) throw notFound('suite');
    return s;
  };
  const runOf = (req: express.Request, need: 'viewer' | 'editor') => {
    const ws = workspace(req, need);
    const r = store.getScriptRun(req.params.rid);
    if (!r || r.workspaceId !== ws) throw notFound('run');
    return r;
  };
  const pub = (s: ScriptSuite) => scripts.publicSuite(s);
  const asHttp = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof SuiteError || e instanceof CronError) throw new HttpError(400, e.message); throw e; }
  };

  function schedules(v: unknown, prev: SuiteSchedule[]): SuiteSchedule[] {
    if (v === undefined) return prev;
    if (!Array.isArray(v)) throw new HttpError(400, 'schedules must be a list');
    if (v.length > MAX_SCHEDULES_PER_SUITE) throw new HttpError(400, `At most ${MAX_SCHEDULES_PER_SUITE} schedules per suite`);
    return v.map((x: Record<string, unknown>) => {
      if (!x || typeof x !== 'object') throw new HttpError(400, 'Each schedule needs a cron expression');
      const cron = str(x.cron, 'Schedule', 120, true)!;
      const timezone = str(x.timezone, 'Time zone', 64) ?? 'UTC';
      if (!isValidTimeZone(timezone)) throw new HttpError(400, `Unknown time zone "${timezone}" (use a name like Europe/London or America/New_York)`);
      const c = asHttp(() => parseCron(cron));
      // Every minute is allowed for testing, but not more often than that, and it must fire at some point.
      if (nextRun(c, Date.now(), timezone) === undefined) throw new HttpError(400, `"${cron}" never runs`);
      const old = typeof x.id === 'string' ? prev.find((p) => p.id === x.id) : undefined;
      const changed = !old || old.cron !== cron || old.timezone !== timezone;
      return {
        id: old?.id ?? newId('sch'), cron, timezone, enabled: x.enabled !== false,
        ...(str(x.label, 'Schedule label', 80) ? { label: str(x.label, 'Schedule label', 80) } : {}),
        ...(x.env ? { env: envMap(x.env, 'Schedule variables') } : {}),
        ...(old && !changed ? { nextRunAt: old.nextRunAt, lastRunAt: old.lastRunAt, lastRunId: old.lastRunId, lastSkip: old.lastSkip } : old ? { lastRunAt: old.lastRunAt, lastRunId: old.lastRunId } : {}),
      };
    });
  }

  function notify(v: unknown, prev: SuiteNotify[], ws: string): SuiteNotify[] {
    if (v === undefined) return prev;
    if (!Array.isArray(v)) throw new HttpError(400, 'notify must be a list');
    if (v.length > 20) throw new HttpError(400, 'At most 20 destinations per suite');
    const seen = new Set<string>();
    return v.map((x: Record<string, unknown>) => {
      const id = String(x?.integrationId ?? '');
      const i = store.getIntegration(id);
      if (!i || i.workspaceId !== ws) throw new HttpError(400, 'Pick a destination from this workspace\'s Alerts settings');
      const p = d.alerts?.providers.get(i.kind);
      if (!p?.supportedEvents.includes('suite.run')) throw new HttpError(400, `${p?.label ?? i.kind} destinations cannot receive suite results`);
      if (seen.has(id)) throw new HttpError(400, `"${i.name}" is listed twice`);
      seen.add(id);
      const when = (x.when ?? 'always') as NotifyWhen;
      if (!NOTIFY_WHEN.includes(when)) throw new HttpError(400, 'when must be always, failure or change');
      return { integrationId: id, when };
    });
  }

  async function source(v: unknown, prev: SuiteSource | undefined): Promise<SuiteSource> {
    if (v === undefined) return prev ?? { kind: 'none' };
    const o = v as Record<string, unknown>;
    if (o?.kind === 'git') {
      const url = str(o.url, 'Repository URL', 500, true)!;
      try { await checkGitUrl(url, d.git); } catch (e) { throw new HttpError(400, (e as Error).message); }
      const ref = str(o.ref, 'Branch', 200);
      if (ref && !GIT_REF_RE.test(ref)) throw new HttpError(400, 'Branch or tag name has characters git does not allow');
      const dir = str(o.dir, 'Folder', 300)?.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '');
      if (dir && dir.split('/').some((p) => p === '..' || p === '.git')) throw new HttpError(400, 'Folder must be inside the repository');
      return { kind: 'git', url, ...(ref ? { ref } : {}), ...(dir ? { dir } : {}) };
    }
    if (o?.kind === 'upload') {
      if (prev?.kind === 'upload') return prev;
      throw new HttpError(400, 'Upload the files with PUT …/files after creating the suite');
    }
    if (o?.kind === 'none') return { kind: 'none' };
    throw new HttpError(400, 'source.kind must be git, upload or none');
  }

  async function apply(body: Record<string, unknown>, base: ScriptSuite, p: Principal, ws: string): Promise<ScriptSuite> {
    const runtime = body.runtime === undefined ? base.runtime : String(body.runtime);
    const preset = runtimePreset(runtime);
    if (!preset) throw new HttpError(400, `runtime must be one of ${RUNTIMES.map((r) => r.id).join(', ')}`);
    const resultsIn = body.results === undefined ? base.results : body.results;
    if (!Array.isArray(resultsIn) || resultsIn.length > 20) throw new HttpError(400, 'results must be a list of up to 20 file patterns');
    const results = resultsIn.map((g) => { try { return checkGlob(String(g)); } catch (e) { throw new HttpError(400, (e as Error).message); } });
    const timeout = body.timeoutMinutes === undefined ? base.timeoutMinutes : Number(body.timeoutMinutes);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > maxTimeout) throw new HttpError(400, `timeoutMinutes must be 1-${maxTimeout}`);
    const image = body.image === undefined ? base.image : str(body.image, 'Image', 200);
    if (image && !/^[a-z0-9][a-z0-9._/:@-]*$/i.test(image)) throw new HttpError(400, 'Image must be a container image name like python:3.12-slim');
    const next: ScriptSuite = {
      ...base,
      name: body.name === undefined ? base.name : str(body.name, 'Name', 120, true)!,
      description: body.description === undefined ? base.description : str(body.description, 'Description', 2000),
      framework: body.framework === undefined ? base.framework : str(body.framework, 'Framework', 80),
      runtime, image,
      source: await source(body.source, base.source),
      setup: body.setup === undefined ? base.setup : str(body.setup, 'Setup command', 4000),
      command: body.command === undefined ? base.command : str(body.command, 'Command', 4000, true)!,
      results,
      env: body.env === undefined ? base.env : envMap(body.env, 'Variables'),
      useGrid: body.useGrid === undefined ? base.useGrid : body.useGrid === true,
      timeoutMinutes: timeout,
      schedules: schedules(body.schedules, base.schedules),
      notify: notify(body.notify, base.notify, ws),
      enabled: body.enabled === undefined ? base.enabled : body.enabled !== false,
      localRuns: body.localRuns === undefined ? base.localRuns : body.localRuns !== false,
      updatedAt: Date.now(), updatedBy: p.user.id,
    };
    if (!next.command) throw new HttpError(400, 'Command is required');
    // Secrets: merge. A key set to "" removes it; keys not mentioned keep their value.
    if (body.secretEnv !== undefined) {
      const incoming = body.secretEnv as Record<string, unknown>;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new HttpError(400, 'secretEnv must be an object of NAME: value');
      const current = scripts.openEnv(base);
      const merged: Record<string, string> = { ...current };
      for (const [k, v] of Object.entries(incoming)) {
        if (v === '' || v === null) { delete merged[k]; continue; }
        Object.assign(merged, envMap({ [k]: v }, 'Secret variables'));
      }
      if (Object.keys(merged).length > 50) throw new HttpError(400, 'At most 50 secret variables');
      next.secretEnv = scripts.sealEnv(next, merged);
      next.secretHints = Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, secretHint(v)]));
    }
    return scripts.planSchedules(next);
  }

  app.get('/api/scripts/runtimes', wrap((req) => {
    who(req);
    return { runtimes: RUNTIMES, executor: { id: scripts.executorId, description: scripts.describeExecutor() }, grid: scripts.gridAvailable, maxTimeoutMinutes: maxTimeout, maxUploadBytes: d.maxUploadBytes ?? 100 * 1024 * 1024, ...scripts.stats() };
  }));

  app.post('/api/scripts/cron', wrap((req) => {
    who(req);
    const cron = str(req.body?.cron, 'Schedule', 120, true)!;
    const tz = str(req.body?.timezone, 'Time zone', 64) ?? 'UTC';
    if (!isValidTimeZone(tz)) throw new HttpError(400, `Unknown time zone "${tz}"`);
    const c = asHttp(() => parseCron(cron));
    const next: number[] = [];
    let t = Date.now();
    for (let i = 0; i < 5; i++) { const n = nextRun(c, t, tz); if (!n) break; next.push(n); t = n; }
    return { description: describeCron(cron), next };
  }));

  app.get('/api/workspaces/:id/suites', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return store.listSuites(ws).map(pub);
  }));

  app.post('/api/workspaces/:id/suites', wrap(async (req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (store.listSuites(ws).length >= MAX_SUITES_PER_WORKSPACE) throw new HttpError(400, `A workspace can have at most ${MAX_SUITES_PER_WORKSPACE} suites`);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const preset = runtimePreset(String(body.runtime ?? 'shell'));
    if (!preset) throw new HttpError(400, `runtime must be one of ${RUNTIMES.map((r) => r.id).join(', ')}`);
    const now = Date.now();
    const base: ScriptSuite = {
      id: newId('suite'), workspaceId: ws, name: '', runtime: preset.id, source: { kind: 'none' }, command: preset.command,
      setup: preset.setup, results: preset.results, env: {}, secretHints: {}, useGrid: false, timeoutMinutes: 30,
      schedules: [], notify: [], enabled: true, createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id,
    };
    const s = await apply({ ...body, source: body.source && (body.source as { kind?: string }).kind === 'upload' ? undefined : body.source }, base, p, ws);
    store.saveSuite(s);
    access.log(p, { workspaceId: ws, action: 'suite.created', targetType: 'suite', targetId: s.id, details: { name: s.name, runtime: s.runtime, source: s.source.kind } });
    return pub(s);
  }));

  // Looks at a project and proposes how to run it. Reads files only: nothing is run and nothing is saved.
  let looking = 0;
  const look = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    if (looking >= 3) throw new HttpError(429, 'Other projects are being looked at right now; try again in a moment');
    looking++;
    try { return await fn(); } catch (e) { if (e instanceof SuiteError) throw new HttpError(400, e.message); throw e; } finally { looking--; }
  };
  const detectOpts = () => ({ executor: scripts.executorId, grid: scripts.gridAvailable });
  app.post('/api/workspaces/:id/suite-inspect', wrap((req) => {
    workspace(req, 'owner');
    const link = str(req.body?.url, 'Repository link', 500, true)!;
    const token = str(req.body?.token, 'Access token', 1000);
    return look(async () => {
      try { return await inspectRepo({ link, token, policy: d.git, ...detectOpts() }); }
      catch (e) { if (e instanceof SuiteError && /needs an access token/.test(e.message)) return { needsToken: true, tokenRefused: !!token }; throw e; }
    });
  }));

  app.get('/api/workspaces/:id/suites/:sid', wrap(async (req) => {
    const s = suiteOf(req, 'viewer');
    return { ...pub(s), files: s.source.kind === 'upload' ? await d.sources.list(d.tenant, s.id, 300) : [] };
  }));

  app.patch('/api/workspaces/:id/suites/:sid', wrap(async (req) => {
    const p = who(req);
    const s = suiteOf(req, 'owner');
    const next = await apply((req.body ?? {}) as Record<string, unknown>, s, p, s.workspaceId);
    store.saveSuite(next);
    access.log(p, { workspaceId: s.workspaceId, action: 'suite.updated', targetType: 'suite', targetId: s.id, details: { name: next.name } });
    return pub(next);
  }));

  app.delete('/api/workspaces/:id/suites/:sid', wrap(async (req) => {
    const p = who(req);
    const s = suiteOf(req, 'owner');
    for (const r of store.listScriptRuns({ workspaceId: s.workspaceId, suiteId: s.id, limit: 1000 })) if (scripts.isActive(r.id)) scripts.cancel(r.id);
    store.deleteSuite(s.id);
    await d.sources.delete(d.tenant, s.id);
    access.log(p, { workspaceId: s.workspaceId, action: 'suite.deleted', targetType: 'suite', targetId: s.id, details: { name: s.name } });
    return { ok: true };
  }));

  // The archive is the raw request body (application/octet-stream, .zip or .tar.gz), so large suites need no base64.
  const raw = express.raw({ type: () => true, limit: d.maxUploadBytes ?? 100 * 1024 * 1024 });
  // Role and suite are checked before the body is read, so only owners can make the server take a large upload.
  const ownerFirst: express.RequestHandler = (req, res, next) => {
    try { suiteOf(req, 'owner'); next(); }
    catch (e) { res.status(e instanceof HttpError ? e.status : 400).json({ error: (e as Error).message }); }
  };
  const readRaw: express.RequestHandler = (req, res, next) => raw(req, res, (err?: unknown) => {
    if ((err as { type?: string })?.type === 'entity.too.large') { res.status(413).json({ error: `The upload is larger than ${Math.round((d.maxUploadBytes ?? 100 * 1024 * 1024) / 1048576)} MB` }); return; }
    if (err) { next(err); return; }
    next();
  });
  const wsOwnerFirst: express.RequestHandler = (req, res, next) => {
    try { workspace(req, 'owner'); next(); }
    catch (e) { res.status(e instanceof HttpError ? e.status : 400).json({ error: (e as Error).message }); }
  };
  app.post('/api/workspaces/:id/suite-inspect/files', wsOwnerFirst, readRaw, wrap((req) => {
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new HttpError(400, 'Send the .zip or .tar.gz as the request body');
    const name = String(req.query.name ?? 'suite.zip').replace(/[^\w.\- ]/g, '_').slice(0, 120);
    return look(() => inspectUpload(name, unpackArchive(name, body), detectOpts()));
  }));

  app.put('/api/workspaces/:id/suites/:sid/files', ownerFirst, readRaw, wrap(async (req) => {
    const p = who(req);
    const s = suiteOf(req, 'owner');
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new HttpError(400, 'Send the .zip or .tar.gz as the request body');
    const name = String(req.query.name ?? 'suite.zip').replace(/[^\w.\- ]/g, '_').slice(0, 120);
    const files = asHttp(() => unpackArchive(name, body));
    await d.sources.put(d.tenant, s.id, files);
    const bytes = files.reduce((n, f) => n + f.data.length, 0);
    const next: ScriptSuite = { ...s, source: { kind: 'upload', fileName: name, files: files.length, bytes, uploadedAt: Date.now(), uploadedBy: p.user.id }, updatedAt: Date.now(), updatedBy: p.user.id };
    store.saveSuite(next);
    access.log(p, { workspaceId: s.workspaceId, action: 'suite.files_uploaded', targetType: 'suite', targetId: s.id, details: { name: s.name, files: files.length, bytes } });
    return { ...pub(next), files: files.slice(0, 300).map((f) => f.path).sort() };
  }));

  // Files from someone's machine, run once with the suite's settings. The archive is the body;
  // the options are query parameters (command, setup, label, env=NAME=value, history=1, notify=1, secrets=0).
  const editorFirst: express.RequestHandler = (req, res, next) => {
    try {
      const s = suiteOf(req, 'editor');
      if (s.localRuns === false) throw new HttpError(403, 'The suite owner has turned off runs from local files for this suite');
      // Without a container, someone's files run as the studio's own user on its machine: an owner's call (SCRIPTS_ALLOW_LOCAL trusts owners only).
      if (scripts.executorId === 'local' && access.roleIn(who(req), s.workspaceId) !== 'owner') throw new HttpError(403, 'This studio runs suites on its own machine (no containers), so only a workspace owner can run local files');
      if (!s.enabled) throw new HttpError(400, 'This suite is turned off');
      next();
    } catch (e) { res.status(e instanceof HttpError ? e.status : 400).json({ error: (e as Error).message }); }
  };
  app.post('/api/workspaces/:id/suites/:sid/local-runs', editorFirst, readRaw, wrap((req) => {
    const p = who(req);
    const s = suiteOf(req, 'editor');
    const q = req.query as Record<string, unknown>;
    const one = (k: string) => (Array.isArray(q[k]) ? (q[k] as unknown[])[0] : q[k]);
    const flag = (k: string) => ['1', 'true', 'yes'].includes(String(one(k) ?? '').toLowerCase());
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new HttpError(400, 'Send the folder as a .zip or .tar.gz in the request body');
    const name = String(one('name') ?? 'local.tar.gz').replace(/[^\w.\- ]/g, '_').slice(0, 120);
    const envIn = ([] as unknown[]).concat(q.env ?? []).map(String);
    const env: Record<string, string> = {};
    for (const kv of envIn) { const i = kv.indexOf('='); if (i < 1) throw new HttpError(400, `env wants NAME=value, got "${kv.slice(0, 60)}"`); env[kv.slice(0, i)] = kv.slice(i + 1); }
    const files = asHttp(() => unpackArchive(name, body));
    // Only an owner's run gets the suite's secrets: an editor's files could print them.
    const isOwner = access.roleIn(p, s.workspaceId) === 'owner';
    const run = asHttp(() => scripts.enqueue(s, {
      trigger: 'local', actorId: p.user.id, env: envMap(env, 'Variables'),
      local: {
        files, label: str(one('label'), 'Label', 120), command: str(one('command'), 'Command', 4000), setup: one('setup') === undefined ? undefined : (str(one('setup'), 'Setup command', 4000) ?? ''),
        secrets: isOwner && String(one('secrets') ?? '1') !== '0', history: flag('history'), notify: flag('notify'),
      },
    }));
    access.log(p, { workspaceId: s.workspaceId, action: 'suite.local_run_started', targetType: 'suite', targetId: s.id, details: { name: s.name, runId: run.id, files: files.length, ...(run.local?.label ? { label: run.local.label } : {}), ...(run.local?.command ? { command: run.local.command } : {}) } });
    return run;
  }));

  app.post('/api/workspaces/:id/suites/:sid/runs', wrap((req) => {
    const p = who(req);
    const s = suiteOf(req, 'editor');
    const env = envMap(req.body?.env, 'Variables');
    // This run gets the suite's secrets. A new variable (BASH_ENV, NODE_OPTIONS, LD_PRELOAD…) can make
    // the owner's command run other code, so editors may only change the values of the suite's own variables.
    if (access.roleIn(p, s.workspaceId) !== 'owner') {
      const extra = Object.keys(env).filter((k) => !(k in (s.env ?? {})));
      if (extra.length) throw new HttpError(403, `Only a workspace owner can add variables to a run (${extra.slice(0, 5).join(', ')}); editors can change the values of the suite's own variables`);
    }
    const run = asHttp(() => scripts.enqueue(s, { trigger: p.via === 'api-token' ? 'api' : 'manual', actorId: p.user.id, env }));
    access.log(p, { workspaceId: s.workspaceId, action: 'suite.run_started', targetType: 'suite', targetId: s.id, details: { name: s.name, runId: run.id } });
    return run;
  }));

  app.get('/api/workspaces/:id/script-runs', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 500);
    // Lists leave out the log and per-test results; open a run for those.
    return store.listScriptRuns({ workspaceId: ws, suiteId: req.query.suiteId ? String(req.query.suiteId) : undefined, limit })
      .map(({ log: _l, tests, ...r }) => ({ ...r, failures: tests.filter((t) => t.outcome === 'failed').slice(0, 5).map((t) => t.id) }));
  }));

  app.get('/api/workspaces/:id/script-runs/:rid', wrap((req) => runOf(req, 'viewer')));

  app.get('/api/workspaces/:id/script-runs/:rid/log', wrap((req, res) => {
    const r = runOf(req, 'viewer');
    const f = scripts.logFile(r.id);
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('content-disposition', `inline; filename="${r.id}.log"`);
    res.setHeader('x-content-type-options', 'nosniff');
    const live = scripts.isActive(r.id);
    res.setHeader('x-run-status', r.status);
    // ?offset=N: only what was written after byte N, for following a run as it goes (the CLI).
    if (req.query.offset !== undefined) {
      const from = Math.max(0, Math.floor(Number(req.query.offset) || 0));
      const size = existsSync(f) && statSync(f).isFile() ? statSync(f).size : 0;
      res.setHeader('x-log-size', String(Math.max(size, from)));
      res.setHeader('x-run-active', live ? '1' : '0');
      if (from >= size) { res.send(''); return; }
      const len = Math.min(size - from, 1024 * 1024);
      const buf = Buffer.alloc(len);
      const fd = openSync(f, 'r');
      try { readSync(fd, buf, 0, len, from); } finally { closeSync(fd); }
      res.setHeader('x-log-size', String(from + len));
      res.send(buf);
      return;
    }
    res.send(existsSync(f) && statSync(f).isFile() ? readFileSync(f) : r.log);
  }));

  app.post('/api/workspaces/:id/script-runs/:rid/cancel', wrap((req) => {
    const p = who(req);
    const r = runOf(req, 'editor');
    if (!scripts.cancel(r.id)) throw new HttpError(409, 'This run has already finished');
    access.log(p, { workspaceId: r.workspaceId, action: 'suite.run_cancelled', targetType: 'suite', targetId: r.suiteId, details: { runId: r.id } });
    return { ok: true };
  }));
}
