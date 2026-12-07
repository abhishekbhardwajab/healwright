import type express from 'express';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { Role } from '../team/types.js';
import { newId, type TestCase } from '../model/actions.js';
import { secretHint } from '../integrations/secrets.js';
import {
  ENV_COLORS, ENV_LIMITS, EnvironmentError, checkBaseUrl, checkEnvName, checkVariables, publicEnvironment,
  type EnvColor, type Environment, type ResolvedEnvironment,
} from '../envs/types.js';
import { openEnvSecrets, resolveEnvironment, sealEnvSecrets } from '../envs/secrets.js';
import { recordedOrigin } from '../envs/baseUrl.js';
import { applyEnvironment, missingSecrets } from '../envs/apply.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface EnvironmentRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  keys: KeyProvider;
  tenant: string;
  broadcastTo: (workspaceId: string, msg: object) => void;
}

/**
 * Picks the environment for a run: the one named (by id or name), else the
 * workspace default, else none. Protected environments need `confirm`.
 */
export function environmentForRun(d: Pick<EnvironmentRouteDeps, 'store' | 'keys' | 'tenant'>, workspaceId: string, idOrName: string | undefined, confirm: boolean | undefined): ResolvedEnvironment | undefined {
  const all = d.store.listEnvironments(workspaceId);
  if (idOrName === '' || idOrName === 'none') return undefined;
  const e = idOrName ? all.find((x) => x.id === idOrName) ?? all.find((x) => x.name.toLowerCase() === idOrName.toLowerCase()) : all.find((x) => x.isDefault);
  if (idOrName && !e) throw new HttpError(400, `No environment "${idOrName}" in this workspace`);
  if (!e) return undefined;
  if (e.protected && !confirm) throw new HttpError(409, `"${e.name}" is a protected environment. Confirm that you want to run against it.`);
  return resolveEnvironment(d.keys, d.tenant, e);
}

/**
 * Environment profiles of a workspace.
 *
 *   viewer  see profiles (names, base URL, variables, which secrets are set)
 *   editor  add, change and remove unprotected profiles
 *   owner   protect a profile, and change or remove protected ones
 * Secret values are write-only: never returned, only a hint.
 */
export function mountEnvironmentRoutes(app: express.Express, d: EnvironmentRouteDeps) {
  const { store, access, wrap, who } = d;
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const env = (req: express.Request, need: Role) => {
    const ws = workspace(req, need);
    const e = store.getEnvironment(req.params.eid);
    if (!e || e.workspaceId !== ws) throw notFound('environment');
    if (e.protected && need !== 'viewer') access.require(who(req), ws, 'owner');
    return e;
  };
  const changed = (ws: string) => d.broadcastTo(ws, { t: 'environmentsChanged', workspaceId: ws });
  const bad = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof EnvironmentError) throw new HttpError(400, e.message); throw e; } };

  const apply = (cur: Environment, body: Record<string, unknown>, p: Principal): Environment => bad(() => {
    const next: Environment = { ...cur, variables: { ...cur.variables }, secretHints: { ...cur.secretHints } };
    if (body.name !== undefined) next.name = checkEnvName(body.name);
    if (store.listEnvironments(cur.workspaceId).some((x) => x.id !== cur.id && x.name.toLowerCase() === next.name.toLowerCase())) throw new EnvironmentError(`There is already an environment called "${next.name}"`);
    if (body.baseUrl !== undefined) next.baseUrl = checkBaseUrl(body.baseUrl);
    if (body.variables !== undefined) next.variables = checkVariables(body.variables, 'variables');
    if (body.color !== undefined) {
      if (!ENV_COLORS.includes(body.color as EnvColor)) throw new EnvironmentError(`color must be one of ${ENV_COLORS.join(', ')}`);
      next.color = body.color as EnvColor;
    }
    if (body.protected !== undefined) {
      if (Boolean(body.protected) !== Boolean(cur.protected)) access.require(p, cur.workspaceId, 'owner');
      next.protected = Boolean(body.protected) || undefined;
    }
    if (body.isDefault !== undefined) next.isDefault = Boolean(body.isDefault) || undefined;
    if (body.secrets !== undefined) {
      // { NAME: "value" } sets, { NAME: "" } or null removes, names left out are kept.
      if (!body.secrets || typeof body.secrets !== 'object' || Array.isArray(body.secrets)) throw new EnvironmentError('secrets must be an object of name: value');
      let open: Record<string, string> = {};
      try { open = openEnvSecrets(d.keys, d.tenant, cur); } catch { /* key changed: start over */ }
      const patch = body.secrets as Record<string, unknown>;
      const sets = checkVariables(Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === 'string' && v !== '')), 'secrets');
      for (const [k, v] of Object.entries(patch)) if (v === '' || v === null) { delete open[k]; delete next.secretHints[k]; }
      for (const [k, v] of Object.entries(sets)) { open[k] = v; next.secretHints[k] = secretHint(v); }
      if (Object.keys(open).length > ENV_LIMITS.secrets) throw new EnvironmentError(`At most ${ENV_LIMITS.secrets} secrets per environment`);
      next.secrets = sealEnvSecrets(d.keys, d.tenant, next, open);
    }
    next.updatedAt = Date.now();
    next.updatedBy = p.user.id;
    return next;
  });

  const saveWithDefault = (e: Environment) => {
    // One default per workspace.
    if (e.isDefault) for (const o of store.listEnvironments(e.workspaceId)) if (o.id !== e.id && o.isDefault) store.saveEnvironment({ ...o, isDefault: undefined });
    return store.saveEnvironment(e);
  };

  app.get('/api/workspaces/:id/environments', wrap((req) => store.listEnvironments(workspace(req, 'viewer')).map(publicEnvironment)));

  app.post('/api/workspaces/:id/environments', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'editor');
    if (store.listEnvironments(ws).length >= ENV_LIMITS.perWorkspace) throw new HttpError(400, `A workspace can have at most ${ENV_LIMITS.perWorkspace} environments`);
    const now = Date.now();
    const draft: Environment = { id: newId('env'), workspaceId: ws, name: 'new', variables: {}, secretHints: {}, createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id };
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.name === undefined) throw new HttpError(400, 'Give the environment a name, e.g. "staging"');
    const saved = saveWithDefault(apply(draft, body, p));
    access.log(p, { workspaceId: ws, action: 'environment.created', targetType: 'workspace', targetId: ws, details: { environment: saved.id, name: saved.name } });
    changed(ws);
    return publicEnvironment(saved);
  }));

  app.patch('/api/workspaces/:id/environments/:eid', wrap((req) => {
    const p = who(req);
    const cur = env(req, 'editor');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const saved = saveWithDefault(apply(cur, body, p));
    const what = Object.keys(body).filter((k) => k !== 'secrets').concat(body.secrets && typeof body.secrets === 'object' ? Object.keys(body.secrets as object).map((k) => `secret:${k}`) : []);
    access.log(p, { workspaceId: cur.workspaceId, action: 'environment.updated', targetType: 'workspace', targetId: cur.workspaceId, details: { environment: cur.id, name: saved.name, changed: what.join(',').slice(0, 200) } });
    changed(cur.workspaceId);
    return publicEnvironment(saved);
  }));

  app.delete('/api/workspaces/:id/environments/:eid', wrap((req) => {
    const p = who(req);
    const cur = env(req, 'editor');
    store.deleteEnvironment(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'environment.deleted', targetType: 'workspace', targetId: cur.workspaceId, details: { environment: cur.id, name: cur.name } });
    changed(cur.workspaceId);
  }));

  /**
   * Profiles as a healwright.environments.json for CI (`healwright run --env staging`).
   * Secret values never leave the studio: each secret maps to an environment
   * variable name the CI job must set (e.g. STAGING_PASSWORD).
   */
  app.get('/api/workspaces/:id/environments/export', wrap((req) => {
    const ws = workspace(req, 'editor');
    return {
      environments: store.listEnvironments(ws).map((e) => ({
        name: e.name,
        ...(e.baseUrl ? { baseUrl: e.baseUrl } : {}),
        ...(e.isDefault ? { default: true } : {}),
        ...(e.protected ? { protected: true } : {}),
        variables: e.variables,
        secrets: Object.fromEntries(Object.keys(e.secretHints).map((k) => [k, ciSecretName(e.name, k)])),
      })),
    };
  }));

  /** What running one test in an environment changes: URLs, variables, missing secrets. */
  app.get('/api/tests/:tid/environments/:eid/preview', wrap((req) => {
    const p = who(req);
    const t = access.test(p, req.params.tid, 'viewer') as TestCase;
    const e = store.getEnvironment(req.params.eid);
    if (!e || e.workspaceId !== t.projectId) throw notFound('environment');
    const resolved = { ...publicEnvironment(e), secrets: Object.fromEntries(Object.keys(e.secretHints).map((k) => [k, '•'])) } as unknown as ResolvedEnvironment;
    const { test: moved, variables } = applyEnvironment(t, resolved);
    const urls = t.actions.flatMap((a, i) => (a.type === 'navigate' ? [{ step: i + 1, from: a.url, to: (moved.actions[i] as typeof a).url }] : []));
    const used = new Set<string>();
    for (const a of t.actions) for (const m of JSON.stringify(a).matchAll(/\$\{([\w.]+)\}/g)) used.add(m[1]);
    return {
      recordedOn: recordedOrigin(t) ?? null,
      runsOn: e.baseUrl ?? recordedOrigin(t) ?? null,
      urls,
      variables: [...used].sort().map((n) => ({ name: n, value: variables[n] ?? t.variables[n] ?? null, from: n in e.variables ? 'environment' : n in t.variables ? 'test' : 'missing' })),
      missingSecrets: missingSecrets(t, resolved),
      protected: !!e.protected,
    };
  }));
}

/** STAGING + PASSWORD -> STAGING_PASSWORD */
export const ciSecretName = (env: string, name: string) => `${env}_${name}`.toUpperCase().replace(/[^A-Z0-9_]+/g, '_');
