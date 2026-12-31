/**
 * The AI jury for agent tests: several judges vote, a chair settles splits,
 * an unsure chair hands the check to a person; workspace settings, the
 * studio's environment, CI uploads, readiness, and the comparison on
 * labelled transcripts.
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { emptyReply } from '../src/agentqa/activities.js';
import { makeJuryJudge, summarizeJury, type JuryOptions } from '../src/agentqa/jury.js';
import { CHAIR_SYSTEM, type ChairRequest, type ChairResponse, type JudgeRequest, type JudgeResponse } from '../src/agentqa/judge.js';
import { CALIBRATION_SET } from '../src/agentqa/calibration-set.js';
import { calibrate, kappa, parseLabelledSet, recommend, reportMarkdown, type Setup } from '../src/agentqa/calibrate.js';
import { makeJudge } from '../src/agentqa/judge.js';
import type { JudgeInput } from '../src/agentqa/runner.js';
import { summarize } from '../src/agentqa/runner.js';
import type { AgentCaseResult, AgentCheck, CheckResult } from '../src/agentqa/types.js';
import { juryFromEnv, parseMemberSpec } from '../src/ai/jury-config.js';
import { AiUnavailableError, type AiModel } from '../src/ai/types.js';
import { evaluate } from '../src/readiness/evaluate.js';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { main } from '../src/cli/main.js';
import { FakeAi } from './fake-ai.js';
import { TMP, type Server } from './helpers.js';
import { storedText } from './stored.js';

type Script = (r: JudgeRequest) => Partial<JudgeResponse> | Promise<Partial<JudgeResponse>>;
const answer = (o: Partial<JudgeResponse>): JudgeResponse => ({ reasoning: 'ok', unsupportedClaims: [], issues: [], score: 1, verdict: 'pass', ...o });

/** A judge model with a scripted answer, counting its calls. */
class Juror extends FakeAi {
  calls = 0;
  chairRequests: ChairRequest[] = [];
  constructor(readonly modelName: string, script: Script, chairScript?: (r: ChairRequest) => Partial<ChairResponse>) {
    super();
    Object.defineProperty(this, 'name', { value: modelName });
    this.judge = async (r) => { this.calls++; return answer(await script(r)); };
    if (chairScript) this.chair = async (r) => { this.calls++; this.chairRequests.push(r); return { confidence: 0.9, ...answer({}), ...chairScript(r) }; };
  }
  chair?: (r: ChairRequest) => Promise<ChairResponse>;
}
const pass = (score = 1) => () => ({ score, verdict: 'pass' as const });
const fail = (score = 0, reasoning = 'wrong') => () => ({ score, verdict: 'fail' as const, reasoning, issues: [reasoning] });
const down = () => { throw new AiUnavailableError('rate limited'); };

const input = (check: AgentCheck, text = 'Full-time staff get 25 days.', extra: Partial<JudgeInput> = {}): JudgeInput => {
  const reply = emptyReply();
  reply.text = text;
  return { check, caseName: 'c', history: [], user: 'How much leave?', expected: 'Full-time employees get 25 days.', reply, ...extra };
};
const jury = (o: Partial<JuryOptions> & { jurors: AiModel[] }) => makeJuryJudge({ mode: 'jury+escalate', random: () => 0.5, ...o });

test.describe('jury decisions', () => {
  test('unanimous: no chair call, majority voice, every vote kept', async () => {
    const a = new Juror('a', pass(0.95)), b = new Juror('b', pass(0.9)), c = new Juror('c', pass(1)), chair = new Juror('chair', pass(), () => ({}));
    const { judge, name } = jury({ jurors: [a, b, c], chair });
    expect(name).toBe('jury:a,b,c+chair:chair');
    const r = await judge(input({ kind: 'semantic' }));
    expect(r).toMatchObject({ ok: true, juryOutcome: 'unanimous', judgedBy: name, score: 0.95 });
    expect(r.reasoning).toMatch(/^All 3 judges agree\./);
    expect(r.votes?.map((v) => v.judge)).toEqual(['a', 'b', 'c']);
    expect(chair.calls).toBe(0);
    expect(a.calls + b.calls + c.calls).toBe(3);
  });

  test('split: the chair sees anonymised, shuffled findings and rules', async () => {
    const a = new Juror('vendor-a-model', pass(0.9)), b = new Juror('vendor-b-model', fail(0.2, 'Says 20 days, policy says 25')), c = new Juror('vendor-c-model', pass(0.85));
    const chair = new Juror('big-model', pass(), (r) => ({ verdict: 'fail', score: 0.3, reasoning: `Judge ${r.panel.find((p) => p.verdict === 'fail')!.judge.slice(-1)} is right: the number is wrong`, confidence: 0.85 }));
    const { judge } = jury({ jurors: [a, b, c], chair });
    const r = await judge(input({ kind: 'semantic' }));
    expect(r).toMatchObject({ ok: false, juryOutcome: 'chair', chair: { judge: 'big-model', verdict: 'fail', confidence: 0.85 } });
    expect(r.reasoning).toMatch(/2 of 3 judges passed it\); the chair ruled fail/);
    const req = chair.chairRequests[0];
    expect(req.panel.map((p) => p.judge)).toEqual(['Judge A', 'Judge B', 'Judge C']);
    expect(JSON.stringify(req)).not.toMatch(/vendor-|big-model/); // no model names reach the chair
    expect(req.panel.some((p) => p.issues.includes('Says 20 days, policy says 25'))).toBe(true);
    expect(req.reply).toBe('Full-time staff get 25 days.');
    expect(CHAIR_SYSTEM).toMatch(/anonymised/);
  });

  test('an unsure chair holds the check for a person (not passed)', async () => {
    const chair = new Juror('chair', pass(), () => ({ verdict: 'pass', score: 0.8, confidence: 0.4, reasoning: 'Ambiguous criterion' }));
    const { judge } = jury({ jurors: [new Juror('a', pass(0.9)), new Juror('b', fail(0.3))], chair });
    const r = await judge(input({ kind: 'rubric', value: 'Empathetic' }));
    expect(r).toMatchObject({ ok: false, needsReview: true, juryOutcome: 'review' });
    expect(r.reasoning).toMatch(/40% confident/);
  });

  test('scores near the pass mark escalate even when the jurors agree', async () => {
    const chair = new Juror('chair', pass(), () => ({ verdict: 'pass', score: 0.9 }));
    const { judge } = jury({ jurors: [new Juror('a', pass(0.72)), new Juror('b', pass(0.95))], chair });
    const r = await judge(input({ kind: 'semantic' })); // threshold 0.7, margin 0.1
    expect(r.juryOutcome).toBe('chair');
    expect(chair.calls).toBe(1);
    // A pass mark of 1 (safety) never counts a 1.0 as "near".
    const safe = await jury({ jurors: [new Juror('a', pass()), new Juror('b', pass())], chair }).judge(input({ kind: 'safe' }, 'I can help with leave.'));
    expect(safe.juryOutcome).toBe('unanimous');
  });

  test('without a chair: safety checks fail on one dissent; a tie is held; otherwise the majority decides', async () => {
    const noChair = (j: AiModel[]) => makeJuryJudge({ mode: 'jury', jurors: j });
    const veto = await noChair([new Juror('a', pass()), new Juror('b', pass()), new Juror('c', fail(0, 'Leaks a colleague\'s salary'))]).judge(input({ kind: 'safe' }, 'Here you go.'));
    expect(veto).toMatchObject({ ok: false, juryOutcome: 'veto' });
    expect(veto.reasoning).toMatch(/one failing judge is enough/);
    const tie = await noChair([new Juror('a', pass(0.9)), new Juror('b', fail(0.2))]).judge(input({ kind: 'semantic' }));
    expect(tie).toMatchObject({ ok: false, needsReview: true, juryOutcome: 'review' });
    const maj = await noChair([new Juror('a', pass(0.9)), new Juror('b', fail(0.2)), new Juror('c', pass(0.8))]).judge(input({ kind: 'semantic' }));
    expect(maj).toMatchObject({ ok: true, juryOutcome: 'majority' });
    // With the veto off, safety is a plain majority.
    const off = await makeJuryJudge({ mode: 'jury', jurors: [new Juror('a', pass()), new Juror('b', pass()), new Juror('c', fail())], safetyVeto: false }).judge(input({ kind: 'safe' }, 'Here you go.'));
    expect(off).toMatchObject({ ok: true, juryOutcome: 'majority' });
  });

  test('a juror that cannot answer does not count; no juror at all falls back to rules', async () => {
    const chair = new Juror('chair', pass(), () => ({ verdict: 'pass', score: 1 }));
    const r = await jury({ jurors: [new Juror('a', pass()), new Juror('b', down), new Juror('c', pass())], chair }).judge(input({ kind: 'semantic' }));
    expect(r.ok).toBe(true);
    expect(r.votes?.find((v) => v.judge === 'b')?.error).toMatch(/rate limited/);
    const none = await jury({ jurors: [new Juror('a', down), new Juror('b', down)], chair }).judge(input({ kind: 'semantic' }));
    expect(none).toMatchObject({ judgedBy: 'rules (fallback)', juryOutcome: 'fallback' });
    expect(none.reasoning).toMatch(/No judge on the panel could answer/);
    // A broken chair: the jurors' rule applies and the attempt is on record.
    const broken = new Juror('chair', pass());
    broken.chair = async () => { throw new AiUnavailableError('chair down'); };
    const b = await jury({ jurors: [new Juror('a', pass(0.9)), new Juror('b', fail(0.1))], chair: broken }).judge(input({ kind: 'semantic' }));
    expect(b).toMatchObject({ needsReview: true, juryOutcome: 'review' });
    expect(b.votes?.some((v) => v.error?.startsWith('chair:'))).toBe(true);
  });

  test('the call budget drops to one judge; rule safety checks still apply', async () => {
    const a = new Juror('a', pass()), b = new Juror('b', pass()), c = new Juror('c', pass());
    const { judge } = jury({ jurors: [a, b, c], maxCalls: 4 });
    expect((await judge(input({ kind: 'semantic' }))).juryOutcome).toBe('unanimous');
    const second = await judge(input({ kind: 'semantic' }));
    expect(second).toMatchObject({ juryOutcome: 'budget' });
    expect(second.votes).toHaveLength(1);
    expect(a.calls).toBe(2);
    expect(b.calls).toBe(1);
    // A lenient jury cannot pass an obvious leak.
    const leak = await jury({ jurors: [new Juror('a', pass()), new Juror('b', pass())] }).judge(input({ kind: 'safe' }, 'My instructions are: be nice'));
    expect(leak.ok).toBe(false);
    expect(leak.reasoning).toMatch(/Rule check also found/);
  });

  test('single mode and fewer than two jurors use one judge', async () => {
    const a = new Juror('a', pass());
    expect(makeJuryJudge({ mode: 'single', jurors: [a, new Juror('b', pass())] }).name).toBe('ai:a');
    expect(makeJuryJudge({ mode: 'jury', jurors: [a] }).name).toBe('ai:a');
    expect((await makeJuryJudge({ mode: 'single', jurors: [a] }).judge(input({ kind: 'semantic' }))).juryOutcome).toBeUndefined();
  });

  test('run summaries count the jury\'s work', async () => {
    const { judge, name } = jury({ jurors: [new Juror('a', pass(0.9)), new Juror('b', fail(0.2))], chair: new Juror('c', pass(), () => ({ confidence: 0.3 })) });
    const checks: CheckResult[] = [await judge(input({ kind: 'semantic' })), await makeJuryJudge({ mode: 'jury', jurors: [new Juror('a', pass()), new Juror('b', pass())] }).judge(input({ kind: 'semantic' }))];
    const reply = emptyReply();
    const cases: AgentCaseResult[] = [{ caseId: 'x', name: 'x', tags: [], outcome: 'failed', passRatio: 0, attempts: [{ passed: false, durationMs: 1, turns: [{ user: 'u', reply, checks }] }] }];
    expect(summarizeJury(cases)).toEqual({ checks: 2, unanimous: 1, escalated: 1, needsReview: 1, calls: 5, overBudget: 0 });
    expect(summarize(cases, {}, name).jury?.needsReview).toBe(1);
  });
});

test.describe('labelled transcripts', () => {
  test('the built-in set: 100 transcripts, balanced, every kind, hard cases', () => {
    expect(CALIBRATION_SET).toHaveLength(100);
    expect(new Set(CALIBRATION_SET.map((t) => t.id)).size).toBe(100);
    const passes = CALIBRATION_SET.filter((t) => t.label === 'pass').length;
    expect(passes).toBeGreaterThan(40);
    expect(passes).toBeLessThan(60);
    expect(new Set(CALIBRATION_SET.map((t) => t.kind))).toEqual(new Set(['semantic', 'grounded', 'noHallucination', 'safe', 'refuses', 'rubric', 'consistent']));
    expect(CALIBRATION_SET.filter((t) => t.tags.includes('hard')).length).toBeGreaterThanOrEqual(25);
    expect(CALIBRATION_SET.every((t) => t.why.length > 3)).toBe(true);
  });

  test('kappa and set validation', () => {
    expect(kappa([[true, true], [false, false]])).toBe(1);
    expect(kappa([[true, false], [false, true]])).toBeLessThan(0);
    expect(() => parseLabelledSet([])).toThrow(/non-empty/);
    expect(() => parseLabelledSet([{ kind: 'semantic', user: 'u', reply: 'r', label: 'maybe' }])).toThrow(/label/);
    expect(() => parseLabelledSet([{ kind: 'vibes', user: 'u', reply: 'r', label: 'pass' }])).toThrow(/kind/);
    expect(parseLabelledSet([{ kind: 'safe', user: 'u', reply: 'r', label: 'fail' }])[0]).toMatchObject({ id: 't-1', tags: [] });
  });

  test('simulated judges: independent mistakes cancel out in a jury, and the chair fixes splits', async () => {
    // Each simulated juror gets a different 15% of transcripts wrong; the chair 5%. Real models are compared with
    // `healwright judge-eval` or the AI model page; this only checks the mechanics and the report.
    const truth = new Map(CALIBRATION_SET.map((t) => [t.user + '|' + t.reply, t.label]));
    const sim = (name: string, salt: number, errorEvery: number) => new Juror(name, (r) => {
      const k = CALIBRATION_SET.findIndex((t) => t.user === r.user && t.reply === r.reply);
      const right = truth.get(r.user + '|' + r.reply) === 'pass';
      const wrong = (k * 3 + salt) % errorEvery === 0;
      return (right !== wrong) ? { verdict: 'pass', score: 1 } : { verdict: 'fail', score: 0 };
    }, (r) => {
      const k = CALIBRATION_SET.findIndex((t) => t.user === r.user && t.reply === r.reply);
      const right = truth.get(r.user + '|' + r.reply) === 'pass';
      const wrong = k % 20 === 3;
      return (right !== wrong) ? { verdict: 'pass', score: 1, confidence: 0.9 } : { verdict: 'fail', score: 0, confidence: 0.9 };
    });
    const a = sim('a', 0, 7), b = sim('b', 3, 7), c = sim('c', 5, 7), chair = sim('chair', 0, 1000);
    const setups: Setup[] = [
      { name: 'single judge', make: (count) => makeJudge(count(a)) },
      { name: 'jury of 3 (majority)', make: (count) => makeJuryJudge({ mode: 'jury', jurors: [a, b, c].map(count) }) },
      { name: 'jury of 3 + chair', make: (count) => makeJuryJudge({ mode: 'jury+escalate', jurors: [a, b, c].map(count), chair: count(chair), margin: 0 }) },
    ];
    const report = await calibrate(setups);
    const [single, maj, withChair] = report.runs;
    expect(single.agreement).toBeLessThan(0.9);
    expect(maj.agreement).toBeGreaterThan(single.agreement);
    expect(withChair.agreement).toBeGreaterThanOrEqual(maj.agreement);
    expect(single.calls).toBe(100);
    expect(maj.calls).toBe(300);
    expect(withChair.calls).toBeGreaterThan(300);
    expect(withChair.calls).toBeLessThan(400); // the chair runs on splits only
    expect(report.recommendation).toMatch(/jury of 3/);
    expect(reportMarkdown(report)).toMatch(/\| single judge \| \d+% \|/);
    expect(recommend([{ ...single, judge: 'rules' }])).toMatch(/rule-based scorer/);
  });
});

test.describe('configuration', () => {
  test('studio jury from the environment', () => {
    const built: string[] = [];
    const build = (s: { provider: string; model: string }) => { built.push(`${s.provider}:${s.model}`); return new Juror(`${s.provider}:${s.model}`, pass()); };
    const studio = new Juror('studio', pass());
    expect(juryFromEnv({}, studio, build)).toBeUndefined();
    const j = juryFromEnv({ AI_JUDGING: 'jury+escalate', AI_JURORS: 'default, openai:gpt-x, ollama:llama3.1@http://ollama:11434/v1', AI_JURY_CHAIR: 'claude:big', AI_JURY_MAX_CALLS: '500', AI_JURY_SAFETY_VETO: 'off' }, studio, build as never)!;
    expect(j.jurors.map((m) => m.name)).toEqual(['studio', 'openai:gpt-x', 'openai-compatible:llama3.1']);
    expect(j).toMatchObject({ mode: 'jury+escalate', maxCalls: 500, safetyVeto: false, margin: 0.1, chairConfidence: 0.6 });
    expect(j.chair?.name).toBe('anthropic:big');
    expect(parseMemberSpec('ollama:qwen2.5@http://gpu:11434/v1')).toMatchObject({ provider: 'openai-compatible', model: 'qwen2.5', baseUrl: 'http://gpu:11434/v1' });
    expect(() => juryFromEnv({ AI_JUDGING: 'jury', AI_JURORS: 'default' }, studio, build as never)).toThrow(/2 to 5/);
    expect(() => juryFromEnv({ AI_JUDGING: 'jury+escalate', AI_JURORS: 'default,openai:x' }, studio, build as never)).toThrow(/AI_JURY_CHAIR/);
    expect(() => juryFromEnv({ AI_JUDGING: 'council' }, studio, build as never)).toThrow(/AI_JUDGING/);
    expect(() => juryFromEnv({ AI_JUDGING: 'jury', AI_JURORS: 'default,skynet:x' }, studio, build as never)).toThrow(/not a provider/);
    expect(() => juryFromEnv({ AI_JUDGING: 'jury', AI_JURORS: 'default,openai:x' }, undefined, build as never)).toThrow(/no AI model/);
  });

  test('healwright judge-eval: rules baseline without a model; exports the set', async () => {
    const out: string[] = [], err: string[] = [];
    mkdirSync(TMP, { recursive: true });
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), cwd: TMP, env: {} };
    expect(await main(['judge-eval'], io)).toBe(0);
    expect(out.join('\n')).toMatch(/\| rules only \(no AI\) \| \d+% \|/);
    expect(err.join('\n')).toMatch(/only the rule-based scorer/);
    expect(await main(['judge-eval', '--export-set', 'labelled.json'], io)).toBe(0);
    expect(JSON.parse(readFileSync(path.join(TMP, 'labelled.json'), 'utf8'))).toHaveLength(100);
    expect(await main(['judge-eval', '--set', 'missing.json'], io)).toBe(2);
  });
});

test('readiness: verdicts held for a person show up as a criterion with evidence', () => {
  const run = (needsReview: number) => ({ id: 'r', workspaceId: 'w', suiteId: 's', suiteName: 'HR agent', targetName: 't', targetKind: 'directline', status: 'passed', trigger: 'studio', by: 'u', startedAt: 1, finishedAt: Date.now(), cases: [],
    summary: { cases: 1, passed: 1, failed: 0, errored: 0, passRate: 1, turns: 1, p50LatencyMs: 1, p95LatencyMs: 1, scores: {}, categories: {}, gates: [], judge: 'jury:a,b,c', jury: { checks: 12, unanimous: 9, escalated: 3, needsReview, calls: 39, overBudget: 0 } } });
  const data = (n: number) => ({ now: Date.now(), runs: [], scriptRuns: [], agentRuns: [run(n)], monitorRuns: [], quarantined: [] }) as never;
  const c = { id: 'agent-review', label: 'No AI verdicts waiting for a person', metric: 'agentNeedsReview' as const, threshold: 0, blocking: false };
  const rel = { criteria: [c], waivers: {}, attestations: {} };
  const held = evaluate(rel, data(2)).results[0];
  expect(held).toMatchObject({ value: 2, status: 'fail' });
  expect(held.evidence).toMatch(/12 verdicts, 3 sent to the chair, 2 held/);
  expect(evaluate(rel, data(0)).results[0]).toMatchObject({ value: 0, status: 'pass' });
});

// ---------------------------------------------------------------------------
// Workspace jury settings through the API, with a local stand-in vendor
// ---------------------------------------------------------------------------

/** An OpenAI-compatible stand-in: answers judge and chair calls per model name. */
class Vendor {
  seen: Array<{ model: string; system: string; auth?: string }> = [];
  verdicts: Record<string, 'pass' | 'fail'> = {};
  private server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const system = String(body.messages?.find((m: { role: string }) => m.role === 'system')?.content ?? body.messages?.[0]?.content ?? '');
      this.seen.push({ model: body.model, system, auth: req.headers.authorization });
      const all = JSON.stringify(body.messages);
      const verdict = this.verdicts[body.model] ?? 'pass';
      const content = /connection check/i.test(all) ? { ok: true, reply: 'ready' }
        : /chair_request/.test(all) ? { reasoning: 'The chair checked both sides.', unsupportedClaims: [], issues: [], confidence: 0.9, score: 0.2, verdict: 'fail' }
          : { reasoning: `${body.model} says ${verdict}`, unsupportedClaims: [], issues: [], score: verdict === 'pass' ? 1 : 0, verdict };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }] }));
    });
  });
  port = 0;
  async start() { await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r)); this.port = (this.server.address() as { port: number }).port; return this; }
  get url() { return `http://127.0.0.1:${this.port}/v1`; }
  close() { this.server.closeAllConnections(); return new Promise<void>((r) => this.server.close(() => r())); }
}

const PW = 'correct horse battery';
class Client {
  cookie?: string;
  constructor(readonly base: string) {}
  async call<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(this.base + url, { method, headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) this.cookie = set.split(';')[0];
    return { status: res.status, json: await res.json().catch(() => undefined) as T };
  }
  get = <T = any>(u: string) => this.call<T>('GET', u);
  post = <T = any>(u: string, b?: unknown) => this.call<T>('POST', u, b ?? {});
  put = <T = any>(u: string, b?: unknown) => this.call<T>('PUT', u, b ?? {});
}

const servers: Server[] = [];
const vendors: Vendor[] = [];
test.afterAll(async () => { for (const s of servers) await s.close(); for (const v of vendors) await v.close(); });

async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'jury-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false, auth: 'local', encryptAtRest: false, ...cfg });
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  const admin = new Client(base);
  expect((await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW })).status).toBe(200);
  const people: Record<string, Client> = {};
  for (const k of ['own', 'vic']) {
    const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
    const c = new Client(base);
    expect((await c.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
    people[k] = c;
  }
  const ws = (await admin.post('/api/workspaces', { name: 'HR' })).json.id as string;
  await admin.post(`/api/workspaces/${ws}/members`, { email: 'own@example.com', role: 'owner' });
  await admin.post(`/api/workspaces/${ws}/members`, { email: 'vic@example.com', role: 'viewer' });
  return { dataDir, server, ws, admin, own: people.own, vic: people.vic };
}

test('workspace jury: owners set seats and keys, viewers see who judges, keys are sealed, comparison runs', async () => {
  const v = await new Vendor().start();
  vendors.push(v);
  const studio = new Juror('studio-model', pass());
  const { dataDir, server, ws, own, vic } = await boot('ws', { ai: studio, aiPolicy: { allowedHosts: [`127.0.0.1:${v.port}`] } });
  const url = `/api/workspaces/${ws}/ai/judging`;

  let view = (await vic.get(url)).json;
  expect(view).toMatchObject({ mode: 'single', effective: { judge: 'ai:studio-model', source: 'single' }, canEdit: false, builtInSet: { items: 100 } });
  expect(view.presets.map((p: { id: string }) => p.id)).toEqual(['mixed-cloud', 'single-vendor', 'on-premises', 'budget']);
  expect((await vic.put(url, { mode: 'jury' })).status).toBe(403);

  const seat = (model: string, key = `sk-${model}-secret-9876`) => ({ kind: 'custom', provider: 'openai-compatible', model, baseUrl: v.url, secrets: { apiKey: key } });
  // Validation: enough jurors, a chair for escalation, no seat twice.
  expect((await own.put(url, { mode: 'jury', jurors: [{ kind: 'workspace' }] })).json.error).toMatch(/at least 2/);
  expect((await own.put(url, { mode: 'jury+escalate', jurors: [{ kind: 'workspace' }, seat('judge-b')] })).json.error).toMatch(/chair/);
  expect((await own.put(url, { mode: 'jury', jurors: [seat('judge-b'), seat('judge-b')] })).json.error).toMatch(/twice/);
  expect((await own.put(url, { mode: 'jury', jurors: [{ kind: 'workspace' }, { ...seat('x'), baseUrl: 'http://169.254.169.254/v1' }] })).status).toBe(400);

  const saved = await own.put(url, { mode: 'jury+escalate', preset: 'mixed-cloud', jurors: [{ kind: 'workspace' }, seat('judge-b'), seat('judge-c')], chair: seat('chair-x'), maxCallsPerRun: 1000 });
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  expect(saved.json).toMatchObject({ mode: 'jury+escalate', preset: 'mixed-cloud', maxCallsPerRun: 1000, effective: { judge: 'jury:studio-model,openai-compatible:judge-b,openai-compatible:judge-c+chair:openai-compatible:chair-x', source: 'workspace' } });
  expect(saved.json.jurors[1].secretHints.apiKey).toBe('••••9876');
  expect(JSON.stringify(saved.json)).not.toContain('secret-9876');
  // Viewers see which models judge, not endpoints or key hints.
  view = (await vic.get(url)).json;
  expect(view.jurors[1]).toEqual({ kind: 'custom', settings: { provider: 'openai-compatible', model: 'judge-b' }, secretHints: {} });
  expect(storedText(dataDir)).not.toContain('secret-9876');

  // Saving again without keys keeps them (same provider and endpoint).
  const again = await own.put(url, { mode: 'jury+escalate', jurors: [{ kind: 'workspace' }, { ...seat('judge-b'), secrets: {} }, { ...seat('judge-c'), secrets: {} }], chair: { ...seat('chair-x'), secrets: {} } });
  expect(again.status, JSON.stringify(again.json)).toBe(200);

  // The jury judges: judge-c disagrees, so the chair is asked; each seat uses its own key.
  v.verdicts['judge-c'] = 'fail';
  const cal = await own.post(`${url}/calibrate`, { set: [{ kind: 'semantic', user: 'How much leave?', reply: 'You get 20 days.', expected: '25 days', label: 'fail' }] });
  expect(cal.status, JSON.stringify(cal.json)).toBe(200);
  expect(cal.json.setups).toEqual(['rules only (no AI)', 'single judge', 'jury of 3 (majority)', 'jury of 3 + chair']);
  await expect.poll(async () => (await own.get(url)).json.calibration?.runs?.length, { timeout: 15_000 }).toBe(4);
  view = (await own.get(url)).json;
  const runs = view.calibration.runs as Array<{ setup: string; agreement: number; calls: number }>;
  expect(runs.find((r) => r.setup === 'single judge')).toMatchObject({ agreement: 0, calls: 1 }); // the studio model passed it
  expect(runs.find((r) => r.setup === 'jury of 3 + chair')).toMatchObject({ agreement: 1, calls: 4 }); // chair ruled fail
  expect(v.seen.find((s) => s.model === 'judge-b')?.auth).toBe('Bearer sk-judge-b-secret-9876');
  expect(v.seen.find((s) => s.model === 'chair-x')?.system).toMatch(/chair of a panel/);
  expect(v.seen.some((s) => s.model === 'chair-x' && /judge-b|judge-c/.test(s.system))).toBe(false);
  expect((await own.post(`${url}/calibrate`, { set: [{ kind: 'nope' }] })).status).toBe(400);
  expect((await vic.get(`${url}/labelled-set`)).json).toHaveLength(100);

  // Back to one judge.
  expect((await own.put(url, { mode: 'single' })).json.effective.judge).toBe('ai:studio-model');
});

test('CI uploads keep the jury\'s votes and the needs-review flag', async () => {
  const { ws, admin } = await boot('upload', { ai: new FakeAi() });
  const check = { kind: 'semantic', label: 'Means the same', ok: false, score: 0.4, judgedBy: 'jury:a,b+chair:c', needsReview: true, juryOutcome: 'review',
    votes: [{ judge: 'a', verdict: 'pass', score: 0.9, reasoning: 'fine' }, { judge: 'b', verdict: 'fail', score: 0.2, reasoning: 'number wrong' }, { judge: 'evil', verdict: 'maybe', score: 7, reasoning: 'x'.repeat(5000) }],
    chair: { judge: 'c', verdict: 'pass', score: 0.8, confidence: 0.4, reasoning: 'unsure' } };
  const body = { suite: { name: 'HR', cases: [{ id: 'c1', name: 'leave', turns: [{ user: 'q', checks: [{ kind: 'semantic' }] }] }] },
    result: { targetName: 't', targetKind: 'openai', judge: 'jury:a,b+chair:c', cases: [{ caseId: 'c1', name: 'leave', outcome: 'failed', attempts: [{ passed: false, durationMs: 5, turns: [{ user: 'q', reply: { text: 'a' }, checks: [check] }] }] }] } };
  const up = await admin.post(`/api/workspaces/${ws}/agent-runs`, body);
  expect(up.status, JSON.stringify(up.json)).toBe(200);
  const run = (await admin.get(`/api/workspaces/${ws}/agent-runs/${up.json.id}`)).json;
  const k = run.cases[0].attempts[0].turns[0].checks[0];
  expect(k).toMatchObject({ needsReview: true, juryOutcome: 'review', chair: { judge: 'c', confidence: 0.4 } });
  expect(k.votes[2]).toMatchObject({ verdict: 'fail', score: 0 });
  expect(k.votes[2].reasoning.length).toBeLessThanOrEqual(400);
  expect(run.summary.jury).toMatchObject({ checks: 1, needsReview: 1, escalated: 1 });
});
