import type express from 'express';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { newId } from '../model/actions.js';
import type { AlertService } from '../integrations/alerts.js';
import type { HttpClient } from '../integrations/http.js';
import { openSecrets, sealSecrets, secretHint } from '../integrations/secrets.js';
import { ALERT_KINDS, ALERT_LABELS, IntegrationError, isAlertKind, type ConfigValue, type Integration, type IntegrationFilters, type IntegrationProvider, type PublicIntegration } from '../integrations/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface IntegrationRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  alerts: AlertService;
  http: HttpClient;
  keys: KeyProvider;
  tenant: string;
}

/** Integrations one workspace may have. */
export const MAX_INTEGRATIONS_PER_WORKSPACE = 20;
const DEFAULT_COOLDOWN_MINUTES = 60;

export const publicIntegration = (i: Integration): PublicIntegration => {
  const { secrets: _s, ...rest } = i;
  return rest;
};

/**
 * Alert integrations of a workspace.
 *
 *   editor  see which integrations exist and their delivery log (never secrets)
 *   owner   add, change, remove and test them
 */
export function mountIntegrationRoutes(app: express.Express, d: IntegrationRouteDeps) {
  const { store, access, wrap, who, alerts } = d;
  const workspace = (req: express.Request, need: 'editor' | 'owner') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const integration = (req: express.Request, need: 'editor' | 'owner') => {
    const ws = workspace(req, need);
    const i = store.getIntegration(req.params.iid);
    if (!i || i.workspaceId !== ws) throw notFound('integration');
    return i;
  };
  const provider = (kind: unknown): IntegrationProvider => {
    const p = typeof kind === 'string' ? alerts.providers.get(kind) : undefined;
    if (!p) throw new HttpError(400, `Unknown integration type. Available: ${[...alerts.providers.keys()].join(', ')}`);
    return p;
  };

  app.get('/api/integrations/providers', wrap((req) => {
    who(req);
    return {
      events: ALERT_KINDS.map((k) => ({ kind: k, label: ALERT_LABELS[k] })),
      providers: [...alerts.providers.values()].map((p) => ({ kind: p.kind, label: p.label, description: p.description, fields: p.fields, supportedEvents: p.supportedEvents, defaultEvents: p.defaultEvents })),
    };
  }));

  app.get('/api/workspaces/:id/integrations', wrap((req) => {
    const ws = workspace(req, 'editor');
    return store.listIntegrations(ws).map(publicIntegration);
  }));

  app.get('/api/workspaces/:id/integrations/:iid', wrap((req) => publicIntegration(integration(req, 'editor'))));

  app.get('/api/workspaces/:id/integrations/:iid/deliveries', wrap((req) => store.listDeliveries(integration(req, 'editor').id)));

  app.post('/api/workspaces/:id/integrations', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (store.listIntegrations(ws).length >= MAX_INTEGRATIONS_PER_WORKSPACE) throw new HttpError(400, `A workspace can have at most ${MAX_INTEGRATIONS_PER_WORKSPACE} integrations`);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prov = provider(body.kind);
    const now = Date.now();
    const draft: Integration = {
      id: newId('int'), workspaceId: ws, kind: prov.kind, name: prov.label, enabled: true, events: prov.defaultEvents,
      filters: { sources: ['ci'], branches: [] }, cooldownMinutes: DEFAULT_COOLDOWN_MINUTES,
      config: Object.fromEntries(prov.fields.filter((f) => !f.secret && f.default !== undefined).map((f) => [f.key, f.default!])),
      secretHints: {}, createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id,
    };
    const saved = store.saveIntegration(applyChanges(draft, body, prov, {}, d));
    access.log(p, { workspaceId: ws, action: 'integration.created', targetType: 'workspace', targetId: ws, details: { integration: saved.id, kind: saved.kind, name: saved.name } });
    return publicIntegration(saved);
  }));

  app.patch('/api/workspaces/:id/integrations/:iid', wrap((req) => {
    const p = who(req);
    const cur = integration(req, 'owner');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.kind !== undefined && body.kind !== cur.kind) throw new HttpError(400, 'The type of an integration cannot change; add a new one instead');
    const prov = provider(cur.kind);
    let oldSecrets: Record<string, string> = {};
    try { oldSecrets = openSecrets(d.keys, d.tenant, cur); } catch { /* key changed: the owner re-enters them */ }
    const next = applyChanges({ ...cur, updatedAt: Date.now(), updatedBy: p.user.id }, body, prov, oldSecrets, d);
    const saved = store.saveIntegration(next);
    const changed = Object.keys(body).filter((k) => k !== 'secrets').concat(body.secrets && typeof body.secrets === 'object' ? Object.keys(body.secrets as object).map((k) => `secret:${k}`) : []);
    access.log(p, { workspaceId: cur.workspaceId, action: 'integration.updated', targetType: 'workspace', targetId: cur.workspaceId, details: { integration: cur.id, kind: cur.kind, name: saved.name, changed: changed.join(',').slice(0, 200) } });
    return publicIntegration(saved);
  }));

  app.delete('/api/workspaces/:id/integrations/:iid', wrap((req) => {
    const p = who(req);
    const cur = integration(req, 'owner');
    store.deleteIntegration(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'integration.deleted', targetType: 'workspace', targetId: cur.workspaceId, details: { integration: cur.id, kind: cur.kind, name: cur.name } });
  }));

  app.post('/api/workspaces/:id/integrations/:iid/test', wrap(async (req) => {
    const p = who(req);
    const cur = integration(req, 'owner');
    const delivery = await alerts.sendTest(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'integration.tested', targetType: 'workspace', targetId: cur.workspaceId, details: { integration: cur.id, kind: cur.kind, name: cur.name, ok: delivery.ok } });
    return delivery;
  }));
}

const str = (v: unknown, what: string, max: number) => {
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new HttpError(400, `${what} must be text`);
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(400, `${what} is too long (max ${max} characters)`);
  return s;
};

/** Validates a create/update body against the provider and returns the new record (secrets sealed). */
function applyChanges(base: Integration, body: Record<string, unknown>, prov: IntegrationProvider, oldSecrets: Record<string, string>, d: IntegrationRouteDeps): Integration {
  const i: Integration = { ...base, config: { ...base.config }, filters: { ...base.filters }, secretHints: { ...base.secretHints } };
  if (body.name !== undefined) {
    i.name = str(body.name, 'Name', 80);
    if (!i.name) throw new HttpError(400, 'Name cannot be empty');
  }
  if (body.enabled !== undefined) i.enabled = body.enabled === true;
  if (body.events !== undefined) {
    if (!Array.isArray(body.events)) throw new HttpError(400, 'events must be a list');
    const ev = [...new Set(body.events)];
    for (const e of ev) {
      if (!isAlertKind(e)) throw new HttpError(400, `Unknown event "${String(e)}"`);
      if (!prov.supportedEvents.includes(e)) throw new HttpError(400, `${prov.label} does not support "${ALERT_LABELS[e]}"`);
    }
    if (!ev.length) throw new HttpError(400, 'Pick at least one event (or turn the integration off)');
    i.events = ev as Integration['events'];
  }
  if (body.filters !== undefined) {
    const f = body.filters as IntegrationFilters;
    if (!f || typeof f !== 'object') throw new HttpError(400, 'filters must be an object');
    if (f.sources !== undefined) {
      if (!Array.isArray(f.sources) || !f.sources.length || f.sources.some((s) => s !== 'ci' && s !== 'studio')) throw new HttpError(400, 'filters.sources must list ci and/or studio');
      i.filters.sources = [...new Set(f.sources)];
    }
    if (f.branches !== undefined) {
      if (!Array.isArray(f.branches) || f.branches.length > 20) throw new HttpError(400, 'filters.branches must be a list of at most 20 patterns');
      i.filters.branches = f.branches.map((b) => str(b, 'Branch pattern', 100)).filter(Boolean);
    }
  }
  if (body.cooldownMinutes !== undefined) {
    const n = Number(body.cooldownMinutes);
    if (!Number.isFinite(n) || n < 0 || n > 10_080) throw new HttpError(400, 'cooldownMinutes must be between 0 and 10080 (one week)');
    i.cooldownMinutes = Math.round(n);
  }

  const secretKeys = new Set(prov.fields.filter((f) => f.secret).map((f) => f.key));
  const configKeys = new Set(prov.fields.filter((f) => !f.secret).map((f) => f.key));
  if (body.config !== undefined) {
    if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) throw new HttpError(400, 'config must be an object');
    for (const [k, v] of Object.entries(body.config as Record<string, unknown>)) {
      if (secretKeys.has(k)) throw new HttpError(400, `${k} is a secret; send it in "secrets"`);
      if (!configKeys.has(k)) throw new HttpError(400, `Unknown setting "${k}" for ${prov.label}`);
      const s = v === null ? '' : str(v, k, 500);
      if (s === '') delete i.config[k]; else i.config[k] = s as ConfigValue;
    }
  }
  const secrets = { ...oldSecrets };
  if (body.secrets !== undefined) {
    if (!body.secrets || typeof body.secrets !== 'object' || Array.isArray(body.secrets)) throw new HttpError(400, 'secrets must be an object');
    for (const [k, v] of Object.entries(body.secrets as Record<string, unknown>)) {
      if (!secretKeys.has(k)) throw new HttpError(400, `Unknown secret "${k}" for ${prov.label}`);
      if (v === undefined) continue; // keep
      const s = v === null ? '' : str(v, k, 2000);
      if (s === '') delete secrets[k]; else secrets[k] = s;
    }
  }
  for (const f of prov.fields) {
    if (!f.required) continue;
    const have = f.secret ? secrets[f.key] : i.config[f.key];
    if (have === undefined || have === '') throw new HttpError(400, `${f.label} is required`);
  }
  try { prov.validate(i.config, secrets, d.http); } catch (e) { throw new HttpError(400, e instanceof IntegrationError ? e.message : 'Invalid settings'); }
  i.secrets = sealSecrets(d.keys, d.tenant, i, secrets);
  i.secretHints = Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, secretHint(v)]));
  return i;
}
