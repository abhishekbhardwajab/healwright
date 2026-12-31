import type express from 'express';
import type { FeatureId, WorkspaceFeaturesView } from '../features/catalog.js';
import type { FeatureService } from '../features/service.js';
import type { Store } from '../store/Store.js';
import { notFound, type Access } from '../team/access.js';
import type { Principal } from '../team/auth.js';

type Handler = (req: express.Request, res: express.Response) => unknown;

/** The part of /api/workspaces/:id/<part> that belongs to a feature. */
const PARTS: Record<string, FeatureId> = {
  planner: 'planner', environments: 'environments', 'data-sets': 'data', flows: 'flows', recordings: 'extension', exceptions: 'exceptions',
  suites: 'scripts', 'suite-inspect': 'scripts', 'script-runs': 'scripts', monitors: 'monitors', 'monitor-runs': 'monitors', 'monitor-locations': 'monitors',
  ai: 'ai', 'agent-tests': 'agents', 'agent-targets': 'agents', 'agent-suites': 'agents', 'agent-runs': 'agents', 'agent-transcripts': 'agents',
  insights: 'dashboard', 'site-checks': 'sitecheck', 'site-watches': 'sitecheck', bugs: 'bugs', 'defect-style': 'defects', integrations: 'alerts',
  'mcp-servers': 'mcp', 'mcp-tools': 'mcp',
  'log-sources': 'logs', 'log-errors': 'logs', 'log-errors-export': 'logs',
  'code-project': 'export', readiness: 'readiness', releases: 'readiness', audit: 'readiness', reports: 'digests', digests: 'digests', 'share-links': 'digests',
};

/** Endpoints under a test that belong to a feature. Taking a test out of quarantine always works. */
const TEST_PARTS: Record<string, FeatureId> = { lint: 'doctor', flow: 'flows', 'extract-flow': 'flows', environments: 'environments', 'data-set': 'data' };

/** Which feature a workspace request belongs to; undefined = part of the basics. */
export function featureOfWorkspaceRequest(method: string, part: string, rest = ''): FeatureId | undefined {
  if (part === 'runs') return method === 'POST' ? 'ci' : undefined;
  if (part === 'ai' && /^\/judging(\/|$)/.test(rest)) return 'jury';
  // Planner documents and context from MCP servers (the planner switch is checked by the route too).
  if (part === 'planner' && /^\/(docs\/mcp|mcp-gather)(\/|$)/.test(rest)) return 'mcp';
  if (part === 'planner' && /^\/(writing|plans\/[^/]+\/cases\/[^/]+\/write)(\/|$)/.test(rest)) return 'writer';
  return Object.hasOwn(PARTS, part) ? PARTS[part] : undefined;
}

/**
 * Feature switches.
 *
 *   viewer  read which features are on
 *   owner   switch them
 *
 * Mounted before the feature routes: requests to a feature that is off get 403.
 */
export function mountFeatureRoutes(app: express.Express, d: {
  store: Store; access: Access; features: FeatureService;
  wrap: (fn: Handler) => express.RequestHandler; who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
}) {
  const { store, access, features, wrap, who } = d;
  const view = (p: Principal, ws: string): WorkspaceFeaturesView => ({ canChange: access.can(p, ws, 'owner'), features: features.view(ws) });

  app.get('/api/workspaces/:id/features', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return view(who(req), req.params.id);
  }));

  /** { features: { grid: true, planner: false } } switches those; { reset: true } goes back to the defaults. */
  app.put('/api/workspaces/:id/features', wrap((req) => {
    const p = who(req);
    const ws = req.params.id;
    access.require(p, ws, 'owner');
    if (!store.getWorkspace(ws)) throw notFound('workspace');
    const body = (req.body ?? {}) as { features?: unknown; reset?: unknown };
    if (body.reset === true) {
      features.reset(ws, p.user.id);
      access.log(p, { workspaceId: ws, action: 'features.reset', targetType: 'workspace', targetId: ws });
    } else {
      const changed = features.set(ws, body.features, p.user.id);
      if (Object.keys(changed).length) access.log(p, { workspaceId: ws, action: 'features.changed', targetType: 'workspace', targetId: ws, details: changed });
    }
    d.broadcastTo(ws, { t: 'featuresChanged', workspaceId: ws });
    return view(p, ws);
  }));

  // People outside the workspace, and features the whole server has off, fall through
  // to the routes, which answer as they would without switches (404).
  const gate = (p: Principal | undefined, ws: string | undefined, id: FeatureId | undefined, next: express.NextFunction, res: express.Response) => {
    if (!id || !ws || !features.available(id) || !access.can(p, ws, 'viewer')) return next();
    try { features.require(ws, id); } catch (e) { res.status(403).json({ error: (e as Error).message, feature: id }); return; }
    next();
  };
  const caller = (req: express.Request) => (req as express.Request & { principal?: Principal }).principal;
  app.use('/api/workspaces/:id/:part', (req, res, next) => gate(caller(req), req.params.id, featureOfWorkspaceRequest(req.method, req.params.part, req.path), next, res));
  app.use('/api/tests/:id/:part', (req, res, next) => {
    const { id, part } = req.params;
    const feature = part === 'quarantine' && req.method === 'POST' ? 'retries' : part === 'ai' ? 'aiEdit' : Object.hasOwn(TEST_PARTS, part) ? TEST_PARTS[part] : undefined;
    gate(caller(req), store.getTest(id)?.projectId, feature, next, res);
  });
}
