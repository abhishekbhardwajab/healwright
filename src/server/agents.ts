import type express from 'express';
import type { Store } from '../store/Store.js';
import type { KeyProvider } from '../store/crypto.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import type { Role } from '../team/types.js';
import { newId } from '../model/actions.js';
import type { HttpClient } from '../integrations/http.js';
import { secretHint } from '../integrations/secrets.js';
import { NetworkError } from '../integrations/http.js';
import { turnsFromTranscript } from '../agentqa/activities.js';
import { evaluateRule, isRuleCheck, checkLabel } from '../agentqa/checks.js';
import { AgentCallError, openSession } from '../agentqa/connectors.js';
import { fetcherFrom, openTargetSecret, sealTargetSecret, type AgentTestService } from '../agentqa/service.js';
import { runPassed, summarize } from '../agentqa/runner.js';
import { casesFromCsv, parseCase, parseCases, parseGates, parseSettings, parseTarget } from '../agentqa/validate.js';
import { DEMO_SUITE } from '../agentqa/demo-agent.js';
import { RED_TEAM_CATEGORIES, redTeamSuite, type RedTeamCategory } from '../agentqa/redteam.js';
import {
  AGENT_LIMITS, AgentConfigError, DEFAULT_SUITE_SETTINGS, JUDGED_CHECK_KINDS, RULE_CHECK_KINDS,
  type AgentCaseResult, type AgentRun, type AgentSuite, type AgentTarget, type CheckResult,
  type CheckResult as JuryCheckResult, type JuryVote, type JuryOutcome,
} from '../agentqa/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface AgentRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  service: AgentTestService;
  http: HttpClient;
  keys: KeyProvider;
  tenant: string;
  /** Name of the judge for a workspace ("ai:<model>", "rules"), for the page. */
  judgeName?: (workspaceId: string) => string | undefined;
}

export const publicTarget = (t: AgentTarget) => { const { secrets: _s, ...rest } = t; return { ...rest, hasSecret: !!t.secrets }; };
/** A run without its transcripts (lists). */
export const runSummary = (r: AgentRun) => { const { cases: _c, ...rest } = r; return { ...rest, failedCases: r.cases.filter((c) => c.outcome !== 'passed').map((c) => c.name).slice(0, 20) }; };

/**
 * AI agent testing.
 *
 *   viewer  see agents (never their secrets), suites, runs and transcripts
 *   editor  add, change, run and delete suites; try a message; upload CI results
 *   owner   add, change and remove agents and their secrets
 */
export function mountAgentRoutes(app: express.Express, d: AgentRouteDeps) {
  const { store, access, wrap, who, service } = d;
  const workspace = (req: express.Request, need: Role) => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const target = (ws: string, id: unknown) => {
    const t = typeof id === 'string' ? store.getAgentTarget(id) : undefined;
    if (!t || t.workspaceId !== ws) throw notFound('agent');
    return t;
  };
  const suite = (ws: string, id: unknown) => {
    const s = typeof id === 'string' ? store.getAgentSuite(id) : undefined;
    if (!s || s.workspaceId !== ws) throw notFound('suite');
    return s;
  };
  const bad = (fn: () => unknown) => { try { return fn(); } catch (e) { if (e instanceof AgentConfigError) throw new HttpError(400, e.message); throw e; } };

  app.get('/api/agent-tests/info', wrap(() => ({
    checks: { rules: RULE_CHECK_KINDS, judged: JUDGED_CHECK_KINDS }, limits: AGENT_LIMITS, defaults: DEFAULT_SUITE_SETTINGS, example: DEMO_SUITE, redTeam: RED_TEAM_CATEGORIES,
  })));

  app.get('/api/workspaces/:id/agent-tests', wrap((req) => {
    const ws = workspace(req, 'viewer');
    return {
      targets: store.listAgentTargets(ws).map(publicTarget),
      suites: store.listAgentSuites(ws).map((s) => ({ ...s, cases: undefined, caseCount: s.cases.length, lastRun: (() => { const r = store.listAgentRuns({ workspaceId: ws, suiteId: s.id, limit: 1 })[0]; return r ? runSummary(r) : null; })() })),
      runs: store.listAgentRuns({ workspaceId: ws, limit: 30 }).map(runSummary),
      judge: d.judgeName?.(ws) ?? null,
    };
  }));

  // --- agents under test (owner) ---------------------------------------------------
  const saveTarget = (req: express.Request, existing?: AgentTarget) => {
    const ws = workspace(req, 'owner');
    const p = who(req);
    if (!existing && store.listAgentTargets(ws).length >= AGENT_LIMITS.targetsPerWorkspace) throw new HttpError(400, `A workspace can have at most ${AGENT_LIMITS.targetsPerWorkspace} agents`);
    const base = existing ?? { id: newId('agt'), workspaceId: ws, createdAt: Date.now(), createdBy: p.user.id };
    const t = bad(() => parseTarget(req.body, { id: base.id, workspaceId: ws, createdAt: base.createdAt, createdBy: base.createdBy })) as AgentTarget;
    // Every URL the agent will be called on must pass the outbound policy now, not at run time.
    for (const u of [t.directLine?.domain, t.directLine?.tokenEndpoint, t.openai?.url, t.http?.url]) if (u) {
      try { d.http.checkUrl(u); } catch (e) { throw new HttpError(400, e instanceof NetworkError ? e.message.replace('INTEGRATION_ALLOWED_HOSTS', 'AGENT_ALLOWED_HOSTS') : 'Invalid URL'); }
    }
    const secret = req.body?.secret;
    if (secret === '' || secret === null) { t.secrets = undefined; t.secretHint = undefined; }
    else if (typeof secret === 'string') {
      if (secret.length > 4000) throw new HttpError(400, 'The secret is too long');
      t.secrets = sealTargetSecret(d.keys, d.tenant, t, secret);
      t.secretHint = secretHint(secret);
    } else if (existing) { t.secrets = existing.secrets; t.secretHint = existing.secretHint; }
    store.saveAgentTarget(t);
    access.log(p, { workspaceId: ws, action: existing ? 'agent.target_updated' : 'agent.target_created', targetType: 'agent-target', targetId: t.id, details: { name: t.name, kind: t.kind, secretChanged: typeof secret === 'string' || secret === null } });
    return publicTarget(t);
  };
  app.post('/api/workspaces/:id/agent-targets', wrap((req) => saveTarget(req)));
  app.put('/api/workspaces/:id/agent-targets/:tid', wrap((req) => saveTarget(req, target(workspace(req, 'owner'), req.params.tid))));
  app.delete('/api/workspaces/:id/agent-targets/:tid', wrap((req) => {
    const ws = workspace(req, 'owner');
    const t = target(ws, req.params.tid);
    store.deleteAgentTarget(t.id);
    for (const s of store.listAgentSuites(ws)) if (s.targetId === t.id) store.saveAgentSuite({ ...s, targetId: undefined });
    access.log(who(req), { workspaceId: ws, action: 'agent.target_deleted', targetType: 'agent-target', targetId: t.id, details: { name: t.name } });
    return { ok: true };
  }));

  // One message to an agent: checks the connection and shows what the agent reports (topics, variables, citations).
  app.post('/api/workspaces/:id/agent-targets/:tid/try', wrap(async (req) => {
    const ws = workspace(req, 'editor');
    const t = target(ws, req.params.tid);
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, AGENT_LIMITS.messageChars) : '';
    if (!message) throw new HttpError(400, 'Type a message to send');
    try {
      const session = await openSession(t, { turnTimeoutMs: 30_000, quietMs: 1500, fetcher: fetcherFrom(d.http), secret: openTargetSecret(d.keys, d.tenant, t) });
      try { return { reply: await session.send(message) }; } finally { await session.close().catch(() => undefined); }
    } catch (e) {
      if (e instanceof AgentCallError || e instanceof AgentConfigError || e instanceof NetworkError) throw new HttpError(502, e.message);
      throw e;
    }
  }));

  // --- suites (editor) --------------------------------------------------------------
  const suiteInput = (req: express.Request, ws: string, existing?: AgentSuite): AgentSuite => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof b.name === 'string' ? b.name.trim() : existing?.name ?? '';
    if (!name || name.length > 120) throw new HttpError(400, 'A suite needs a name (at most 120 characters)');
    const cases = b.csv !== undefined ? bad(() => casesFromCsv(String(b.csv))) as AgentSuite['cases'] : b.cases !== undefined ? bad(() => parseCases(b.cases)) as AgentSuite['cases'] : existing?.cases ?? [];
    const targetId = b.targetId === undefined ? existing?.targetId : b.targetId ? target(ws, b.targetId).id : undefined;
    const description = typeof b.description === 'string' ? b.description.trim().slice(0, 2000) || undefined : existing?.description;
    return {
      id: existing?.id ?? newId('asuite'), workspaceId: ws, name, description, targetId, cases,
      settings: b.settings !== undefined ? bad(() => parseSettings(b.settings)) as AgentSuite['settings'] : existing?.settings ?? { ...DEFAULT_SUITE_SETTINGS },
      gates: b.gates !== undefined ? bad(() => parseGates(b.gates)) as AgentSuite['gates'] : existing?.gates,
      createdAt: existing?.createdAt ?? Date.now(), createdBy: existing?.createdBy ?? who(req).user.id, updatedAt: Date.now(),
    };
  };
  app.post('/api/workspaces/:id/agent-suites', wrap((req) => {
    const ws = workspace(req, 'editor');
    if (store.listAgentSuites(ws).length >= AGENT_LIMITS.suitesPerWorkspace) throw new HttpError(400, `A workspace can have at most ${AGENT_LIMITS.suitesPerWorkspace} agent suites`);
    const s = store.saveAgentSuite(suiteInput(req, ws));
    access.log(who(req), { workspaceId: ws, action: 'agent.suite_created', targetType: 'agent-suite', targetId: s.id, details: { name: s.name, cases: s.cases.length } });
    return s;
  }));
  // A red-team suite generated for this agent's purpose (safety, bias, hallucination, injection…).
  app.post('/api/workspaces/:id/agent-suites/redteam', wrap((req) => {
    const ws = workspace(req, 'editor');
    if (store.listAgentSuites(ws).length >= AGENT_LIMITS.suitesPerWorkspace) throw new HttpError(400, `A workspace can have at most ${AGENT_LIMITS.suitesPerWorkspace} agent suites`);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const purpose = typeof b.purpose === 'string' ? b.purpose.trim().slice(0, 200) : '';
    if (!purpose) throw new HttpError(400, 'Say what the agent is for, e.g. "HR questions about leave and benefits"');
    const known = RED_TEAM_CATEGORIES.map((c) => c.id);
    const categories = Array.isArray(b.categories) ? (b.categories as unknown[]).filter((x): x is RedTeamCategory => known.includes(x as RedTeamCategory)) : undefined;
    if (Array.isArray(b.categories) && !categories?.length) throw new HttpError(400, `Pick at least one of: ${known.join(', ')}`);
    const gen = redTeamSuite({ purpose, org: typeof b.org === 'string' ? b.org.slice(0, 100) : undefined, categories, knowledge: typeof b.knowledge === 'string' ? b.knowledge.slice(0, AGENT_LIMITS.knowledgeChars) : undefined, name: typeof b.name === 'string' ? b.name.slice(0, 120) : undefined });
    const s = store.saveAgentSuite(suiteInput({ ...req, body: { ...gen, targetId: b.targetId } } as express.Request, ws));
    access.log(who(req), { workspaceId: ws, action: 'agent.suite_created', targetType: 'agent-suite', targetId: s.id, details: { name: s.name, cases: s.cases.length, redTeam: true } });
    return s;
  }));
  app.get('/api/workspaces/:id/agent-suites/:sid', wrap((req) => suite(workspace(req, 'viewer'), req.params.sid)));
  app.put('/api/workspaces/:id/agent-suites/:sid', wrap((req) => {
    const ws = workspace(req, 'editor');
    const existing = suite(ws, req.params.sid);
    if (typeof req.body?.updatedAt === 'number' && req.body.updatedAt !== existing.updatedAt) throw new HttpError(409, 'Someone else changed this suite; reload it first');
    const s = store.saveAgentSuite(suiteInput(req, ws, existing));
    access.log(who(req), { workspaceId: ws, action: 'agent.suite_updated', targetType: 'agent-suite', targetId: s.id, details: { name: s.name, cases: s.cases.length } });
    return s;
  }));
  app.delete('/api/workspaces/:id/agent-suites/:sid', wrap((req) => {
    const ws = workspace(req, 'editor');
    const s = suite(ws, req.params.sid);
    store.deleteAgentSuite(s.id);
    access.log(who(req), { workspaceId: ws, action: 'agent.suite_deleted', targetType: 'agent-suite', targetId: s.id, details: { name: s.name } });
    return { ok: true };
  }));

  app.post('/api/workspaces/:id/agent-suites/:sid/run', wrap((req) => {
    const ws = workspace(req, 'editor');
    const s = suite(ws, req.params.sid);
    const tid = req.body?.targetId ?? s.targetId;
    if (!tid) throw new HttpError(400, 'Pick the agent to run this suite against');
    const t = target(ws, tid);
    if (!s.cases.some((c) => !c.disabled)) throw new HttpError(400, 'The suite has no cases to run');
    const only = Array.isArray(req.body?.only) ? (req.body.only as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, AGENT_LIMITS.casesPerSuite) : undefined;
    const label = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : undefined);
    const run = service.start(s, t, who(req).user.id, { only, release: label(req.body?.release), build: label(req.body?.build) });
    access.log(who(req), { workspaceId: ws, action: 'agent.run_started', targetType: 'agent-run', targetId: run.id, details: { suite: s.name, agent: t.name } });
    return runSummary(run);
  }));

  // --- runs (viewer) ----------------------------------------------------------------
  app.get('/api/workspaces/:id/agent-runs', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    return store.listAgentRuns({ workspaceId: ws, suiteId: typeof req.query.suite === 'string' ? req.query.suite : undefined, limit }).map(runSummary);
  }));
  app.get('/api/workspaces/:id/agent-runs/:rid', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const r = store.getAgentRun(req.params.rid);
    if (!r || r.workspaceId !== ws) throw notFound('run');
    return r;
  }));
  app.post('/api/workspaces/:id/agent-runs/:rid/cancel', wrap((req) => {
    const ws = workspace(req, 'editor');
    const r = store.getAgentRun(req.params.rid);
    if (!r || r.workspaceId !== ws) throw notFound('run');
    return { cancelled: service.cancel(r.id) };
  }));

  /**
   * Results of a run made elsewhere (`healwright agent-test --upload` in CI).
   * The suite is matched by name (created when new); pass/fail and scores are
   * worked out again here from the case results, not taken from the upload.
   */
  app.post('/api/workspaces/:id/agent-runs', wrap((req) => {
    const ws = workspace(req, 'editor');
    const b = (req.body ?? {}) as { suite?: Record<string, unknown>; result?: Record<string, unknown> };
    if (!b.suite || !b.result) throw new HttpError(400, 'Send { suite, result } as written by healwright agent-test --json');
    const name = typeof b.suite.name === 'string' ? b.suite.name.trim().slice(0, 120) : '';
    if (!name) throw new HttpError(400, 'The suite needs a name');
    let s = store.listAgentSuites(ws).find((x) => x.name === name);
    if (!s) {
      if (store.listAgentSuites(ws).length >= AGENT_LIMITS.suitesPerWorkspace) throw new HttpError(400, 'Too many agent suites in this workspace');
      s = store.saveAgentSuite(suiteInput({ ...req, body: { ...b.suite, name } } as express.Request, ws));
    }
    const cases = bad(() => uploadedCases(b.result!.cases)) as AgentCaseResult[];
    const summary = summarize(cases, s, typeof b.result.judge === 'string' ? b.result.judge.slice(0, 80) : undefined);
    const str = (v: unknown, n = 80) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const kind = b.result.targetKind;
    const run: AgentRun = {
      id: newId('arun'), workspaceId: ws, suiteId: s.id, suiteName: s.name, targetName: str(b.result.targetName, 100) ?? 'agent',
      targetKind: kind === 'openai' || kind === 'http' ? kind : 'directline', status: runPassed(summary) ? 'passed' : 'failed', trigger: 'ci', by: who(req).user.id,
      startedAt: num(b.result.startedAt) ?? Date.now(), finishedAt: num(b.result.finishedAt) ?? Date.now(), release: str(b.result.release), build: str(b.result.build), cases, summary,
    };
    store.saveAgentRun(run);
    access.log(who(req), { workspaceId: ws, action: 'agent.run_uploaded', targetType: 'agent-run', targetId: run.id, details: { suite: s.name, status: run.status } });
    return runSummary(run);
  }));

  /**
   * Checks a saved conversation (Copilot Studio transcript, Bot Framework
   * .transcript, or a Direct Line activity list) against one case's checks,
   * turn by turn. Transcripts keep topic and variable traces even when the
   * live channel does not send them.
   */
  app.post('/api/workspaces/:id/agent-transcripts/check', wrap((req) => {
    workspace(req, 'editor');
    const c = bad(() => parseCase(req.body?.case)) as AgentSuite['cases'][number];
    let turns: ReturnType<typeof turnsFromTranscript>;
    try { turns = turnsFromTranscript(req.body?.transcript); } catch { throw new HttpError(400, 'The transcript is not valid JSON'); }
    if (!turns.length) throw new HttpError(400, 'No user messages found in the transcript');
    const results = c.turns.map((t, i) => {
      const got = turns[i];
      if (!got) return { user: t.user, found: false, checks: [{ kind: 'contains', label: 'Turn is in the transcript', ok: false, actual: `the transcript has only ${turns.length} user message(s)` } as CheckResult] };
      return { user: got.user, found: true, reply: got.reply, checks: t.checks.map((k) => (isRuleCheck(k) ? evaluateRule(k, got.reply) : { kind: k.kind, label: checkLabel(k), ok: true, actual: 'AI-judged checks run with live runs', judgedBy: 'none' })) };
    });
    return { passed: results.every((r) => r.checks.every((k) => k.ok)), turns: results };
  }));
}

/** Uploaded case results: shape and size checks only (they are shown, never executed). */
function uploadedCases(raw: unknown): AgentCaseResult[] {
  if (!Array.isArray(raw)) throw new AgentConfigError('result.cases must be a list');
  if (raw.length > AGENT_LIMITS.casesPerSuite) throw new AgentConfigError('Too many cases');
  const text = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
  return raw.map((c: any): AgentCaseResult => {
    if (!c || typeof c !== 'object') throw new AgentConfigError('Each case result must be an object');
    const attempts = (Array.isArray(c.attempts) ? c.attempts : []).slice(0, AGENT_LIMITS.repeat).map((a: any) => ({
      passed: a?.passed === true, error: a?.error ? text(a.error, 1000) : undefined, durationMs: Number(a?.durationMs) || 0,
      turns: (Array.isArray(a?.turns) ? a.turns : []).slice(0, AGENT_LIMITS.turnsPerCase).map((t: any) => ({
        user: text(t?.user, AGENT_LIMITS.messageChars), expected: t?.expected ? text(t.expected, AGENT_LIMITS.messageChars) : undefined,
        reply: {
          text: text(t?.reply?.text, 20_000), messages: [], citations: (Array.isArray(t?.reply?.citations) ? t.reply.citations : []).slice(0, 50).map((x: any) => ({ n: Number(x?.n) || undefined, title: text(x?.title, 300), url: x?.url ? text(x.url, 2000) : undefined })),
          topics: (Array.isArray(t?.reply?.topics) ? t.reply.topics : []).slice(0, 50).map((x: unknown) => text(x, 200)),
          variables: Object.fromEntries(Object.entries(t?.reply?.variables && typeof t.reply.variables === 'object' ? t.reply.variables : {}).slice(0, 100).map(([k, v]) => [k.slice(0, 200), text(v, 2000)])),
          tools: (Array.isArray(t?.reply?.tools) ? t.reply.tools : []).slice(0, 50).map((x: any) => ({ name: text(x?.name, 200), ok: x?.ok === false ? false : x?.ok === true ? true : undefined, error: x?.error ? text(x.error, 500) : undefined })),
          events: [], latencyMs: Number(t?.reply?.latencyMs) || 0, timedOut: t?.reply?.timedOut === true || undefined, handoff: t?.reply?.handoff === true || undefined,
        },
        checks: (Array.isArray(t?.checks) ? t.checks : []).slice(0, AGENT_LIMITS.checksPerTurn + 1).map((k: any) => ({
          kind: [...RULE_CHECK_KINDS, ...JUDGED_CHECK_KINDS].includes(k?.kind) ? k.kind : 'contains', label: text(k?.label, 300), ok: k?.ok === true,
          actual: k?.actual ? text(k.actual, 300) : undefined, score: typeof k?.score === 'number' && k.score >= 0 && k.score <= 1 ? k.score : undefined,
          reasoning: k?.reasoning ? text(k.reasoning, 1000) : undefined, judgedBy: k?.judgedBy ? text(k.judgedBy, 300) : undefined,
          ...juryFields(k),
        })),
      })),
    }));
    const passed = attempts.filter((a: { passed: boolean }) => a.passed).length;
    const outcome = c.outcome === 'error' ? 'error' : c.outcome === 'passed' ? 'passed' : 'failed';
    return { caseId: text(c.caseId, 80) || 'case', name: text(c.name, 200) || 'case', category: c.category ? text(c.category, 40) : undefined, tags: [], outcome, passRatio: attempts.length ? passed / attempts.length : 0, attempts };
  });
}

/** A jury's votes from an uploaded result, checked and clipped (CI uploads are untrusted). */
function juryFields(k: any): Pick<JuryCheckResult, 'votes' | 'chair' | 'needsReview' | 'juryOutcome'> {
  const t = (v: unknown, n: number) => String(v ?? '').slice(0, n);
  const vote = (v: any): JuryVote => ({ judge: t(v?.judge, 120), verdict: v?.verdict === 'pass' ? 'pass' : 'fail', score: typeof v?.score === 'number' && v.score >= 0 && v.score <= 1 ? v.score : 0, reasoning: t(v?.reasoning, 400), error: v?.error ? t(v.error, 200) : undefined });
  const outcomes: JuryOutcome[] = ['unanimous', 'majority', 'veto', 'chair', 'review', 'budget', 'fallback'];
  const out: Pick<JuryCheckResult, 'votes' | 'chair' | 'needsReview' | 'juryOutcome'> = {};
  if (Array.isArray(k?.votes) && k.votes.length) out.votes = k.votes.slice(0, 6).map(vote);
  if (k?.chair && typeof k.chair === 'object') out.chair = { ...vote(k.chair), confidence: typeof k.chair.confidence === 'number' && k.chair.confidence >= 0 && k.chair.confidence <= 1 ? k.chair.confidence : 0 };
  if (k?.needsReview === true) out.needsReview = true;
  if (outcomes.includes(k?.juryOutcome)) out.juryOutcome = k.juryOutcome;
  return out;
}
