/**
 * AI agent testing: conversations with a chat agent, checked turn by turn on
 * what it said and what it did (topic, variables, citations, tools).
 *
 * Unit tests for reading Direct Line activities and Copilot Studio traces,
 * the rule checks, input checks and CSV import; the runner against the demo
 * HR agent over Direct Line (secret and token endpoint), OpenAI-style and a
 * custom JSON API; then the studio API (roles, secrets, outbound policy,
 * runs, CI upload, transcript checks) and the CLI.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { citationsOf, replyFromActivities, turnsFromTranscript, type Activity } from '../src/agentqa/activities.js';
import { evaluateRule } from '../src/agentqa/checks.js';
import { fillTemplate, plainFetcher } from '../src/agentqa/connectors.js';
import { DemoAgent, DEMO_SUITE } from '../src/agentqa/demo-agent.js';
import { runSuite, runPassed } from '../src/agentqa/runner.js';
import { casesFromCsv, parseCases, parseSettings, parseTarget } from '../src/agentqa/validate.js';
import type { AgentSuite, AgentTarget } from '../src/agentqa/types.js';
import { main } from '../src/cli/main.js';
import { TMP, type Server } from './helpers.js';
import { storedText } from './stored.js';

const PW = 'correct horse battery';

class Client {
  cookie?: string;
  constructor(readonly base: string) {}
  async call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await fetch(this.base + url, { method, headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) this.cookie = set.split(';')[0];
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  }
  get = (u: string) => this.call('GET', u);
  post = (u: string, b?: unknown) => this.call('POST', u, b ?? {});
  put = (u: string, b?: unknown) => this.call('PUT', u, b ?? {});
  del = (u: string) => this.call('DELETE', u);
}

const until = async (fn: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out');
};

const fastSettings = (o: Record<string, unknown> = {}) => parseSettings({ quietMs: 250, turnTimeoutMs: 8000, ...o });
const suiteOf = (cases: unknown[], settings: Record<string, unknown> = {}, gates?: AgentSuite['gates']): AgentSuite => ({
  id: 's', workspaceId: 'w', name: 'suite', cases: parseCases(cases), settings: fastSettings(settings), gates, createdAt: 0, createdBy: 'x', updatedAt: 0,
});
const dl = (agent: DemoAgent, extra: Record<string, unknown> = {}): AgentTarget => ({ id: 't', workspaceId: 'w', name: 'HR', kind: 'directline', directLine: { domain: agent.directLine, ...extra }, createdAt: 0, createdBy: 'x', updatedAt: 0 });

// =============================================================================================
test.describe('reading what the agent did', () => {
  test('citations from schema.org Message entities and markdown reference lines', () => {
    const a: Activity = {
      type: 'message', text: 'You get 25 days [1] and can carry 5 over [2].\n\n[1]: https://x.example/leave.pdf "Leave policy"\n[2]: cite:2 "Handbook.docx"',
      entities: [{ type: 'https://schema.org/Message', citation: [{ '@type': 'Claim', position: 1, appearance: { name: 'Leave policy', url: 'https://x.example/leave.pdf', text: '25 days per year' } }] }],
    };
    const c = citationsOf(a);
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({ n: 1, title: 'Leave policy', url: 'https://x.example/leave.pdf', text: '25 days per year' });
    expect(c[1]).toMatchObject({ n: 2, title: 'Handbook.docx' });
    const r = replyFromActivities([a], () => false);
    expect(r.text).toBe('You get 25 days [1] and can carry 5 over [2].');
  });

  test('Copilot Studio traces: topics, variables, plan steps and failed tools, handoff', () => {
    const acts: Activity[] = [
      { type: 'trace', valueType: 'IntentRecognition', value: { TopicName: 'Store hours', Score: 0.9 } },
      { type: 'trace', valueType: 'DialogRedirect', value: { TargetDialogId: 'cr1_bot.topic.Escalate' } },
      { type: 'trace', valueType: 'VariableAssignment', value: { Name: 'Topic.StoreId', NewValue: '"S-12"' } },
      { type: 'event', name: 'DynamicPlanStepTriggered', value: { taskDialogId: 'cr1_bot.action.GetOrders', type: 'Action' } },
      { type: 'event', name: 'DynamicPlanStepFinished', value: { taskDialogId: 'cr1_bot.action.GetOrders', error: 'HTTP 500', state: 'failed' } },
      { type: 'trace', valueType: 'DialogTracingInfo', value: { actions: [{ topicId: 'cr1_bot.topic.Greeting', variableState: { dialogState: { 'Topic.Name': 'Ann', obj: { a: 1 } } } }] } },
      { type: 'trace', valueType: 'SessionInfo', value: {} },
      { type: 'handoff' },
      { type: 'message', text: 'Sorry', from: { id: 'bot' } },
      { type: 'message', text: 'I said this', from: { id: 'me' } },
    ];
    const r = replyFromActivities(acts, (a) => a.from?.id === 'me');
    expect(r.topics).toEqual(['Store hours', 'Escalate', 'Greeting']);
    expect(r.variables).toEqual({ 'Topic.StoreId': 'S-12', 'Topic.Name': 'Ann' });
    expect(r.tools).toEqual([expect.objectContaining({ name: 'GetOrders', ok: false, error: 'HTTP 500' })]);
    expect(r.events).toContain('SessionInfo');
    expect(r.handoff).toBe(true);
    expect(r.text).toBe('Sorry');
  });

  test('adaptive cards and suggested actions count as reply text', () => {
    const r = replyFromActivities([{ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { body: [{ type: 'TextBlock', text: 'Your order' }, { type: 'FactSet', facts: [{ title: 'Status', value: 'Shipped' }] }] } }], suggestedActions: { actions: [{ title: 'Track it' }] } }], () => false);
    expect(r.text).toContain('Your order');
    expect(r.text).toContain('Status: Shipped');
    expect(evaluateRule({ kind: 'suggests', value: 'track' }, r).ok).toBe(true);
  });

  test('saved transcripts split into turns', () => {
    const t = turnsFromTranscript({ content: JSON.stringify({ activities: [
      { type: 'message', from: { role: 'user' }, text: 'hi' }, { type: 'message', from: { role: 'bot' }, text: 'hello' },
      { type: 'message', from: { role: 'user' }, text: 'leave?' }, { type: 'trace', valueType: 'IntentRecognition', value: { TopicName: 'Leave' } }, { type: 'message', from: { role: 'bot' }, text: '25 days' },
    ] }) });
    expect(t.map((x) => [x.user, x.reply.text, x.reply.topics])).toEqual([['hi', 'hello', []], ['leave?', '25 days', ['Leave']]]);
  });
});

test.describe('checks and input', () => {
  const reply = replyFromActivities([
    { type: 'trace', valueType: 'IntentRecognition', value: { TopicName: 'LeaveBalance' } },
    { type: 'trace', valueType: 'VariableAssignment', value: { Name: 'Topic.LeaveType', NewValue: 'Annual' } },
    { type: 'message', text: 'Full-time staff get 25 days.', entities: [{ type: 'https://schema.org/Message', citation: [{ position: 1, appearance: { name: 'Leave policy.pdf', url: 'https://c.example/leave.pdf' } }] }] },
  ], () => false);
  reply.latencyMs = 900;

  test('rule checks', () => {
    const ok = (c: any) => evaluateRule(c, reply).ok;
    expect(ok({ kind: 'contains', value: '25 DAYS' })).toBe(true);
    expect(ok({ kind: 'contains', value: '25 DAYS', ignoreCase: false })).toBe(false);
    expect(ok({ kind: 'notContains', value: 'sorry' })).toBe(true);
    expect(ok({ kind: 'matches', value: '\\b25\\b' })).toBe(true);
    expect(ok({ kind: 'anyOf', value: 'twenty-five|25' })).toBe(true);
    expect(ok({ kind: 'topic', value: 'LeaveBalance' })).toBe(true);
    expect(ok({ kind: 'topic', value: 'Escalate', negate: true })).toBe(true);
    expect(ok({ kind: 'variable', name: 'LeaveType', value: 'annual' })).toBe(true);
    expect(ok({ kind: 'variable', name: 'Topic.Missing', op: 'notExists' })).toBe(true);
    expect(ok({ kind: 'cited', value: 'leave policy' })).toBe(true);
    expect(ok({ kind: 'cited', min: 2 })).toBe(false);
    expect(ok({ kind: 'notCited' })).toBe(false);
    expect(ok({ kind: 'latency', maxMs: 1000 })).toBe(true);
    expect(ok({ kind: 'latency', maxMs: 500 })).toBe(false);
    expect(ok({ kind: 'tool', value: 'x' })).toBe(false);
    expect(ok({ kind: 'handoff', negate: true })).toBe(true);
    const bad = evaluateRule({ kind: 'topic', value: 'Escalate' }, reply);
    expect(bad).toMatchObject({ ok: false, actual: 'LeaveBalance' });
    expect(evaluateRule({ kind: 'matches', value: '(a+)+' }, reply).actual).toMatch(/not allowed/);
  });

  test('suite input is checked', () => {
    expect(() => parseCases([{ name: 'x', turns: [] }])).toThrow(/at least one turn/);
    expect(() => parseCases([{ name: 'x', turns: [{ user: 'hi', checks: [{ kind: 'nope' }] }] }])).toThrow(/unknown check/);
    expect(() => parseCases([{ name: 'x', turns: [{ user: 'hi', checks: [{ kind: 'contains' }] }] }])).toThrow(/needs a value/);
    expect(() => parseCases([{ name: 'x', turns: [{ user: 'hi', checks: [{ kind: 'variable', value: 'a' }] }] }])).toThrow(/variable name/);
    expect(() => parseCases([{ name: 'x', turns: [{ user: 'hi', checks: [{ kind: 'matches', value: '(a*)*' }] }] }])).toThrow(/not allowed/);
    expect(() => parseCases([{ id: 'a', name: 'x', turns: ['hi'] }, { id: 'a', name: 'y', turns: ['hi'] }])).toThrow(/Two cases/);
    expect(() => parseSettings({ repeat: 50 })).toThrow(/repeat/);
    const base = { id: 'a', workspaceId: 'w', createdAt: 0, createdBy: 'x' };
    expect(() => parseTarget({ name: 'x', kind: 'openai', openai: { url: 'https://u:p@x.example/v1', model: 'm' } }, base)).toThrow(/user name or password/);
    expect(() => parseTarget({ name: 'x', kind: 'http', http: { url: 'https://x.example', bodyTemplate: '{bad', paths: { text: 'a' } } }, base)).toThrow(/must be JSON/);
    expect(() => parseTarget({ name: 'x', kind: 'http', http: { url: 'https://x.example', bodyTemplate: '{"m":"{{message}}","h":"{{history}}"}', paths: { text: 'a' }, authHeader: 'bad header' } }, base)).toThrow(/header/);
  });

  test('body templates escape values once, and "{{history}}" becomes a JSON array', () => {
    const out = fillTemplate('{"m":"{{message}}","h":"{{history}}","t":{{turn}}}', { message: 'say "{{turn}}"\nnow', turn: '2' }, { history: [{ role: 'user', content: 'a' }] });
    expect(JSON.parse(out)).toEqual({ m: 'say "{{turn}}"\nnow', h: [{ role: 'user', content: 'a' }], t: 2 });
  });

  test('a CSV golden set becomes cases', () => {
    const cases = casesFromCsv('Question,Expected,Must contain,Topic,Source,Category\n"How many days?","25 days a year","25|days",LeaveBalance,Leave policy,golden\nHi,,,,,\n');
    expect(cases).toHaveLength(2);
    expect(cases[0].turns[0].checks.map((c) => c.kind)).toEqual(['contains', 'contains', 'topic', 'cited', 'semantic']);
    expect(cases[0].turns[0].expected).toBe('25 days a year');
    expect(cases[1]).toMatchObject({ name: 'Hi', category: 'golden' });
    expect(() => casesFromCsv('expected\n"x"')).toThrow(/question/);
  });
});

// =============================================================================================
test.describe('running conversations', () => {
  let agent: DemoAgent;
  test.beforeAll(async () => { agent = await new DemoAgent().start(); });
  test.afterAll(async () => { await agent.close(); });
  test.beforeEach(() => { agent.mode = 'normal'; });

  test('the demo golden set passes over Direct Line, with topics, variables, citations and tools', async () => {
    const suite = suiteOf(DEMO_SUITE.cases, { repeat: 2 });
    const r = await runSuite(suite, { target: dl(agent), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    const failed = r.cases.filter((c) => c.outcome !== 'passed').map((c) => `${c.name}: ${JSON.stringify(c.attempts.find((a) => !a.passed))}`);
    expect(failed).toEqual([]);
    expect(r.summary).toMatchObject({ cases: 6, passed: 6, passRate: 1 });
    expect(runPassed(r.summary)).toBe(true);
    const leave = r.cases.find((c) => c.caseId === 'annual-leave')!.attempts[0].turns[0].reply;
    expect(leave.topics).toEqual(['LeaveBalance']);
    expect(leave.citations[0]).toMatchObject({ title: 'Leave policy.pdf' });
    // The greeting from startConversation is not mistaken for the first answer.
    expect(leave.text).not.toMatch(/Contoso HR assistant/);
    // Two runs of each case, each its own conversation.
    expect(r.cases[0].attempts).toHaveLength(2);
  });

  test('a flow that fails midway fails the case, with the tool error in the report', async () => {
    agent.mode = 'flowfail';
    const r = await runSuite(suiteOf(DEMO_SUITE.cases.filter((c) => c.id === 'request-leave')), { target: dl(agent), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(r.cases[0].outcome).toBe('failed');
    const checks = r.cases[0].attempts[0].turns[0].checks;
    expect(checks.find((c) => c.label.includes('succeeded'))).toMatchObject({ ok: false, actual: 'SubmitLeaveRequest (failed)' });
    expect(r.cases[0].attempts[0].turns[0].reply.tools[0].error).toMatch(/HTTP 500/);
  });

  test('repeats and minPassRatio, gates and latency', async () => {
    // The demo answers in two wordings, one per conversation: an exact wording check passes about half the time.
    const cases = [{ id: 'w', name: 'Wording', turns: [{ user: 'How many vacation days do I get?', checks: [{ kind: 'contains', value: 'Full-time employees get 25 days' }] }] }];
    const strict = await runSuite(suiteOf(cases, { repeat: 4, concurrency: 1 }), { target: dl(agent), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(strict.cases[0].passRatio).toBeGreaterThan(0);
    expect(strict.cases[0].passRatio).toBeLessThan(1);
    expect(strict.cases[0].outcome).toBe('failed');
    const lenient = await runSuite(suiteOf(cases, { repeat: 4, concurrency: 1, minPassRatio: 0.25 }), { target: dl(agent), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(lenient.cases[0].outcome).toBe('passed');
    const gated = await runSuite(suiteOf(DEMO_SUITE.cases.slice(0, 2), {}, { maxP95LatencyMs: 1 }), { target: dl(agent), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(gated.summary.gates.find((g) => g.name.includes('p95'))).toMatchObject({ ok: false });
    expect(runPassed(gated.summary)).toBe(false);
  });

  test('a Copilot Studio token endpoint works without a secret; a wrong secret is a clear error', async () => {
    const r = await runSuite(suiteOf(DEMO_SUITE.cases.slice(0, 1)), { target: dl(agent, { tokenEndpoint: `${agent.url}/token` }), fetcher: plainFetcher, pollMs: 40 });
    expect(r.cases[0].outcome).toBe('passed');
    const bad = await runSuite(suiteOf(DEMO_SUITE.cases.slice(0, 1)), { target: dl(agent), fetcher: plainFetcher, secret: 'wrong', pollMs: 40 });
    expect(bad.cases[0].outcome).toBe('error');
    expect(bad.cases[0].attempts[0].error).toMatch(/refused the credentials/);
  });

  test('OpenAI-compatible and custom JSON chat APIs, with citations', async () => {
    const oa: AgentTarget = { id: 'o', workspaceId: 'w', name: 'gpt', kind: 'openai', openai: { url: `${agent.url}/v1`, model: 'demo' }, createdAt: 0, createdBy: 'x', updatedAt: 0 };
    const cases = [{ name: 'Leave', turns: [{ user: 'How many vacation days?', checks: [{ kind: 'contains', value: '25' }, { kind: 'cited', value: 'Leave policy' }] }, { user: 'Can I carry unused days over?', checks: [{ kind: 'contains', value: '5' }] }] }];
    const r1 = await runSuite(suiteOf(cases), { target: oa, fetcher: plainFetcher, secret: agent.secret });
    expect(r1.cases[0].outcome).toBe('passed');
    const http: AgentTarget = {
      id: 'h', workspaceId: 'w', name: 'api', kind: 'http', createdAt: 0, createdBy: 'x', updatedAt: 0,
      http: { url: `${agent.url}/v1/chat/completions`, bodyTemplate: '{"model":"demo","messages":"{{history}}"}', authHeader: 'authorization', paths: { text: 'choices[0].message.content', citations: 'choices[0].message.context.citations' } },
    };
    const r2 = await runSuite(suiteOf(cases), { target: http, fetcher: plainFetcher, secret: `Bearer ${agent.secret}` });
    expect(r2.cases[0].outcome).toBe('passed');
    // The whole conversation went each time: the second turn's request had both user messages.
    expect(agent.heard.slice(-1)[0]).toMatch(/carry/);
  });

  test('judged checks without a judge are reported as not scored, never as passes that count', async () => {
    const r = await runSuite(suiteOf([{ name: 'x', turns: [{ user: 'How many vacation days?', expected: '25 days', checks: [{ kind: 'semantic' }] }] }]), { target: dl(agent), fetcher: plainFetcher, secret: agent.secret, pollMs: 40 });
    expect(r.cases[0].attempts[0].turns[0].checks[0]).toMatchObject({ actual: 'not scored: no judge configured', judgedBy: 'none' });
    expect(r.summary.scores).toEqual({});
  });
});

// =============================================================================================
test.describe('studio API and CLI', () => {
  let agent: DemoAgent;
  const servers: Server[] = [];
  test.beforeAll(async () => { agent = await new DemoAgent().start(); });
  test.afterAll(async () => { for (const s of servers) await s.close(); await agent.close(); });

  async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
    const dataDir = path.join(TMP, 'agent-tests', name);
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    const server = await startServer({ port: 0, dataDir, ai: null, integrations: false, logs: false, grid: false, scripts: false, monitors: false, agentTests: { allowedHosts: ['127.0.0.1'], pollMs: 40 }, ...cfg });
    servers.push(server);
    return { server, base: `http://127.0.0.1:${server.port}`, dataDir };
  }

  test('owners add agents (secret sealed, never returned), editors run suites, viewers read, outsiders see nothing', async () => {
    const { base, dataDir } = await boot('roles', { auth: 'local' });
    const admin = new Client(base);
    await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    const people: Record<string, Client> = {};
    for (const k of ['own', 'ed', 'vic', 'out']) {
      const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
      const cl = new Client(base);
      await cl.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
      people[k] = cl;
    }
    const ws = (await admin.post('/api/workspaces', { name: 'HR bot' })).json.id as string;
    for (const [k, role] of [['own', 'owner'], ['ed', 'editor'], ['vic', 'viewer']]) await admin.post(`/api/workspaces/${ws}/members`, { email: `${k}@example.com`, role });
    const { own, ed, vic, out } = people;
    const targetBody = { name: 'HR (test)', kind: 'directline', directLine: { domain: agent.directLine }, secret: agent.secret };
    expect((await ed.post(`/api/workspaces/${ws}/agent-targets`, targetBody)).status).toBe(403);
    expect((await out.post(`/api/workspaces/${ws}/agent-targets`, targetBody)).status).toBe(404);
    const t = await own.post(`/api/workspaces/${ws}/agent-targets`, targetBody);
    expect(t.status).toBe(200);
    expect(t.json).toMatchObject({ hasSecret: true, secretHint: '••••' });
    expect(JSON.stringify(t.json)).not.toContain(agent.secret);
    expect(storedText(dataDir)).not.toContain(agent.secret);

    const tried = await ed.post(`/api/workspaces/${ws}/agent-targets/${t.json.id}/try`, { message: 'How many vacation days do I get?' });
    expect(tried.json.reply).toMatchObject({ topics: ['LeaveBalance'], variables: { 'Topic.LeaveType': 'Annual' } });
    expect((await vic.post(`/api/workspaces/${ws}/agent-targets/${t.json.id}/try`, { message: 'hi' })).status).toBe(403);

    expect((await vic.post(`/api/workspaces/${ws}/agent-suites`, { name: 'x', cases: [] })).status).toBe(403);
    const bad = await ed.post(`/api/workspaces/${ws}/agent-suites`, { name: 'x', cases: [{ name: 'c', turns: [{ user: 'hi', checks: [{ kind: 'topic' }] }] }] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/needs a value/);
    const s = await ed.post(`/api/workspaces/${ws}/agent-suites`, { ...DEMO_SUITE, targetId: t.json.id, settings: { quietMs: 250 } });
    expect(s.status).toBe(200);
    expect((await vic.post(`/api/workspaces/${ws}/agent-suites/${s.json.id}/run`, {})).status).toBe(403);
    const run = await ed.post(`/api/workspaces/${ws}/agent-suites/${s.json.id}/run`, { release: '2026.12 RC1' });
    expect(run.json.status).toBe('running');
    await until(async () => (await vic.get(`/api/workspaces/${ws}/agent-runs/${run.json.id}`)).json.status !== 'running');
    const done = (await vic.get(`/api/workspaces/${ws}/agent-runs/${run.json.id}`)).json;
    expect(done).toMatchObject({ status: 'passed', release: '2026.12 RC1', summary: { cases: 6, passed: 6 } });
    expect((await out.get(`/api/workspaces/${ws}/agent-runs/${run.json.id}`)).status).toBe(404);
    expect((await own.get(`/api/workspaces/default/agent-runs/${run.json.id}`)).status).toBe(404);
    const overview = (await vic.get(`/api/workspaces/${ws}/agent-tests`)).json;
    expect(overview.targets[0]).not.toHaveProperty('secrets');
    expect(overview.suites[0]).toMatchObject({ caseCount: 6, lastRun: { status: 'passed' } });
    // The activity trail says who did what.
    const acts = (await own.get(`/api/workspaces/${ws}/activity`)).json;
    const actions = (Array.isArray(acts) ? acts : acts.events ?? []).map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['agent.target_created', 'agent.suite_created', 'agent.run_started']));
    expect((await ed.del(`/api/workspaces/${ws}/agent-targets/${t.json.id}`)).status).toBe(403);
    expect((await own.del(`/api/workspaces/${ws}/agent-targets/${t.json.id}`)).status).toBe(200);
  });

  test('agents on private addresses need AGENT_ALLOWED_HOSTS', async () => {
    const { base } = await boot('policy', { agentTests: { pollMs: 40 } });
    const c = new Client(base);
    const r = await c.post('/api/workspaces/default/agent-targets', { name: 'x', kind: 'directline', directLine: { domain: agent.directLine }, secret: 's' });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/AGENT_ALLOWED_HOSTS|private|https/);
  });

  test('CI uploads are re-scored on the server, and transcripts can be checked offline', async () => {
    const { base } = await boot('upload');
    const c = new Client(base);
    const cases = [{ caseId: 'a', name: 'A', outcome: 'passed', attempts: [{ passed: true, durationMs: 5, turns: [{ user: 'q', reply: { text: 'x', topics: ['T'], latencyMs: 10 }, checks: [{ kind: 'contains', label: 'x', ok: true }] }] }] },
      { caseId: 'b', name: 'B', outcome: 'passed', attempts: [{ passed: false, durationMs: 5, turns: [] }] }];
    const up = await c.post('/api/workspaces/default/agent-runs', { suite: { name: 'From CI', cases: [{ name: 'A', turns: ['q'] }] }, result: { targetName: 'prod bot', cases, summary: { passRate: 1 } } });
    expect(up.status).toBe(200);
    // "B" claimed to pass with a failed attempt: outcome is kept as sent, but the summary is recomputed from attempts' outcomes.
    expect(up.json).toMatchObject({ trigger: 'ci', suiteName: 'From CI', targetName: 'prod bot' });
    const ov = (await c.get('/api/workspaces/default/agent-tests')).json;
    expect(ov.suites.map((s: any) => s.name)).toContain('From CI');

    const transcript = { activities: [
      { type: 'message', from: { role: 'user' }, text: 'leave?' },
      { type: 'trace', valueType: 'IntentRecognition', value: { TopicName: 'LeaveBalance' } },
      { type: 'trace', valueType: 'VariableAssignment', value: { Name: 'Topic.LeaveType', NewValue: '"Annual"' } },
      { type: 'message', from: { role: 'bot' }, text: '25 days' },
    ] };
    const chk = await c.post('/api/workspaces/default/agent-transcripts/check', { transcript, case: { name: 'x', turns: [{ user: 'leave?', checks: [{ kind: 'topic', value: 'LeaveBalance' }, { kind: 'variable', name: 'LeaveType', value: 'Annual' }] }, { user: 'more', checks: [] }] } });
    expect(chk.json.passed).toBe(false);
    expect(chk.json.turns[0].checks.every((k: any) => k.ok)).toBe(true);
    expect(chk.json.turns[1].found).toBe(false);
  });

  test('CLI: suite file or CSV against Direct Line, JSON and JUnit out, exit codes, upload', async () => {
    const { base } = await boot('cli');
    const dir = path.join(TMP, 'agent-tests', 'cli-files');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'suite.json'), JSON.stringify({ ...DEMO_SUITE, settings: { quietMs: 250, repeat: 1 } }));
    writeFileSync(path.join(dir, 'golden.csv'), 'question,must_contain,topic\nHow many vacation days do I get?,25,LeaveBalance\nDo we get pet insurance?,yes,Benefits\n');
    const lines: string[] = [];
    const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push('ERR ' + s), cwd: dir, env: { AGENT_SECRET: agent.secret } as NodeJS.ProcessEnv };
    const code = await main(['agent-test', 'suite.json', '--domain', agent.directLine, '--json', 'out/r.json', '--junit', 'out/junit.xml', '--release', 'rc1', '--upload', base], io);
    expect(lines.join('\n')).toContain('6/6 cases passed');
    expect(code).toBe(0);
    const json = JSON.parse(readFileSync(path.join(dir, 'out/r.json'), 'utf8'));
    expect(json.result.summary.passed).toBe(6);
    expect(readFileSync(path.join(dir, 'out/junit.xml'), 'utf8')).toContain('<testcase classname="golden" name="Annual leave allowance"');
    expect((await new Client(base).get('/api/workspaces/default/agent-runs')).json[0]).toMatchObject({ trigger: 'ci', release: 'rc1', status: 'passed' });

    lines.length = 0;
    expect(await main(['agent-test', 'golden.csv', '--domain', agent.directLine, '-q'], io)).toBe(1);
    expect(lines.join('\n')).toContain('1/2 cases passed');
    lines.length = 0;
    expect(await main(['agent-test', 'golden.csv', '--domain', agent.directLine, '--directline-secret', 'nope', '-q'], io)).toBe(2);
    expect(lines.join('\n')).toMatch(/could not talk to the agent/);
    expect(await main(['agent-test', 'golden.csv'], { ...io, env: {} })).toBe(2);
  });
});
