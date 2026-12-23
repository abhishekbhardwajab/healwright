import type express from 'express';
import type { AiModel } from '../ai/types.js';
import { resolveEnvironment } from '../envs/secrets.js';
import type { ResolvedEnvironment } from '../envs/types.js';
import { newId, type Action, type TestCase } from '../model/actions.js';
import { QUARANTINE_REASON_MAX } from '../model/quarantine.js';
import { assertNavigable } from '../net/navigation.js';
import type { BrowserNetworkPolicy } from '../net/browserGuard.js';
import { caseToTest } from '../planner/export.js';
import type { PlanCase, TestPlan } from '../planner/types.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Store } from '../store/Store.js';
import { HttpError, notFound, type Access } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { writeTest, type WriteProgress, type WriteResult } from '../writer/agent.js';
import type { WriterStatus } from '../writer/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;

export const WRITER_REASON = 'Written by AI: check it, then approve it';
export const awaitsReview = (t: Pick<TestCase, 'quarantine'>) => (t.quarantine?.reason?.startsWith(WRITER_REASON) ? t.quarantine.reason : undefined);

export interface WriterJob {
  id: string;
  workspaceId: string;
  planId: string;
  caseId: string;
  startedAt: number;
  startedBy: string;
  endedAt?: number;
  progress: WriteProgress;
  status: 'running' | WriterStatus;
  summary?: string;
  notes?: string[];
  testId?: string;
}

export interface WriterDeps {
  store: Store;
  access: Access;
  wrap: (fn: Handler) => express.RequestHandler;
  who: (req: express.Request) => Principal;
  aiFor: (workspaceId: string) => AiModel | undefined;
  broadcastTo: (workspaceId: string, msg: object) => void;
  keys: KeyProvider;
  tenant: string;
  artifactsDir: string;
  uploadsDir: string;
  network?: BrowserNetworkPolicy;
  /** Replays a test that is not saved yet, in its own browser. */
  replay: (t: TestCase, env: ResolvedEnvironment | undefined, slow: boolean, signal: AbortSignal) => Promise<{ passed: boolean; error?: string }>;
}

const MAX_JOBS = 2;
const KEEP_JOBS = 50;

/**
 * The agent that writes planned tests.
 *
 *   viewer  see what is being written, and how it ended
 *   editor  start and stop it
 *
 * Only cases a person approved are written, and the test stays in quarantine
 * until a person has read it.
 */
export function mountWriterRoutes(app: express.Express, d: WriterDeps): { close: () => Promise<void> } {
  const { store, access, wrap, who } = d;
  const jobs = new Map<string, WriterJob>();
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();

  const workspace = (req: express.Request, need: 'viewer' | 'editor') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const push = (j: WriterJob) => d.broadcastTo(j.workspaceId, { t: 'writer', job: j });

  /** The environment profile for the plan's site, for its test data and secrets. */
  const environment = (ws: string, appUrl: string): ResolvedEnvironment | undefined => {
    const origin = new URL(appUrl).origin;
    const all = store.listEnvironments(ws);
    const at = all.filter((e) => e.baseUrl && URL.canParse(e.baseUrl) && new URL(e.baseUrl).origin === origin);
    const guarded = at.find((e) => e.protected);
    if (guarded) throw new HttpError(409, `"${guarded.name}" is a protected environment, and the AI may not try things out there. Give the plan the address of a test site.`);
    const e = at.find((x) => x.isDefault) ?? at[0] ?? all.find((x) => x.isDefault && !x.baseUrl && !x.protected);
    return e && resolveEnvironment(d.keys, d.tenant, e);
  };

  const save = (j: WriterJob, p: TestPlan, c: PlanCase, r: WriteResult): TestCase | undefined => {
    // Read again: the plan may have changed, or be gone, since the writing started.
    const plan = store.getPlan(p.id);
    const now = plan?.cases.find((x) => x.id === c.id);
    if (!plan || !now || !store.getWorkspace(j.workspaceId) || r.actions.length < 2) return undefined;
    const old = now.testId ? store.getTest(now.testId) : undefined;
    // Never write over steps a person recorded meanwhile.
    if (old && old.projectId === j.workspaceId && !notRecorded(old)) return undefined;
    const base = old && old.projectId === j.workspaceId ? old : caseToTest(plan, c, j.workspaceId, j.startedBy);
    const test = store.saveTest({
      ...base, actions: r.actions, updatedAt: Date.now(), updatedBy: j.startedBy,
      quarantine: { reason: `${WRITER_REASON}. ${r.summary}`.slice(0, QUARANTINE_REASON_MAX), by: j.startedBy, at: Date.now() },
    });
    now.testId = test.id;
    store.savePlan(plan);
    store.saveComment({ id: newId('cmt'), workspaceId: j.workspaceId, testId: test.id, authorId: j.startedBy, body: reviewNote(c, r), createdAt: Date.now() });
    d.broadcastTo(j.workspaceId, { t: 'testUpdated', test });
    return test;
  };

  app.get('/api/workspaces/:id/planner/writing', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return { available: !!d.aiFor(ws)?.nextMove, jobs: [...jobs.values()].filter((j) => j.workspaceId === ws).reverse() };
  }));

  app.post('/api/workspaces/:id/planner/plans/:planId/cases/:caseId/write', wrap((req) => {
    const ws = workspace(req, 'editor');
    const p = who(req);
    const plan = store.getPlan(req.params.planId);
    if (!plan || plan.workspaceId !== ws) throw notFound('test plan');
    const c = plan.cases.find((x) => x.id === req.params.caseId);
    if (!c) throw notFound('test case');
    if (c.status !== 'approved') throw new HttpError(400, 'Approve the test case first. The AI only writes tests for cases a person has approved.');
    if (c.automation !== 'automate') throw new HttpError(400, 'This case is marked manual.');
    if (!c.steps.length) throw new HttpError(400, 'This case has no steps to carry out.');
    if (!plan.inputs.appUrl) throw new HttpError(400, 'The plan has no app address. Make the plan with the address of a test site.');
    const old = c.testId ? store.getTest(c.testId) : undefined;
    if (old && old.projectId === ws && !notRecorded(old)) throw new HttpError(409, 'This case already has a test. Delete that test to have it written again.');
    const ai = d.aiFor(ws);
    if (!ai?.nextMove) throw new HttpError(400, 'Writing tests needs an AI model. An owner can choose one on the AI model page.');
    if ([...jobs.values()].some((j) => j.status === 'running' && j.workspaceId === ws)) throw new HttpError(409, 'The AI is already writing a test in this workspace. Wait for it to finish, or stop it.');
    if (running.size >= MAX_JOBS) throw new HttpError(429, 'The AI is busy writing other tests. Try again in a few minutes.');
    const appUrl = plan.inputs.appUrl;
    try { assertNavigable(appUrl, { network: d.network }); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const env = environment(ws, appUrl);

    const j: WriterJob = { id: newId('write'), workspaceId: ws, planId: plan.id, caseId: c.id, startedAt: Date.now(), startedBy: p.user.id, progress: { phase: 'writing', step: 1, of: c.steps.length }, status: 'running' };
    jobs.set(j.id, j);
    for (const [id, x] of jobs) { if (jobs.size <= KEEP_JOBS) break; if (x.status !== 'running') jobs.delete(id); }
    const abort = new AbortController();
    access.log(p, { workspaceId: ws, action: 'planner.write_started', targetType: 'workspace', targetId: ws, details: { case: c.key, title: c.title } });
    const work = structuredClone(c);
    const done = (async () => {
      let r: WriteResult | undefined;
      try {
        r = await writeTest(work, {
          ai, appUrl, artifactsDir: d.artifactsDir, uploadsDir: d.uploadsDir, network: d.network, secrets: env?.secrets, variables: env?.variables, signal: abort.signal,
          onProgress: (x) => { j.progress = x; push(j); },
          replay: (actions: Action[], slow) => d.replay({ ...caseToTest(plan, work, ws, p.user.id), actions }, env, slow, abort.signal),
        });
        j.status = r.status; j.summary = r.summary; j.notes = r.notes;
        if (r.status !== 'stopped') {
          j.testId = save(j, plan, work, r)?.id;
          if (!j.testId && r.actions.length >= 2) { j.status = 'failed'; j.summary = 'The case changed or got a test while the AI was writing, so nothing was saved.'; }
        }
      } catch (e) {
        j.status = 'failed'; j.summary = (e as Error).message.slice(0, 600);
      } finally {
        j.endedAt = Date.now();
        running.delete(j.id);
        push(j);
        access.log(p, { workspaceId: ws, action: 'planner.write_finished', targetType: j.testId ? 'test' : 'workspace', targetId: j.testId ?? ws, ...(j.testId ? { testId: j.testId } : {}), details: { case: work.key, status: j.status, model: ai.name, ...(r ? { moves: r.moves } : {}) } });
      }
    })();
    running.set(j.id, { abort, done });
    return j;
  }));

  app.delete('/api/workspaces/:id/planner/writing/:jobId', wrap((req) => {
    const ws = workspace(req, 'editor');
    const j = jobs.get(req.params.jobId);
    if (!j || j.workspaceId !== ws) throw notFound('writing job');
    running.get(j.id)?.abort.abort();
    return { stopping: running.has(j.id) };
  }));

  return {
    async close() {
      for (const r of running.values()) r.abort.abort();
      await Promise.all([...running.values()].map((r) => r.done));
    },
  };
}

/** A test made from the case that nobody recorded into yet. */
export const notRecorded = (t: TestCase) => t.actions.every((a) => a.type === 'navigate') && t.actions.length <= 1;

/** The comment a reviewer reads next to the test: the plan's expected results against what is checked. */
export function reviewNote(c: PlanCase, r: WriteResult): string {
  const lines = [`Written by AI from test case ${c.key}. ${r.summary}`, ''];
  for (const s of r.steps) {
    lines.push(`${s.number}. ${c.steps[s.number - 1].action}${s.done ? '' : ' (not finished)'}`);
    if (s.expected) lines.push(`   Plan expects: ${s.expected}`, `   Checked: ${s.checks.length ? s.checks.join('; ') : 'nothing'}`);
  }
  if (r.notes.length) lines.push('', 'Look at:', ...r.notes.map((n) => `• ${n}`));
  if (c.preconditions.length) lines.push('', 'Preconditions (not set up by the test):', ...c.preconditions.map((x) => `• ${x}`));
  return lines.join('\n').slice(0, 4000);
}
