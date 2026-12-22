import express from 'express';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { PlaywrightGateway } from './playwright.js';
import type { FeatureService } from '../features/service.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { AuthProvider, Principal } from '../team/auth.js';
import type { RateLimiter } from '../server/rateLimit.js';
import { capabilityCandidates, healwrightOptions, wdError, type GridHub, type RawResponse, type WdResponse } from './hub.js';
import type { GridSessionStore } from './store.js';
import type { GridCommand, GridSession } from './types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface GridRouteDeps {
  features: FeatureService;
  hub: GridHub;
  store: GridSessionStore;
  tenant: string;
  auth: AuthProvider;
  access: Access;
  limiter?: RateLimiter;
  limitKey: (req: IncomingMessage) => string;
}

/**
 * Grid credentials. WebDriver clients put them in the remote URL
 * (http://user:<API token>@host/wd/hub), which arrives as Basic auth: the
 * password (or the user name, when there is no password) is the API token.
 * A Bearer header works too.
 */
export function gridToken(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (!h) return undefined;
  if (/^basic /i.test(h)) {
    const decoded = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    const user = i < 0 ? decoded : decoded.slice(0, i);
    const pass = i < 0 ? '' : decoded.slice(i + 1);
    return (pass || user) || undefined;
  }
  return h.startsWith('Bearer ') ? h.slice(7).trim() : h.trim();
}

/** The workspace a new grid session goes to: the one asked for (id or name), else the caller's default. Needs editor there. */
export function sessionWorkspace(access: Access, p: Principal, asked?: string): string {
  let workspaceId: string;
  // A grid-only token (a script suite run's credential) opens sessions in its own workspace and nowhere else.
  const bound = p.scope?.kind === 'grid' ? p.scope.workspaceId : undefined;
  if (bound) {
    const w = access.workspacesFor(p).find((x) => x.id === bound);
    if (!w || (asked && asked !== w.id && asked.toLowerCase() !== w.name.toLowerCase())) throw new HttpError(403, 'This credential only opens sessions in the workspace of the suite that got it');
    workspaceId = w.id;
  } else if (asked) {
    const w = access.workspacesFor(p).find((x) => x.id === asked || x.name.toLowerCase() === asked.toLowerCase());
    if (!w) throw new HttpError(404, `No workspace "${asked}" for you`);
    workspaceId = w.id;
  } else workspaceId = access.defaultWorkspaceFor(p);
  access.require(p, workspaceId, 'editor', 'workspace');
  return workspaceId;
}

/** sessionWorkspace, when that workspace uses the grid. Script suites open their browsers here too, so they keep it open. */
function openWorkspace(d: Pick<GridRouteDeps, 'access' | 'features'>, p: Principal, asked?: string): string {
  const ws = sessionWorkspace(d.access, p, asked);
  if (!d.features.on(ws, 'scripts')) d.features.require(ws, 'grid');
  return ws;
}

/**
 * Playwright connect (WebSocket upgrade on /playwright). Sign in with the same
 * API token: an Authorization header (connect's `headers` option) or ?token=.
 */
export function handlePlaywrightUpgrade(d: GridRouteDeps & { gateway: PlaywrightGateway }, req: IncomingMessage, socket: Duplex, head: Buffer) {
  const url = new URL(req.url ?? '/', 'http://x');
  const origin = req.headers.origin;
  if (origin) { try { if (new URL(origin).host !== req.headers.host) return PlaywrightGateway.refuse(socket, 403, 'cross-origin'); } catch { return PlaywrightGateway.refuse(socket, 403, 'cross-origin'); } }
  if (d.limiter) {
    const t = d.limiter.take('expensive', d.limitKey(req));
    if (!t.ok) return PlaywrightGateway.refuse(socket, 429, 'Too many new sessions; slow down and try again shortly');
  }
  const token = gridToken(req) ?? url.searchParams.get('token') ?? undefined;
  if (token) req.headers.authorization = `Bearer ${token}`;
  else delete req.headers.authorization;
  const p = d.auth.authenticate(req, { scope: 'grid' });
  if (!p) return PlaywrightGateway.refuse(socket, 401, 'Sign in: pass your API token as headers={"Authorization": "Bearer <token>"} in connect(), or add ?token=<token> to the address.');
  let hw: { workspace?: unknown } = {};
  try { hw = JSON.parse(String(req.headers['x-healwright-options'] ?? '{}')); } catch { /* none */ }
  let workspaceId: string;
  try { workspaceId = openWorkspace(d, p, typeof hw.workspace === 'string' ? hw.workspace : url.searchParams.get('workspace') ?? undefined); }
  catch (e) { return PlaywrightGateway.refuse(socket, e instanceof HttpError && e.status === 403 ? 403 : 400, (e as Error).message); }
  void d.gateway.handle(req, socket, head, { userId: p.user.id, workspaceId }).catch((e) => PlaywrightGateway.refuse(socket, 500, (e as Error).message));
}

const send = (res: express.Response, r: WdResponse | RawResponse) => {
  res.setHeader('Cache-Control', 'no-store');
  if ('contentType' in r) { res.status(r.status).type(r.contentType).send(r.body); return; }
  res.status(r.status).json(r.body);
};

/**
 * The WebDriver endpoint: /wd/hub/... (and /session/... at the root, the
 * Selenium 4 Grid layout). Mounted before the studio's JSON body parser so
 * request bodies (file uploads included) pass through untouched.
 */
export function mountGridWebDriver(app: express.Express, d: GridRouteDeps) {
  const r = express.Router();
  r.use(express.raw({ type: () => true, limit: '64mb' }));

  /** Signs the client in with its grid credentials, or answers 401. */
  const principal = (req: express.Request, res: express.Response): Principal | undefined => {
    const token = gridToken(req);
    if (token) req.headers.authorization = `Bearer ${token}`;
    else delete req.headers.authorization;
    const p = d.auth.authenticate(req, { scope: 'grid' });
    if (p) return p;
    if (d.limiter) d.limiter.take('api', d.limitKey(req)); // failed sign-ins count against the caller
    res.setHeader('WWW-Authenticate', 'Basic realm="healwright grid"');
    send(res, wdError(401, 'invalid session id', 'Sign in: use http://<user>:<API token>@<host>/wd/hub as the remote URL (create a token under Settings > API tokens).'));
    return undefined;
  };
  const body = (req: express.Request): Buffer | undefined => (Buffer.isBuffer(req.body) && req.body.length ? req.body : undefined);

  r.get('/status', (req, res) => {
    if (!principal(req, res)) return;
    send(res, d.hub.wdStatus());
  });

  r.post('/session', async (req, res) => {
    const p = principal(req, res);
    if (!p) return;
    if (d.limiter) {
      const t = d.limiter.take('expensive', d.limitKey(req));
      if (!t.ok) { res.setHeader('Retry-After', String(Math.max(1, Math.ceil(t.retryAfterMs / 1000)))); return send(res, wdError(500, 'session not created', 'Too many new sessions; slow down and try again shortly')); }
    }
    let parsed: unknown;
    try { parsed = JSON.parse(body(req)?.toString('utf8') ?? '{}'); } catch { return send(res, wdError(400, 'invalid argument', 'The request body is not JSON')); }
    // The workspace the session belongs to: healwright:options.workspace (id or name), else the caller's default.
    const asked = capabilityCandidates(parsed).map((c) => healwrightOptions(c).workspace).find(Boolean);
    let workspaceId: string;
    try {
      workspaceId = openWorkspace(d, p, asked);
    } catch (e) {
      return send(res, wdError(e instanceof HttpError && e.status === 403 ? 403 : 400, 'session not created', (e as Error).message));
    }
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const out = await d.hub.createSession({ userId: p.user.id, workspaceId }, parsed, ac.signal);
    if (!res.headersSent && !ac.signal.aborted) send(res, out);
  });

  /** Commands: only the person's own workspaces' sessions. Others get "invalid session id" (no hint that it exists). */
  const forward = async (req: express.Request, res: express.Response) => {
    const p = principal(req, res);
    if (!p) return;
    const id = req.params.id;
    const s = d.hub.get(id) ?? d.store.get(d.tenant, id);
    if (!s || !d.access.can(p, s.workspaceId, 'editor') || (p.scope && p.scope.workspaceId !== s.workspaceId)) return send(res, wdError(404, 'invalid session id', `No session ${id}`));
    const sub = req.path.replace(/^\/session\/[^/]+/, '').replace(/\/+$/, '');
    const q = req.originalUrl.indexOf('?');
    send(res, await d.hub.command(id, req.method, sub, body(req), q >= 0 ? req.originalUrl.slice(q) : ''));
  };
  r.all('/session/:id', forward);
  r.all('/session/:id/*', forward);
  r.use((req, res) => send(res, wdError(404, 'unknown command', `${req.method} ${req.path} is not a WebDriver command`)));

  app.use('/wd/hub', r);
  app.use(/^\/(session|status)(\/|$)/, (req, res, next) => {
    // The Selenium 4 Grid layout: the grid at the root. Same router, same rules.
    req.url = req.originalUrl;
    r(req, res, next);
  });
}

/** Viewers see sessions in their workspaces; editors may stop them. */
export function mountGridApi(app: express.Express, d: GridRouteDeps & { wrap: Wrap; who: (req: express.Request) => Principal }) {
  const { hub, store, tenant, access, wrap, who } = d;
  const load = (req: express.Request, need: 'viewer' | 'editor' = 'viewer'): GridSession => {
    const p = who(req);
    const s = hub.get(req.params.id) ?? store.get(tenant, req.params.id);
    if (!s || !access.can(p, s.workspaceId, 'viewer')) throw notFound('grid session');
    access.require(p, s.workspaceId, need, 'grid session');
    return s;
  };

  app.get('/api/grid/status', wrap((req) => { who(req); return hub.status(); }));

  app.get('/api/grid/sessions', wrap((req) => {
    const p = who(req);
    const mine = access.workspacesFor(p).map((w) => w.id);
    const ws = typeof req.query.workspace === 'string' ? [req.query.workspace].filter((w) => mine.includes(w)) : mine;
    const status = typeof req.query.status === 'string' ? req.query.status as never : undefined;
    return store.list(tenant, { workspaceIds: ws, status, build: typeof req.query.build === 'string' ? req.query.build : undefined, limit: Number(req.query.limit) || 100 })
      .map((s) => ({ ...s, live: hub.isLive(s.id) }));
  }));

  app.get('/api/grid/sessions/:id', wrap((req) => {
    const s = load(req);
    // Screenshot records repeat a command with its picture: fold them into one line per command.
    const byN = new Map<number, GridCommand>();
    for (const c of store.commands(tenant, s.id)) byN.set(c.n, { ...byN.get(c.n), ...c });
    return { session: { ...s, live: hub.isLive(s.id) }, commands: [...byN.values()].sort((a, b) => a.n - b.n) };
  }));

  const file = (name: (req: express.Request) => string, type: string) => (req: express.Request, res: express.Response) => {
    let s: GridSession;
    try { s = load(req); } catch (e) { return res.status(e instanceof HttpError ? e.status : 400).json({ error: (e as Error).message }); }
    const f = store.filePath(tenant, s.id, name(req));
    if (!f) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.type(type).sendFile(f);
  };
  app.get('/api/grid/sessions/:id/video', file(() => 'video.webm', 'video/webm'));
  app.get('/api/grid/sessions/:id/screenshots/:file', file((req) => req.params.file, 'image/png'));

  app.post('/api/grid/sessions/:id/stop', wrap(async (req) => {
    const s = load(req, 'editor');
    if (!hub.isLive(s.id)) throw new HttpError(409, 'The session has already ended');
    const p = who(req);
    await hub.end(s.id, 'stopped', `Stopped by ${p.user.name ?? p.user.email ?? 'a teammate'}`);
    access.log(p, { workspaceId: s.workspaceId, action: 'grid.session.stopped', targetType: 'grid-session', targetId: s.id, details: { name: s.name ?? null } });
    return store.get(tenant, s.id);
  }));

  app.delete('/api/grid/sessions/:id', wrap((req) => {
    const s = load(req, 'editor');
    if (hub.isLive(s.id)) throw new HttpError(409, 'Stop the session first');
    store.delete(tenant, s.id);
    return { ok: true };
  }));
}
