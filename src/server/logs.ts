import type express from 'express';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { newId } from '../model/actions.js';
import type { HttpClient } from '../integrations/http.js';
import type { ConfigValue } from '../integrations/types.js';
import { openSecrets, sealSecrets, secretHint } from '../integrations/secrets.js';
import { redact } from '../integrations/format.js';
import { decide, ISSUE_KEY } from '../logs/book.js';
import { maskLogMessage } from '../logs/fingerprint.js';
import type { LogService } from '../logs/service.js';
import { LOG_DECISIONS, LOG_LEVELS, LOG_LIMITS, LogSourceError, type KnownLogError, type LogConnector, type LogDecisionAction, type LogLevel, type LogSource, type PublicLogSource } from '../logs/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface LogRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  logs: LogService;
  http: HttpClient;
  keys: KeyProvider;
  tenant: string;
  broadcastTo: (workspaceId: string, msg: object) => void;
}

export const publicLogSource = (s: LogSource): PublicLogSource => { const { secrets: _s, ...rest } = s; return rest; };

const str = (v: unknown, what: string, max: number) => {
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new HttpError(400, `${what} must be text`);
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(400, `${what} is too long (max ${max} characters)`);
  return s;
};

/** Status filter of the known-errors list. */
const STATUS_FILTER = ['all', 'new', 'review', 'link', 'ignore', 'pass'] as const;

/**
 * Server logs: connected logging tools and the team's known errors.
 *
 *   viewer  see known errors and decisions
 *   editor  see sources (never secrets); decide what an error means, confirm or change learned decisions, search Jira
 *   owner   add, change, remove and test sources
 */
export function mountLogRoutes(app: express.Express, d: LogRouteDeps) {
  const { store, access, wrap, who, logs } = d;
  const workspace = (req: express.Request, need: 'viewer' | 'editor' | 'owner') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const source = (req: express.Request, need: 'editor' | 'owner') => {
    const ws = workspace(req, need);
    const s = store.getLogSource(req.params.sid);
    if (!s || s.workspaceId !== ws) throw notFound('log source');
    return s;
  };
  const known = (req: express.Request, need: 'viewer' | 'editor') => {
    const ws = workspace(req, need);
    const k = store.getKnownError(ws, String(req.params.fp));
    if (!k) throw notFound('known error');
    return k;
  };
  const connector = (kind: unknown): LogConnector => {
    const c = typeof kind === 'string' ? logs.connectors.get(kind) : undefined;
    if (!c) throw new HttpError(400, `Unknown log source type. Available: ${[...logs.connectors.keys()].join(', ')}`);
    return c;
  };
  const changed = (ws: string) => d.broadcastTo(ws, { t: 'logsChanged', workspaceId: ws });

  app.get('/api/logs/connectors', wrap((req) => {
    who(req);
    return {
      levels: LOG_LEVELS, decisions: LOG_DECISIONS, limits: { sourcesPerWorkspace: LOG_LIMITS.sourcesPerWorkspace },
      connectors: [...logs.connectors.values()].map((c) => ({ kind: c.kind, label: c.label, description: c.description, fields: c.fields, queryHelp: c.queryHelp, queryPlaceholder: c.queryPlaceholder })),
    };
  }));

  // --- sources --------------------------------------------------------------------------
  app.get('/api/workspaces/:id/log-sources', wrap((req) => store.listLogSources(workspace(req, 'editor')).map(publicLogSource)));

  app.post('/api/workspaces/:id/log-sources', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (store.listLogSources(ws).length >= LOG_LIMITS.sourcesPerWorkspace) throw new HttpError(400, `A workspace can have at most ${LOG_LIMITS.sourcesPerWorkspace} log sources`);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const c = connector(body.kind);
    const now = Date.now();
    const draft: LogSource = {
      id: newId('log'), workspaceId: ws, kind: c.kind, name: c.label, enabled: true, query: '', minLevel: 'error', environments: [], padBeforeSec: 5, padAfterSec: 5,
      config: Object.fromEntries(c.fields.filter((f) => !f.secret && f.default !== undefined).map((f) => [f.key, f.default!])),
      secretHints: {}, createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id,
    };
    const saved = store.saveLogSource(applySource(draft, body, c, {}, d));
    access.log(p, { workspaceId: ws, action: 'logsource.created', targetType: 'workspace', targetId: ws, details: { source: saved.id, kind: saved.kind, name: saved.name } });
    changed(ws);
    return publicLogSource(saved);
  }));

  app.patch('/api/workspaces/:id/log-sources/:sid', wrap((req) => {
    const p = who(req);
    const cur = source(req, 'owner');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.kind !== undefined && body.kind !== cur.kind) throw new HttpError(400, 'The type of a log source cannot change; add a new one instead');
    const c = connector(cur.kind);
    let old: Record<string, string> = {};
    try { old = openSecrets(d.keys, d.tenant, cur); } catch { /* key changed: the owner enters them again */ }
    const saved = store.saveLogSource(applySource({ ...cur, updatedAt: Date.now(), updatedBy: p.user.id }, body, c, old, d));
    access.log(p, { workspaceId: cur.workspaceId, action: 'logsource.updated', targetType: 'workspace', targetId: cur.workspaceId, details: { source: cur.id, kind: cur.kind, name: saved.name } });
    changed(cur.workspaceId);
    return publicLogSource(saved);
  }));

  app.delete('/api/workspaces/:id/log-sources/:sid', wrap((req) => {
    const p = who(req);
    const cur = source(req, 'owner');
    store.deleteLogSource(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'logsource.deleted', targetType: 'workspace', targetId: cur.workspaceId, details: { source: cur.id, kind: cur.kind, name: cur.name } });
    changed(cur.workspaceId);
  }));

  /** Reads the last few minutes, to check the URL, credentials and query. Shows a few masked lines. */
  app.post('/api/workspaces/:id/log-sources/:sid/test', wrap(async (req) => {
    const p = who(req);
    const cur = source(req, 'owner');
    const minutes = Math.min(24 * 60, Math.max(1, Number((req.body as { minutes?: number } | undefined)?.minutes) || 15));
    const ready = logs.readyOne(cur);
    if (!ready) throw new HttpError(400, `${cur.name}: its secrets cannot be opened; enter them again`);
    const to = Date.now();
    let result: { ok: boolean; entries: number; sample: Array<{ ts: number; level: LogLevel; service?: string; message: string }>; detail: string };
    try {
      const entries = await ready.connector.search({ from: to - minutes * 60_000, to, query: ready.query, minLevel: ready.minLevel, limit: 50 }, ready.target, d.http);
      result = { ok: true, entries: entries.length, detail: `Connected: ${entries.length} ${ready.minLevel}+ entr${entries.length === 1 ? 'y' : 'ies'} in the last ${minutes} min`,
        sample: entries.slice(-5).map((e) => ({ ts: e.ts, level: e.level, ...(e.service ? { service: e.service } : {}), message: maskLogMessage(e.message).slice(0, 300) })) };
    } catch (e) {
      result = { ok: false, entries: 0, sample: [], detail: redact(e instanceof LogSourceError ? e.message : `Failed: ${(e as Error).message}`, ready.target.secrets) };
    }
    store.saveLogSource({ ...cur, lastCheck: { at: Date.now(), ok: result.ok, detail: result.detail } });
    access.log(p, { workspaceId: cur.workspaceId, action: 'logsource.tested', targetType: 'workspace', targetId: cur.workspaceId, details: { source: cur.id, ok: result.ok } });
    return result;
  }));

  // --- known errors ---------------------------------------------------------------------
  app.get('/api/workspaces/:id/log-errors', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const status = STATUS_FILTER.includes(req.query.status as never) ? req.query.status as (typeof STATUS_FILTER)[number] : 'all';
    const q = typeof req.query.q === 'string' ? req.query.q.toLowerCase().slice(0, 200) : '';
    const all = store.listKnownErrors(ws);
    const counts = {
      all: all.length, new: all.filter((k) => !k.decision).length, review: all.filter((k) => k.decision && !k.decision.reviewed).length,
      link: all.filter((k) => k.decision?.action === 'link').length, ignore: all.filter((k) => k.decision?.action === 'ignore').length, pass: all.filter((k) => k.decision?.action === 'pass').length,
    };
    const items = all.filter((k) => status === 'all' ? true : status === 'new' ? !k.decision : status === 'review' ? k.decision && !k.decision.reviewed : k.decision?.action === status)
      .filter((k) => !q || k.sample.toLowerCase().includes(q) || (k.service ?? '').toLowerCase().includes(q) || (k.decision?.issueKey ?? '').toLowerCase().includes(q))
      .slice(0, 500);
    return { counts, items };
  }));

  /** Decided errors as the "known" list of healwright.logs.json, for CI runs. */
  app.get('/api/workspaces/:id/log-errors-export', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return { known: store.listKnownErrors(ws).filter((k) => k.decision).map((k) => ({
      fingerprint: k.fingerprint, action: k.decision!.action, ...(k.decision!.issueKey ? { issueKey: k.decision!.issueKey } : {}), ...(k.decision!.issueUrl ? { issueUrl: k.decision!.issueUrl } : {}),
      ...(k.service ? { service: k.service } : {}), pattern: k.pattern, sample: k.sample.slice(0, 200),
    })) };
  }));

  app.get('/api/workspaces/:id/log-errors/:fp', wrap((req) => known(req, 'viewer')));

  /** Sets what an error means: link (with a Jira key), ignore or pass. `{ action: null }` clears it. */
  app.put('/api/workspaces/:id/log-errors/:fp/decision', wrap((req) => {
    const p = who(req);
    const cur = known(req, 'editor');
    const body = (req.body ?? {}) as { action?: LogDecisionAction | null; issueKey?: string; issueUrl?: string; note?: string };
    let next: KnownLogError;
    if (body.action === null) next = decide(cur, undefined);
    else {
      if (!LOG_DECISIONS.includes(body.action as LogDecisionAction)) throw new HttpError(400, `action must be one of ${LOG_DECISIONS.join(', ')} (or null to clear)`);
      const issueKey = body.issueKey === undefined || body.issueKey === '' ? undefined : str(body.issueKey, 'Issue key', 60).toUpperCase();
      if (body.action === 'link' && !issueKey) throw new HttpError(400, 'Linking needs a Jira issue key, like SHOP-123');
      if (issueKey && !ISSUE_KEY.test(issueKey)) throw new HttpError(400, 'Issue key must look like SHOP-123');
      let issueUrl = body.issueUrl === undefined || body.issueUrl === '' ? undefined : str(body.issueUrl, 'Issue URL', 500);
      if (issueUrl) { try { const u = new URL(issueUrl); if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(); } catch { throw new HttpError(400, 'Issue URL must be an http(s) address'); } }
      if (issueKey && !issueUrl) issueUrl = jiraBrowseUrl(store, cur.workspaceId, issueKey);
      const note = body.note === undefined ? undefined : str(body.note, 'Note', 500) || undefined;
      next = decide(cur, { action: body.action as LogDecisionAction, ...(body.action === 'link' ? { issueKey, ...(issueUrl ? { issueUrl } : {}) } : {}), ...(note ? { note } : {}), by: p.user.id, origin: 'manual', reviewed: true });
    }
    store.saveKnownError(next);
    access.log(p, { workspaceId: cur.workspaceId, action: 'logerror.decided', targetType: 'workspace', targetId: cur.workspaceId, details: { fingerprint: cur.fingerprint, decision: next.decision?.action ?? 'cleared', issue: next.decision?.issueKey ?? '', was: cur.decision?.action ?? 'none' } });
    changed(cur.workspaceId);
    return next;
  }));

  /** Confirms a learned decision as it is. */
  app.post('/api/workspaces/:id/log-errors/:fp/confirm', wrap((req) => {
    const p = who(req);
    const cur = known(req, 'editor');
    if (!cur.decision) throw new HttpError(400, 'There is no decision to confirm yet');
    const next = { ...cur, decision: { ...cur.decision, reviewed: true } };
    store.saveKnownError(next);
    access.log(p, { workspaceId: cur.workspaceId, action: 'logerror.confirmed', targetType: 'workspace', targetId: cur.workspaceId, details: { fingerprint: cur.fingerprint, decision: cur.decision.action, issue: cur.decision.issueKey ?? '' } });
    changed(cur.workspaceId);
    return next;
  }));

  app.delete('/api/workspaces/:id/log-errors/:fp', wrap((req) => {
    const p = who(req);
    const cur = known(req, 'editor');
    store.deleteKnownError(cur.workspaceId, cur.fingerprint);
    access.log(p, { workspaceId: cur.workspaceId, action: 'logerror.forgotten', targetType: 'workspace', targetId: cur.workspaceId, details: { fingerprint: cur.fingerprint } });
    changed(cur.workspaceId);
  }));

  /** Open Jira issues that mention this error's words: "has the team filed this already?" */
  app.post('/api/workspaces/:id/log-errors/:fp/jira-search', wrap(async (req) => {
    const cur = known(req, 'editor');
    const { integrationId } = (req.body ?? {}) as { integrationId?: string };
    const jiras = store.listIntegrations(cur.workspaceId).filter((i) => i.kind === 'jira' && i.enabled);
    const i = integrationId ? jiras.find((x) => x.id === integrationId) : jiras[0];
    if (!i) throw new HttpError(400, 'Connect Jira first (🔔 Alerts → Jira), or type the issue key yourself');
    let secrets: Record<string, string>;
    try { secrets = openSecrets(d.keys, d.tenant, i); } catch { throw new HttpError(400, `${i.name}: its secrets cannot be opened; an owner should enter the API token again`); }
    const cfg = i.config as Record<string, string>;
    const base = String(cfg.baseUrl).replace(/\/+$/, '');
    const words = searchWords(cur.pattern);
    if (!words.length) return { jql: '', issues: [] };
    const jql = `project = "${cfg.projectKey}" AND statusCategory != Done AND (${words.map((w) => `text ~ "\\"${w}\\""`).join(' AND ')}) ORDER BY updated DESC`;
    const auth = cfg.authType === 'datacenter' ? `Bearer ${secrets.apiToken}` : `Basic ${Buffer.from(`${cfg.email}:${secrets.apiToken}`).toString('base64')}`;
    let res;
    try {
      res = await d.http.request(`${base}/rest/api/2/search?${new URLSearchParams({ jql, maxResults: '10', fields: 'summary,status,updated' })}`, { method: 'GET', headers: { authorization: auth, accept: 'application/json' } });
    } catch (e) { throw new HttpError(502, `Jira: ${redact((e as Error).message, secrets)}`); }
    if (res.status < 200 || res.status >= 300) throw new HttpError(502, `Jira answered HTTP ${res.status}`);
    const body = JSON.parse(res.text || '{}') as { issues?: Array<{ key: string; fields?: { summary?: string; status?: { name?: string }; updated?: string } }> };
    return { jql, issues: (body.issues ?? []).slice(0, 10).map((x) => ({ key: x.key, summary: String(x.fields?.summary ?? '').slice(0, 200), status: x.fields?.status?.name, url: `${base}/browse/${x.key}` })) };
  }));
}

/** The most telling words of a pattern (exception names, long words), for a Jira text search. */
export function searchWords(pattern: string): string[] {
  const words = pattern.replace(/<[a-z]+>/g, ' ').split(/[^A-Za-z0-9_.]+/).map((w) => w.replace(/^\.+|\.+$/g, '')).filter((w) => w.length >= 4 && !/^\d+$/.test(w));
  const score = (w: string) => (/(Exception|Error)$/.test(w) ? 100 : 0) + (/[A-Z]/.test(w.slice(1)) ? 20 : 0) + w.length;
  return [...new Set(words)].sort((a, b) => score(b) - score(a)).slice(0, 3).map((w) => w.replace(/"/g, ''));
}

/** Browse link for a key, from the workspace's Jira integration (when there is one). */
function jiraBrowseUrl(store: Store, workspaceId: string, key: string): string | undefined {
  const j = store.listIntegrations(workspaceId).find((i) => i.kind === 'jira');
  const base = j ? String(j.config.baseUrl ?? '').replace(/\/+$/, '') : '';
  return base ? `${base}/browse/${key}` : undefined;
}

/** Validates a create/update body against the connector and returns the new record (secrets sealed). */
function applySource(base: LogSource, body: Record<string, unknown>, c: LogConnector, oldSecrets: Record<string, string>, d: LogRouteDeps): LogSource {
  const s: LogSource = { ...base, config: { ...base.config }, secretHints: { ...base.secretHints }, environments: [...base.environments] };
  if (body.name !== undefined) { s.name = str(body.name, 'Name', 80); if (!s.name) throw new HttpError(400, 'Name cannot be empty'); }
  if (body.enabled !== undefined) s.enabled = body.enabled === true;
  if (body.query !== undefined) s.query = str(body.query, 'Query', LOG_LIMITS.queryChars);
  if (body.minLevel !== undefined) {
    if (!LOG_LEVELS.includes(body.minLevel as LogLevel)) throw new HttpError(400, `minLevel must be one of ${LOG_LEVELS.join(', ')}`);
    s.minLevel = body.minLevel as LogLevel;
  }
  if (body.environments !== undefined) {
    if (!Array.isArray(body.environments) || body.environments.length > 20) throw new HttpError(400, 'environments must be a list of at most 20 names');
    s.environments = [...new Set(body.environments.map((e) => str(e, 'Environment', 40)).filter(Boolean))];
  }
  for (const k of ['padBeforeSec', 'padAfterSec'] as const) {
    if (body[k] === undefined) continue;
    const n = Number(body[k]);
    if (!Number.isFinite(n) || n < 0 || n > 600) throw new HttpError(400, `${k} must be between 0 and 600 seconds`);
    s[k] = Math.round(n);
  }
  const secretKeys = new Set(c.fields.filter((f) => f.secret).map((f) => f.key));
  const configKeys = new Set(c.fields.filter((f) => !f.secret).map((f) => f.key));
  const urlKeys = c.fields.filter((f) => f.type === 'url').map((f) => f.key);
  const hostOf = (v: unknown) => { try { return new URL(String(v).replace(/\{\w+\}/g, 'x')).host; } catch { return ''; } };
  const hostsBefore = urlKeys.map((k) => hostOf(base.config[k]));
  if (body.config !== undefined) {
    if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) throw new HttpError(400, 'config must be an object');
    for (const [k, v] of Object.entries(body.config as Record<string, unknown>)) {
      if (secretKeys.has(k)) throw new HttpError(400, `${k} is a secret; send it in "secrets"`);
      if (!configKeys.has(k)) throw new HttpError(400, `Unknown setting "${k}" for ${c.label}`);
      const v2 = v === null ? '' : str(v, k, 1000);
      if (v2 === '') delete s.config[k]; else s.config[k] = v2 as ConfigValue;
    }
  }
  const secrets = { ...oldSecrets };
  const sent = new Set<string>();
  if (body.secrets !== undefined) {
    if (!body.secrets || typeof body.secrets !== 'object' || Array.isArray(body.secrets)) throw new HttpError(400, 'secrets must be an object');
    for (const [k, v] of Object.entries(body.secrets as Record<string, unknown>)) {
      if (!secretKeys.has(k)) throw new HttpError(400, `Unknown secret "${k}" for ${c.label}`);
      if (v === undefined) continue;
      const v2 = v === null ? '' : str(v, k, 4000);
      sent.add(k);
      if (v2 === '') delete secrets[k]; else secrets[k] = v2;
    }
  }
  // Saved credentials are never sent to a new host: changing where a source points means entering them again.
  const moved = urlKeys.some((k, i) => hostsBefore[i] && hostOf(s.config[k]) !== hostsBefore[i]);
  if (moved) for (const k of Object.keys(oldSecrets)) if (!sent.has(k)) delete secrets[k];
  for (const f of c.fields) {
    if (!f.required) continue;
    const have = f.secret ? secrets[f.key] : s.config[f.key];
    if (have === undefined || have === '') throw new HttpError(400, moved && f.secret ? `${f.label}: enter it again, because the address changed` : `${f.label} is required`);
  }
  try { c.validate(s.config, secrets, d.http); } catch (e) { throw new HttpError(400, e instanceof LogSourceError ? e.message : 'Invalid settings'); }
  s.secrets = sealSecrets(d.keys, d.tenant, s, secrets);
  s.secretHints = Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, secretHint(v)]));
  if (!s.secrets) delete s.secrets;
  return s;
}

