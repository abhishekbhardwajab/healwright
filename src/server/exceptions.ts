import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { ActionType, TestCase } from '../model/actions.js';
import { BUILTIN_HANDLERS } from '../exceptions/builtins.js';
import { classifyError } from '../exceptions/classify.js';
import { ExceptionHandler, matches, targetText } from '../exceptions/handler.js';
import { checkPolicy, checkRules } from '../exceptions/validate.js';
import { ERROR_KINDS, EXCEPTION_LEVELS, EXCEPTION_LIMITS, ExceptionRuleError, RECOVERY_KINDS, type ExceptionPolicy, type ExceptionRule } from '../exceptions/types.js';
import { resolveRecoveryFlows, type FlowLookup } from '../flows/resolve.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface ExceptionRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  broadcastTo: (workspaceId: string, msg: object) => void;
}

export const or400 = <T>(fn: () => T): T => {
  try { return fn(); } catch (e) { if (e instanceof ExceptionRuleError) throw new HttpError(400, e.message); throw e; }
};

/** Rules for a run: the workspace policy (with shared-steps recoveries filled in from the same workspace). */
export function exceptionPolicyForRun(store: Store, workspaceId: string): ExceptionPolicy | undefined {
  const p = store.getExceptionPolicy(workspaceId);
  if (!p) return undefined;
  return { ...p, rules: resolveRecoveryFlows(p.rules, workspaceFlows(store, workspaceId)) };
}

export const workspaceFlows = (store: Store, workspaceId: string): FlowLookup => (id) => {
  const f = store.getTest(id);
  return f && f.projectId === workspaceId ? f : undefined;
};

/** Rules a test, step, or run option carries; 400 with the reason when one is wrong. */
export const exceptionRulesOr400 = (v: unknown, label?: string): ExceptionRule[] => or400(() => checkRules(v, label));

/**
 * Exception handling settings of a workspace.
 *
 *   viewer  see the rules, the built-in handlers and try an error against them
 *   editor  change the workspace rules and switch built-ins on or off
 * Test- and step-level rules are saved with the test (PUT /api/tests/:id).
 */
export function mountExceptionRoutes(app: express.Express, d: ExceptionRouteDeps) {
  const { store, access, wrap, who } = d;
  const workspace = (req: express.Request, need: 'viewer' | 'editor') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };

  app.get('/api/exceptions/catalog', wrap((req) => {
    who(req);
    return {
      kinds: ERROR_KINDS,
      levels: EXCEPTION_LEVELS,
      recoveries: RECOVERY_KINDS,
      builtins: BUILTIN_HANDLERS.map((b) => ({ ...b.rule, defaultOn: b.defaultOn, description: b.description, platforms: b.platforms })),
      limits: EXCEPTION_LIMITS,
    };
  }));

  app.get('/api/workspaces/:id/exceptions', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return store.getExceptionPolicy(ws) ?? { rules: [] };
  }));

  app.put('/api/workspaces/:id/exceptions', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'editor');
    const next = or400(() => checkPolicy(req.body));
    // Shared steps used as a recovery must be shared steps of this workspace.
    for (const r of next.rules) for (const s of r.recovery ?? []) {
      if (s.do !== 'runFlow') continue;
      const f = workspaceFlows(store, ws)(s.flowId);
      if (!f || f.kind !== 'flow') throw new HttpError(400, `Rule "${r.name}": shared steps ${s.flowId} are not in this workspace`);
      s.flowName = f.name;
    }
    const saved = store.saveExceptionPolicy(ws, { ...next, updatedAt: Date.now(), updatedBy: p.user.id });
    access.log(p, { workspaceId: ws, action: 'exceptions.updated', targetType: 'workspace', targetId: ws, details: { rules: saved.rules.length } });
    d.broadcastTo(ws, { t: 'exceptionsChanged', workspaceId: ws });
    return saved;
  }));

  /**
   * "What happens when this error hits this step?" Walks the chain for a
   * sample error (and optionally a real test step) without running anything:
   * the kinds it is classified as, every level and rule in order, which ones
   * match, and which rule decides.
   */
  app.post('/api/workspaces/:id/exceptions/explain', wrap((req) => {
    const p = who(req);
    const ws = workspace(req, 'viewer');
    const body = (req.body ?? {}) as { error?: unknown; stepType?: unknown; testId?: unknown; stepIndex?: unknown; url?: unknown; target?: unknown; policy?: unknown };
    const error = typeof body.error === 'string' ? body.error.slice(0, 4000) : '';
    if (!error.trim()) throw new HttpError(400, 'Paste an error message to try');
    let test: TestCase = { id: 'explain', name: 'sample', projectId: ws, createdAt: 0, updatedAt: 0, viewport: { width: 1280, height: 720 }, variables: {}, actions: [] };
    if (typeof body.testId === 'string' && body.testId) {
      const t = access.test(p, body.testId, 'viewer') as TestCase;
      if (t.projectId !== ws) throw notFound('test');
      test = t;
    }
    const idx = Number(body.stepIndex);
    const step = Number.isInteger(idx) && idx >= 0 ? test.actions[idx] : undefined;
    const stepType = (step?.type ?? (typeof body.stepType === 'string' ? body.stepType : 'click')) as ActionType;
    // An unsaved policy from the editor can be tried before saving it.
    const policy = body.policy !== undefined ? or400(() => checkPolicy(body.policy)) : store.getExceptionPolicy(ws);
    const action = step ?? { id: 'sample', type: stepType, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as never;
    const kinds = classifyError(error, stepType);
    const failure = { message: error, kinds, stepType, url: typeof body.url === 'string' ? body.url.slice(0, 2000) : '', targetText: step ? targetText(step.target) : typeof body.target === 'string' ? body.target.slice(0, 500) : '' };
    const h = new ExceptionHandler({ test, workspace: policy, platform: test.platform === 'windows' ? 'desktop' : test.platform && test.platform !== 'web' ? 'native' : 'web', defaultRetries: 1 });
    const levels = h.levels(action, [], 'step').map((lv) => ({
      level: lv.level, source: lv.source,
      rules: lv.rules.map((r) => ({ id: r.id, name: r.name, action: r.action, matches: matches(r, failure) })),
    }));
    const decision = h.decide(failure, action, [], 'step', new Map());
    return {
      kinds, stepType,
      levels,
      decision: { level: decision.level, source: decision.source, ruleId: decision.rule.id, ruleName: decision.rule.name, action: decision.action, delayMs: decision.delayMs, recovery: decision.recovery.map((r) => r.step), passedUp: decision.passedUp.map((x) => x.rule.name) },
    };
  }));
}
