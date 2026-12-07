import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { describeAction, newId, type Action, type TestCase, type UseFlowAction } from '../model/actions.js';
import { flowUsers, placeholders } from '../flows/resolve.js';
import type { SessionCache } from '../flows/sessions.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface FlowRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
  pushTest: (t: TestCase) => void;
  sessions: SessionCache;
}

export interface FlowSummary {
  id: string;
  name: string;
  steps: number;
  /** ${name} placeholders a test can fill when it uses the flow. */
  params: string[];
  variables: Record<string, string>;
  reuseSession: boolean;
  sessionTtlMinutes?: number;
  usedBy: Array<{ id: string; name: string }>;
  updatedAt: number;
}

const MAX_TTL_MINUTES = 24 * 60;

/**
 * Shared steps (flows) of a workspace.
 *
 *   viewer  list flows and where they are used
 *   editor  turn a test into shared steps (and back), extract steps into a new flow,
 *           change "reuse sign-in", forget saved sign-ins
 */
export function mountFlowRoutes(app: express.Express, d: FlowRouteDeps) {
  const { store, access, wrap, who } = d;

  const summary = (f: TestCase, all: TestCase[]): FlowSummary => ({
    id: f.id, name: f.name, steps: f.actions.length, params: placeholders(f.actions), variables: f.variables ?? {},
    reuseSession: !!f.reuseSession, ...(f.sessionTtlMinutes ? { sessionTtlMinutes: f.sessionTtlMinutes } : {}),
    usedBy: flowUsers(all, f.id).map((u) => ({ id: u.id, name: u.name })), updatedAt: f.updatedAt,
  });

  app.get('/api/workspaces/:id/flows', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    const all = store.listTests(req.params.id);
    return { flows: all.filter((t) => t.kind === 'flow').map((f) => summary(f, all)), savedSessions: d.sessions.countWorkspace(req.params.id) };
  }));

  /** Mark a test as shared steps (or a normal test again), and set "reuse sign-in". */
  app.patch('/api/tests/:id/flow', wrap((req) => {
    const p = who(req);
    const t = access.test(p, req.params.id, 'editor');
    const body = (req.body ?? {}) as { shared?: unknown; reuseSession?: unknown; sessionTtlMinutes?: unknown };
    const next: TestCase = { ...t, updatedBy: p.user.id };
    if (body.shared !== undefined) {
      if (!body.shared && t.kind === 'flow') {
        const users = flowUsers(store.listTests(t.projectId), t.id);
        if (users.length) throw new HttpError(409, `Used by ${users.length} test(s): ${users.slice(0, 5).map((u) => u.name).join(', ')}. Remove it from them first.`);
      }
      if (body.shared && t.actions.some((a) => a.type === 'useFlow' && a.flowId === t.id)) throw new HttpError(400, 'A test cannot use itself');
      next.kind = body.shared ? 'flow' : undefined;
      if (!body.shared) { delete next.reuseSession; delete next.sessionTtlMinutes; }
    }
    if (body.reuseSession !== undefined) {
      if ((next.kind ?? t.kind) !== 'flow') throw new HttpError(400, 'Only shared steps can reuse a sign-in');
      next.reuseSession = Boolean(body.reuseSession) || undefined;
    }
    if (body.sessionTtlMinutes !== undefined) {
      const n = Number(body.sessionTtlMinutes);
      if (!Number.isInteger(n) || n < 1 || n > MAX_TTL_MINUTES) throw new HttpError(400, `sessionTtlMinutes must be 1-${MAX_TTL_MINUTES}`);
      next.sessionTtlMinutes = n;
    }
    const saved = store.saveTest(next);
    if (body.reuseSession === false || body.shared === false) d.sessions.clearWorkspace(t.projectId);
    access.log(p, { workspaceId: t.projectId, action: 'flow.updated', targetType: 'test', targetId: t.id, testId: t.id, details: { name: t.name, shared: saved.kind === 'flow', reuseSession: !!saved.reuseSession } });
    d.pushTest(saved);
    return saved;
  }));

  /**
   * "Turn steps 1-4 into shared steps": a new flow with those steps, and in
   * this test one step that uses it. The usual way to create a Log in flow.
   */
  app.post('/api/tests/:id/extract-flow', wrap((req) => {
    const p = who(req);
    const t = access.test(p, req.params.id, 'editor');
    const { from, to, name, reuseSession } = (req.body ?? {}) as { from?: number; to?: number; name?: string; reuseSession?: boolean };
    if (!Number.isInteger(from) || !Number.isInteger(to) || from! < 0 || to! < from! || to! >= t.actions.length) throw new HttpError(400, `Choose steps between 1 and ${t.actions.length}`);
    const flowName = String(name ?? '').trim().slice(0, 120);
    if (!flowName) throw new HttpError(400, 'Name the shared steps, e.g. "Log in"');
    if (store.listTests(t.projectId).some((x) => x.kind === 'flow' && x.name.toLowerCase() === flowName.toLowerCase())) throw new HttpError(400, `There are already shared steps called "${flowName}"`);
    const picked: Action[] = structuredClone(t.actions.slice(from!, to! + 1));
    const now = Date.now();
    // Variables the steps use travel with them as defaults.
    const used = placeholders(picked);
    const flow = store.saveTest({
      id: newId('flow'), name: flowName, projectId: t.projectId, kind: 'flow', createdAt: now, updatedAt: now,
      viewport: t.viewport, startUrl: picked.find((a) => a.type === 'navigate')?.metadata.url ?? t.startUrl,
      variables: Object.fromEntries(used.filter((u) => u in t.variables).map((u) => [u, t.variables[u]])),
      actions: picked, ...(reuseSession ? { reuseSession: true } : {}), createdBy: p.user.id, updatedBy: p.user.id,
    });
    const use: UseFlowAction = { id: newId('step'), type: 'useFlow', flowId: flow.id, flowName: flow.name, timestamp: now, pageAlias: 'page', metadata: { url: picked[0]?.metadata.url ?? '' } };
    const actions = [...t.actions.slice(0, from!), use, ...t.actions.slice(to! + 1)];
    const saved = store.saveTest({ ...t, actions, updatedBy: p.user.id });
    access.log(p, { workspaceId: t.projectId, action: 'flow.created', targetType: 'test', targetId: flow.id, testId: flow.id, details: { name: flow.name, from: t.name, steps: picked.length } });
    d.pushTest(flow); d.pushTest(saved);
    return { test: saved, flow, steps: picked.map((a) => a.name || describeAction(a)) };
  }));

  /** Forget saved sign-ins (e.g. after changing a password). */
  app.delete('/api/workspaces/:id/flows/sessions', wrap((req) => {
    access.require(who(req), req.params.id, 'editor');
    return { cleared: d.sessions.clearWorkspace(req.params.id) };
  }));
}
