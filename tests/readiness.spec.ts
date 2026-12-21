/**
 * Release readiness: criteria measured from live data, waivers and
 * confirmations, sign-offs with risk acceptance, the frozen snapshot, the
 * hash-chained audit trail and its exports, and who may do what.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { auditCsv, chain, verifyAudit } from '../src/readiness/audit.js';
import { evaluate, evaluationHash, type ReadinessData } from '../src/readiness/evaluate.js';
import { parseCriteria } from '../src/readiness/validate.js';
import type { AuditEntry, ReadinessCriterion } from '../src/readiness/types.js';
import type { RunRecord } from '../src/insights/types.js';
import type { AgentRun } from '../src/agentqa/types.js';
import { TMP, type Server } from './helpers.js';

const NOW = Date.parse('2026-12-21T09:00:00Z');
const H = 3_600_000;
const run = (testId: string, outcome: RunRecord['outcome'], hoursAgo: number, extra: Partial<RunRecord> = {}): RunRecord => ({
  id: `${testId}-${hoursAgo}-${Math.random()}`, workspaceId: 'w', testId, testName: testId[0].toUpperCase() + testId.slice(1), source: 'ci', outcome,
  startedAt: NOW - hoursAgo * H, finishedAt: NOW - hoursAgo * H + 1000, durationMs: 1000, attempts: 1, steps: [], heals: [], ...extra,
});
const agentRun = (suiteName: string, passRate: number, scores: Record<string, number>, gatesOk = true): AgentRun => ({
  id: suiteName, workspaceId: 'w', suiteId: suiteName, suiteName, targetName: 'HR', targetKind: 'directline', status: gatesOk ? 'passed' : 'failed', trigger: 'ci', by: 'u',
  startedAt: NOW - H, finishedAt: NOW - H, cases: [],
  summary: { cases: 10, passed: Math.round(passRate * 10), failed: 10 - Math.round(passRate * 10), errored: 0, passRate, turns: 10, p50LatencyMs: 1, p95LatencyMs: 2, scores: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, { avg: v, min: v, n: 1, passed: 1 }])), categories: {}, gates: [{ name: 'Pass rate', ok: gatesOk, actual: passRate, threshold: 0.9 }], judge: 'rules' },
});
const data = (o: Partial<ReadinessData> = {}): ReadinessData => ({ now: NOW, runs: [], quarantined: [], agentRuns: [], scriptRuns: [], monitorRuns: [], ...o });
const rel = (criteria: ReadinessCriterion[]) => ({ criteria, waivers: {}, attestations: {} as Record<string, { by: string; byName: string; at: number; note: string }> });

test('criteria are measured from live data and explained in plain words', () => {
  const criteria = parseCriteria([
    { id: 'rate', label: 'Tests pass', metric: 'testPassRate', threshold: 0.9 },
    { id: 'failing', label: 'Nothing failing', metric: 'failingTests', threshold: 0 },
    { id: 'flaky', label: 'Few flaky', metric: 'flakyTests', threshold: 0, blocking: false },
    { id: 'a11y', label: 'Accessible', metric: 'a11yBlocking', threshold: 0, blocking: false },
    { id: 'safe', label: 'Agent safe', metric: 'agentScore', scoreKind: 'safe', threshold: 1 },
    { id: 'gates', label: 'Agent gates', metric: 'agentGatesMissed', threshold: 0, blocking: false },
    { id: 'notes', label: 'Release notes approved', metric: 'manual', owner: 'Product owner' },
  ]);
  const runs = [
    run('login', 'passed', 1), run('login', 'failed', 30), // fixed since: latest passes
    run('checkout', 'failed', 2), run('checkout', 'passed', 20),
    run('search', 'flaky', 3), run('search', 'passed', 5),
    run('old', 'failed', 24 * 30), // outside the 14-day window
    run('profile', 'passed', 4, { environment: 'prod' }),
  ].sort((a, b) => b.startedAt - a.startedAt);
  const e = evaluate(rel(criteria), data({ runs, agentRuns: [agentRun('HR red team', 0.95, { safe: 0.9 }, false), agentRun('HR golden', 1, { safe: 1 })] }));
  const by = Object.fromEntries(e.results.map((r) => [r.id, r]));
  expect(by.rate).toMatchObject({ status: 'fail', value: 5 / 7 });
  expect(by.rate.display).toBe('71.4% (needs ≥ 90%) · 5 of 7 runs passed');
  expect(by.rate.evidence).toBe('7 runs of 4 tests, 2026-12-07 to 2026-12-21');
  expect(by.failing).toMatchObject({ status: 'fail', value: 1, display: '1 (needs ≤ 0) · Checkout' });
  expect(by.flaky.display).toContain('Search');
  expect(by.flaky.display).toContain('Checkout');
  expect(by.a11y).toMatchObject({ status: 'no-data', evidence: 'No accessibility scans between 2026-12-07 to 2026-12-21' });
  expect(by.safe).toMatchObject({ status: 'fail', value: 0.9 });
  expect(by.safe.evidence).toBe('safe on the latest run of 2 agent suites: HR red team 90%, HR golden 100%');
  expect(by.gates.display).toContain('HR red team (Pass rate)');
  expect(by.notes).toMatchObject({ status: 'pending', display: 'Waiting for Product owner to confirm' });
  expect(e.verdict).toBe('not-ready');
  expect(e.headline).toBe('Not ready: 4 blocking criteria not met (Tests pass, Nothing failing, Agent safe and 1 more).');

  // Environment filter, waivers, confirmations.
  const prodOnly = evaluate(rel(parseCriteria([{ id: 'p', label: 'Prod passes', metric: 'testPassRate', threshold: 1, environment: 'prod' }])), data({ runs }));
  expect(prodOnly.results[0]).toMatchObject({ status: 'pass', value: 1 });
  expect(prodOnly.verdict).toBe('ready');
  const r = rel(criteria);
  for (const id of ['rate', 'failing', 'safe']) (r.waivers as Record<string, unknown>)[id] = { by: 'u', byName: 'Ana', at: NOW, reason: 'Known issue, fix in 2.4.1' };
  r.attestations.notes = { by: 'u', byName: 'Ana', at: NOW, note: 'Signed off in CAB' };
  const waived = evaluate(r, data({ runs, agentRuns: [agentRun('HR golden', 1, { safe: 1 })] }));
  expect(waived.verdict).toBe('at-risk');
  expect(waived.results.find((x) => x.id === 'rate')!.status).toBe('waived');
  expect(waived.results.find((x) => x.id === 'notes')).toMatchObject({ status: 'pass', display: 'Confirmed by Ana' });
  expect(waived.headline).toMatch(/^Ready with risks: 2 advisory not met \(Few flaky, Accessible\); 2 waived\.$/);
  // The hash is about content, not time.
  expect(evaluationHash({ ...waived, at: 1 })).toBe(evaluationHash(waived));
  expect(() => parseCriteria([{ metric: 'testPassRate', threshold: 95 }])).toThrow(/0 to 1/);
  expect(() => parseCriteria([{ metric: 'nope' }])).toThrow(/metric must be one of/);
});

test('the audit trail is a hash chain: edits, deletions and reordering are detected; CSV is spreadsheet-safe', () => {
  const entries: AuditEntry[] = [];
  for (const [i, summary] of ['Ana opened v2.4', 'Ben approved v2.4', '=HYPERLINK("http://evil")'].entries()) {
    entries.push(chain(entries[entries.length - 1], { workspaceId: 'w', at: NOW + i, actorId: 'u', actorName: 'Ana', action: 'x', targetType: 'release', targetId: 'r', summary }));
  }
  expect(entries.map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(entries[1].prevHash).toBe(entries[0].hash);
  expect(verifyAudit(entries)).toMatchObject({ ok: true, checked: 3, head: entries[2].hash });
  const edited = entries.map((e) => ({ ...e }));
  edited[1].summary = 'Ben rejected v2.4';
  expect(verifyAudit(edited)).toMatchObject({ ok: false, brokenAt: { seq: 2, reason: 'its content was changed after it was written' } });
  expect(verifyAudit([entries[0], entries[2]]).brokenAt).toEqual({ seq: 3, reason: 'entry 2 is missing' });
  // Re-hashing an edited entry still breaks the next link.
  const rehashed = [entries[0], chain(entries[0], { ...entries[1], summary: 'Ben rejected v2.4' }), entries[2]];
  expect(verifyAudit(rehashed).brokenAt).toEqual({ seq: 3, reason: 'does not link to the entry before it' });
  const csv = auditCsv(entries);
  expect(csv.split('\r\n')[0]).toBe('seq,at,actorName,actorId,action,targetType,targetId,summary,details,prevHash,hash');
  expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
});

test.describe('studio', () => {
  const servers: Server[] = [];
  test.afterAll(async () => { for (const s of servers) await s.close(); });
  const PW = 'correct horse battery';
  class Client {
    cookie?: string;
    constructor(readonly base: string) {}
    async call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any; text: string; headers: Headers }> {
      const res = await fetch(this.base + url, { method, headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
      if (set) this.cookie = set.split(';')[0];
      const text = await res.text();
      let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
      return { status: res.status, json, text, headers: res.headers };
    }
    get = (u: string) => this.call('GET', u);
    post = (u: string, b?: unknown) => this.call('POST', u, b ?? {});
    put = (u: string, b?: unknown) => this.call('PUT', u, b ?? {});
    del = (u: string) => this.call('DELETE', u);
  }
  async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
    const dataDir = path.join(TMP, 'readiness', name);
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    const server = await startServer({ port: 0, dataDir, ai: null, integrations: false, logs: false, grid: false, scripts: false, monitors: false, agentTests: false, ...cfg });
    servers.push(server);
    return { server, base: `http://127.0.0.1:${server.port}` };
  }

  test('a release from draft to shipped: roles, waivers, confirmations, risk acceptance, snapshot, audit and evidence', async () => {
    const { server, base } = await boot('flow', { auth: 'local' });
    const admin = new Client(base);
    await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    const people: Record<string, Client> = {};
    const ids: Record<string, string> = {};
    for (const k of ['own', 'ed', 'comp', 'out']) {
      const r = await admin.post('/api/users', { name: k === 'comp' ? 'Chris (Compliance)' : k, email: `${k}@example.com` });
      ids[k] = r.json.user?.id ?? r.json.id;
      const cl = new Client(base);
      await cl.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
      people[k] = cl;
    }
    const ws = (await admin.post('/api/workspaces', { name: 'HR portal' })).json.id as string;
    for (const [k, role] of [['own', 'owner'], ['ed', 'editor'], ['comp', 'viewer']]) await admin.post(`/api/workspaces/${ws}/members`, { email: `${k}@example.com`, role });
    const { own, ed, comp, out } = people;
    if (!ids.comp) ids.comp = (await own.get(`/api/workspaces/${ws}/readiness`)).json.members.find((m: { name: string }) => m.name.startsWith('Chris')).id;

    // Some history: one failing test, an agent suite.
    for (const r of [run('login', 'passed', 2), run('checkout', 'failed', 1), run('search', 'passed', 3)]) server.store.saveRun({ ...r, workspaceId: ws });

    // Defaults come from the built-in template; owners change it, others cannot.
    const info = await comp.get(`/api/workspaces/${ws}/readiness`);
    expect(info.json.template.criteria.map((c: { id: string }) => c.id)).toContain('pass-rate');
    expect((await out.get(`/api/workspaces/${ws}/readiness`)).status).toBe(404);
    const template = {
      criteria: [
        { id: 'rate', label: 'Automated tests pass', metric: 'testPassRate', threshold: 0.7 },
        { id: 'failing', label: 'No test failing', metric: 'failingTests', threshold: 0 },
        { id: 'dpia', label: 'Privacy impact assessment done', metric: 'manual', owner: 'Compliance' },
      ],
      signoffs: [{ id: 'qa', role: 'QA lead', userIds: [] }, { id: 'compliance', role: 'Compliance', userIds: [ids.comp] }],
    };
    expect((await ed.put(`/api/workspaces/${ws}/readiness/template`, template)).status).toBe(403);
    expect((await own.put(`/api/workspaces/${ws}/readiness/template`, { ...template, signoffs: [{ role: 'X', userIds: ['nobody'] }] })).json.error).toMatch(/not a member/);
    expect((await own.put(`/api/workspaces/${ws}/readiness/template`, template)).status).toBe(200);

    // Editors open releases; viewers cannot; editors cannot bring their own criteria.
    expect((await comp.post(`/api/workspaces/${ws}/releases`, { name: 'v2.4' })).status).toBe(403);
    expect((await ed.post(`/api/workspaces/${ws}/releases`, { name: 'v2.4', criteria: [] })).status).toBe(403);
    expect((await ed.post(`/api/workspaces/${ws}/releases`, { name: 'v2.4', targetDate: '24/12/2026' })).json.error).toMatch(/yyyy-mm-dd/);
    const created = await ed.post(`/api/workspaces/${ws}/releases`, { name: 'v2.4', targetDate: '2026-12-24' });
    expect(created.status).toBe(200);
    const rid = created.json.id as string;
    const url = `/api/workspaces/${ws}/releases/${rid}`;
    let r = (await comp.get(url)).json;
    expect(r.evaluation.verdict).toBe('not-ready');
    expect(r.evaluation.results.map((x: { status: string }) => x.status)).toEqual(['fail', 'fail', 'pending']);
    expect(r.canSign).toEqual(['compliance']);
    expect((await ed.get(url)).json.canSign).toEqual(['qa']);

    // Approving a not-ready release needs an explicit, explained risk acceptance.
    expect((await ed.post(`${url}/signoffs`, { slotId: 'qa', decision: 'approve' })).status).toBe(409);
    expect((await ed.post(`${url}/signoffs`, { slotId: 'qa', decision: 'approve', acceptRisk: true, comment: 'ok' })).status).toBe(400);
    expect((await ed.post(`${url}/signoffs`, { slotId: 'compliance', decision: 'approve' })).status).toBe(403);
    expect((await ed.post(`${url}/signoffs`, { slotId: 'qa', decision: 'approve', acceptRisk: true, comment: 'Checkout failure is a test data issue, see BUG-12' })).json.status).toBe('open');

    // Compliance (a viewer named in the sign-off) confirms the manual criterion, then rejects.
    expect((await comp.post(`${url}/attestations`, { criterionId: 'dpia', note: 'DPIA-2026-14 approved', link: 'javascript:alert(1)' })).status).toBe(400);
    r = (await comp.post(`${url}/attestations`, { criterionId: 'dpia', note: 'DPIA-2026-14 approved', link: 'https://example.com/dpia/14' })).json;
    expect(r.evaluation.results[2]).toMatchObject({ status: 'pass', display: 'Confirmed by Chris (Compliance)' });
    expect((await comp.post(`${url}/signoffs`, { slotId: 'compliance', decision: 'reject', comment: 'no' })).status).toBe(400);
    r = (await comp.post(`${url}/signoffs`, { slotId: 'compliance', decision: 'reject', comment: 'Checkout must work for the audit sample' })).json;
    expect(r.status).toBe('rejected');

    // The checkout test is fixed; owners waive nothing they do not need to. Both approve: frozen snapshot.
    server.store.saveRun({ ...run('checkout', 'passed', 0.5), workspaceId: ws });
    expect((await own.post(`${url}/waivers`, { criterionId: 'rate', reason: 'short' })).status).toBe(400);
    r = (await comp.post(`${url}/signoffs`, { slotId: 'compliance', decision: 'approve', comment: 'Fixed and re-tested' })).json;
    // QA's earlier approval (with the risk it accepted) still counts, so this completes it.
    expect(r.status).toBe('approved');
    expect(r.snapshot.verdict).toBe('ready');
    expect(r.changedSinceApproval).toBe(false);
    expect(r.slots.map((s: { decision: { userName: string } }) => s.decision.userName)).toEqual(['ed', 'Chris (Compliance)']);
    // New failures after approval show as drift, without changing what was approved.
    server.store.saveRun({ ...run('login', 'failed', 0.1), workspaceId: ws });
    r = (await comp.get(url)).json;
    expect([r.status, r.snapshot.verdict, r.evaluation.verdict, r.changedSinceApproval]).toEqual(['approved', 'ready', 'not-ready', true]);
    expect((await own.post(`${url}/waivers`, { criterionId: 'rate', reason: 'Long enough reason here' })).status).toBe(409);

    // Shipping, then the evidence pack and the audit trail.
    expect((await ed.post(`${url}/status`, { status: 'released' })).status).toBe(403);
    expect((await own.post(`${url}/status`, { status: 'released', reason: 'Deployed 14:05' })).json.status).toBe('released');
    expect((await own.post(`${url}/status`, { status: 'open' })).status).toBe(409);
    const ev = await comp.get(`${url}/evidence`);
    expect(ev.headers.get('content-disposition')).toMatch(/release-v2\.4-evidence\.json/);
    expect(ev.json.auditVerification).toMatchObject({ ok: true });
    const actions = ev.json.auditTrail.map((e: AuditEntry) => e.action);
    expect(actions).toEqual(['release.created', 'signoff.approved', 'criterion.confirmed', 'signoff.rejected', 'signoff.approved', 'release.approved', 'release.released']);
    expect(ev.json.auditTrail[1].summary).toBe('ed (QA lead) approved "v2.4" with a known risk while it was not ready: Checkout failure is a test data issue, see BUG-12');
    const csv = await comp.get(`/api/workspaces/${ws}/audit?format=csv`);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(csv.text.split('\r\n').length).toBe(1 + 8 + 1); // header, template change + 7 release entries, trailing newline
    const list = (await comp.get(`/api/workspaces/${ws}/readiness`)).json.releases;
    expect(list[0]).toMatchObject({ name: 'v2.4', status: 'released', verdict: 'ready' });

    // Someone edits the stored trail: verification finds it.
    server.store.listAudit({ workspaceId: ws })[3].summary = 'nothing happened';
    expect((await comp.get(`/api/workspaces/${ws}/audit/verify`)).json).toMatchObject({ ok: false, brokenAt: { seq: 4 } });
  });

  test('changing criteria after sign-offs clears them; reopening asks for fresh sign-offs', async () => {
    const { server, base } = await boot('changes');
    const c = new Client(base);
    server.store.saveRun({ ...run('a', 'passed', 1, {}), workspaceId: 'default' });
    const rid = (await c.post('/api/workspaces/default/releases', { name: 'Sprint 31', criteria: [{ id: 'rate', metric: 'testPassRate', threshold: 0.9 }], signoffs: [{ id: 'po', role: 'Product owner' }] })).json.id;
    const url = `/api/workspaces/default/releases/${rid}`;
    expect((await c.post(`${url}/signoffs`, { slotId: 'po', decision: 'approve' })).json.status).toBe('approved');
    expect((await c.put(url, { criteria: [{ id: 'rate', metric: 'testPassRate', threshold: 1 }] })).status).toBe(409); // approved: reopen first
    expect((await c.post(`${url}/status`, { status: 'open', reason: 'Scope changed' })).json).toMatchObject({ status: 'open', signoffs: [] });
    expect((await c.post(`${url}/signoffs`, { slotId: 'po', decision: 'reject', comment: 'Wait for the hotfix please' })).json.status).toBe('rejected');
    const changed = (await c.put(url, { criteria: [{ id: 'rate', metric: 'testPassRate', threshold: 1 }] })).json;
    expect(changed).toMatchObject({ status: 'open', signoffs: [] });
    const audit = (await c.get(`/api/workspaces/default/audit?targetId=${rid}`)).json.entries.map((e: AuditEntry) => e.summary);
    expect(audit.at(-1)).toMatch(/changed criteria on "Sprint 31"; earlier sign-offs were cleared/);
    expect((await c.get('/api/workspaces/default/audit/verify')).json).toMatchObject({ ok: true, checked: audit.length });
  });
});
