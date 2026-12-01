/**
 * Alerts and integrations: Slack, Teams, Jira and signed webhooks fed by CI
 * uploads and studio runs. Covers the outbound-request guard (SSRF), escaping
 * of user content, secrets never leaving the server (API, db.json, delivery
 * log, warnings), workspace roles, real-failure vs flaky classification,
 * cool-downs, Jira issue de-duplication, retries, and the settings UI.
 *
 * Every target is a local fake server, allow-listed the way an admin would
 * allow a self-hosted Jira (INTEGRATION_ALLOWED_HOSTS).
 */
import { test, expect, type Page } from '@playwright/test';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { hostname } from 'node:os';
import { lookup } from 'node:dns/promises';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { createHttpClient, isPrivateAddress, NetworkError } from '../src/integrations/http.js';
import { branchMatches } from '../src/integrations/alerts.js';
import { redact } from '../src/integrations/format.js';
import { slackProvider } from '../src/integrations/providers/slack.js';
import { webhookSignature } from '../src/integrations/providers/webhook.js';
import type { Alert } from '../src/integrations/types.js';
import type { RunReport, TestRunResult } from '../src/ci/types.js';
import type { Execution } from '../src/model/actions.js';
import { TMP, type Server } from './helpers.js';

const PW = 'correct horse battery';
const SLACK_SECRET_PATH = '/services/T000/B000/sEcReTpAtHxyz123';

// --- a fake Slack / Teams / Jira / webhook receiver ---------------------------------------
interface Hit { method: string; path: string; headers: IncomingMessage['headers']; body: string; json?: any }
class Fake {
  hits: Hit[] = [];
  /** Per-path reply override: return [status, body] or undefined for the default. */
  reply?: (h: Hit) => [number, unknown] | undefined;
  issues = new Map<string, { status: 'open' | 'done'; comments: string[]; fields: any }>();
  private n = 0;
  server!: HttpServer;
  port = 0;
  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const h: Hit = { method: req.method!, path: req.url!, headers: req.headers, body };
        try { h.json = body ? JSON.parse(body) : undefined; } catch { /* not JSON */ }
        this.hits.push(h);
        const send = (status: number, b: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof b === 'string' ? b : JSON.stringify(b)); };
        const o = this.reply?.(h);
        if (o) return send(o[0], o[1]);
        // Jira
        let m: RegExpMatchArray | null;
        if (req.method === 'POST' && h.path === '/jira/rest/api/2/issue') {
          const key = `QA-${++this.n}`;
          this.issues.set(key, { status: 'open', comments: [], fields: h.json.fields });
          return send(201, { id: String(this.n), key });
        }
        if ((m = h.path.match(/^\/jira\/rest\/api\/2\/issue\/([^/?]+)\/comment$/))) {
          const i = this.issues.get(m[1]); if (!i) return send(404, {});
          i.comments.push(h.json.body); return send(201, { id: 'c' });
        }
        if ((m = h.path.match(/^\/jira\/rest\/api\/2\/issue\/([^/?]+)\?fields=status$/))) {
          const i = this.issues.get(m[1]); if (!i) return send(404, {});
          return send(200, { key: m[1], fields: { status: { name: i.status, statusCategory: { key: i.status === 'done' ? 'done' : 'indeterminate' } } } });
        }
        if (h.path.startsWith('/jira/rest/api/2/project/')) return send(200, { key: 'QA' });
        send(200, 'ok');
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }
  url(p: string) { return `http://127.0.0.1:${this.port}${p}`; }
  on(prefix: string) { return this.hits.filter((h) => h.path.startsWith(prefix)); }
  clear() { this.hits = []; }
  close() { return new Promise((r) => this.server.close(r)); }
}

// --- helpers --------------------------------------------------------------------------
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
  patch = <T = any>(u: string, b?: unknown) => this.call<T>('PATCH', u, b ?? {});
  del = <T = any>(u: string) => this.call<T>('DELETE', u);
}

let seq = 0;
type T = Partial<TestRunResult> & { testId: string; outcome: TestRunResult['outcome'] };
function report(tests: T[], over: Partial<RunReport> = {}): RunReport {
  const startedAt = over.startedAt ?? Date.now() - 60_000 + ++seq;
  const exec = (status: 'passed' | 'failed', failAt?: number): Execution => ({
    id: 'e' + ++seq, testId: 't', status, startedAt, finishedAt: startedAt + 1000, options: {}, logs: [],
    steps: [0, 1].map((i) => ({ actionId: `a${i}`, index: i, status: failAt === i ? 'failed' : 'passed', durationMs: 100, error: failAt === i ? 'locator resolved to 0 elements' : undefined })),
  });
  return {
    tool: 'healwright', version: 1, tenant: 'default', startedAt, finishedAt: startedAt + 5000,
    ci: { provider: 'github-actions', branch: 'main', commit: 'c0ffee' + seq, runId: String(seq), runUrl: `https://github.com/acme/shop/actions/runs/${seq}` },
    options: { workers: 1, retries: 1, aiHealing: 'suggest', failOnFlaky: false },
    totals: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, healedSteps: 0 },
    tests: tests.map((t) => ({
      name: t.testId, projectId: 'default', source: `tests/${t.testId}.json`, durationMs: 1000, stepNames: ['Open /', 'Click button "Pay"'], healedSteps: 0, healProposals: [],
      attempts: t.outcome === 'flaky' ? [exec('failed', 1), exec('passed')] : [exec(t.outcome === 'failed' ? 'failed' : 'passed', t.outcome === 'failed' ? 1 : undefined)],
      ...(t.outcome === 'failed' ? { error: 'Step 2: locator resolved to 0 elements', failedStep: 1 } : {}),
      ...t,
    })) as TestRunResult[],
    ...over,
  };
}

const servers: Server[] = [];
let fake: Fake;
test.beforeAll(async () => { fake = await new Fake().start(); });
test.afterAll(async () => { for (const s of servers) await s.close(); await fake.close(); });
test.beforeEach(() => { fake.clear(); fake.reply = undefined; });

async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'integrations-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const warnings: string[] = [];
  const server = await startServer({
    port: 0, dataDir, ai: null, rateLimit: false,
    integrations: { allowedHosts: [`127.0.0.1:${fake.port}`], retryDelaysMs: [10, 10], publicUrl: 'https://studio.example.com' },
    ...cfg,
  });
  // Capture what would go to the server log.
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.join(' ')); };
  servers.push(server);
  return { server, dataDir, base: `http://localhost:${server.port}`, warnings, restoreWarn: () => { console.warn = orig; } };
}

const until = async (fn: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};

// --- outbound guard, escaping, helpers -------------------------------------------------
test.describe('outbound requests and formatting', () => {
  test('private, loopback and reserved addresses are recognised', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  test('URLs must be https, without credentials, and public unless allow-listed', async () => {
    const http = createHttpClient();
    expect(() => http.checkUrl('http://hooks.slack.com/x')).toThrow(/must use https/);
    expect(() => http.checkUrl('https://user:pw@hooks.slack.com/x')).toThrow(/credentials/);
    expect(() => http.checkUrl('https://169.254.169.254/latest/meta-data')).toThrow(/private address/);
    expect(() => http.checkUrl('https://[::1]/x')).toThrow(/private address/);
    expect(() => http.checkUrl('https://localhost/x')).toThrow(/private address/);
    expect(() => http.checkUrl('file:///etc/passwd')).toThrow(/https/);
    expect(http.checkUrl('https://hooks.slack.com/services/x').host).toBe('hooks.slack.com');
    // A name that resolves to a private address is refused when the socket connects (DNS checked at use, not just at save).
    // The machine's own hostname resolves to a loopback/private address on practically every host.
    const own = hostname();
    const ownAddr = await lookup(own).then((a) => a.address, () => undefined);
    test.skip(!ownAddr || !isPrivateAddress(ownAddr), `${own} does not resolve to a private address here`);
    await expect(http.request(`https://${own}:9/x`)).rejects.toThrow(/resolves to a private address/);
    // The allow-listed fake server is reachable, over plain http too.
    const allowed = createHttpClient({ allowedHosts: [`127.0.0.1:${fake.port}`] });
    expect((await allowed.request(fake.url('/ping'), { method: 'POST', body: '{}' })).status).toBe(200);
    // Other ports on the same host are not.
    await expect(createHttpClient({ allowedHosts: ['127.0.0.1:1'] }).request(fake.url('/ping'))).rejects.toBeInstanceOf(NetworkError);
    // Errors name the host, never the URL path (a webhook path is a credential).
    const err = await createHttpClient({ allowedHosts: ['127.0.0.1:1'] }).request('http://127.0.0.1:1' + SLACK_SECRET_PATH).then(() => new Error('no error'), (e: Error) => e);
    expect(err.message).toContain('127.0.0.1:1');
    expect(err.message).not.toContain('sEcReT');
    // Redirects are not followed.
    fake.reply = () => [302, ''];
    expect((await allowed.request(fake.url('/redirect'))).status).toBe(302);
    expect(fake.on('/redirect')).toHaveLength(1);
  });

  test('Slack messages escape test names, so a name cannot ping @channel or forge a link', async () => {
    const alert: Alert = {
      id: 'a1', kind: 'test.failed', tenant: 'default', workspace: { id: 'w', name: 'Shop <b>' }, at: Date.now(), title: '"<!channel> <https://evil|click>" failed', source: 'ci',
      tests: [{ testId: 't', testName: '<!channel> & <https://evil|click>', outcome: 'failed', runId: 'r', source: 'ci', attempts: 1, durationMs: 1, error: '<@U123> boom' }],
      heals: [], links: {},
    };
    const http = createHttpClient({ allowedHosts: [`127.0.0.1:${fake.port}`] });
    const r = await slackProvider.send(alert, { integration: {} as never, config: {}, secrets: { webhookUrl: fake.url('/slack') } }, { http, state: { get: () => undefined, set: () => {} } });
    expect(r.ok).toBe(true);
    const body = fake.on('/slack')[0].body;
    expect(body).not.toMatch(/<!channel>|<https:\/\/evil|<@U123>/);
    expect(body).toContain('&lt;!channel&gt; &amp; &lt;https://evil|click&gt;');
  });

  test('branch patterns, redaction and webhook signatures', () => {
    expect(branchMatches([], 'x')).toBe(true);
    expect(branchMatches(['main', 'release/*'], 'release/1.2')).toBe(true);
    expect(branchMatches(['main'], 'feature/main')).toBe(false);
    expect(branchMatches(['main'], undefined)).toBe(false);
    expect(branchMatches(['a.b'], 'axb')).toBe(false);
    expect(redact(`bad token tok_abcdef123 at https://hooks.slack.com${SLACK_SECRET_PATH}`, { t: 'tok_abcdef123' })).toBe('bad token •••• at https://hooks.slack.com/••••');
    expect(webhookSignature('0123456789abcdef', '1700000000', '{"a":1}')).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});

// --- API: roles, validation, secrets ---------------------------------------------------
test.describe('integration settings', () => {
  test('owners manage, editors look, viewers and outsiders are kept out; secrets never come back', async () => {
    const { base, dataDir, restoreWarn } = await boot('roles', { auth: 'local', encryptAtRest: false });
    restoreWarn();
    const admin = new Client(base);
    expect((await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW })).status).toBe(200);
    const people: Record<string, Client> = {};
    for (const k of ['own', 'ed', 'vic', 'out']) {
      const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
      const c = new Client(base);
      expect((await c.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
      people[k] = c;
    }
    const ws = (await admin.post('/api/workspaces', { name: 'Checkout' })).json.id as string;
    await admin.post(`/api/workspaces/${ws}/members`, { email: 'own@example.com', role: 'owner' });
    await admin.post(`/api/workspaces/${ws}/members`, { email: 'ed@example.com', role: 'editor' });
    await admin.post(`/api/workspaces/${ws}/members`, { email: 'vic@example.com', role: 'viewer' });
    const { own, ed, vic, out } = people;
    const url = `/api/workspaces/${ws}/integrations`;
    const body = { kind: 'slack', name: 'QA channel', secrets: { webhookUrl: fake.url(SLACK_SECRET_PATH) } };

    expect((await ed.post(url, body)).status).toBe(403);
    expect((await vic.post(url, body)).status).toBe(403);
    expect((await out.post(url, body)).status).toBe(404);
    const created = await own.post(url, body);
    expect(created.status).toBe(200);
    const i = created.json;
    expect(i).toMatchObject({ kind: 'slack', name: 'QA channel', enabled: true, events: ['test.failed', 'test.flaky', 'heal.review'], filters: { sources: ['ci'] }, cooldownMinutes: 60 });
    expect(i.secrets).toBeUndefined();
    expect(i.secretHints.webhookUrl).toBe(`127.0.0.1:${fake.port}/…z123`);
    expect(JSON.stringify(i)).not.toContain('sEcReT');

    // Editors see the list (no secrets); viewers and outsiders do not.
    const list = await ed.get(url);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json)).not.toContain('sEcReT');
    expect((await vic.get(url)).status).toBe(403);
    expect((await out.get(url)).status).toBe(404);
    expect((await out.get(`${url}/${i.id}`)).status).toBe(404);
    expect((await ed.patch(`${url}/${i.id}`, { name: 'x' })).status).toBe(403);
    expect((await ed.post(`${url}/${i.id}/test`)).status).toBe(403);
    // An integration is only reachable through its own workspace.
    expect((await admin.get(`/api/workspaces/default/integrations/${i.id}`)).status).toBe(404);

    // Even with db.json in plaintext, the webhook URL is sealed.
    await new Promise((r) => setTimeout(r, 200));
    const db = readFileSync(path.join(dataDir, 'db.json'), 'utf8');
    expect(db).toContain('"QA channel"');
    expect(db).not.toContain('sEcReT');
    expect(db).toContain('"healwright": "enc-v1"');

    // Patching without secrets keeps them; the test message still reaches the saved URL.
    expect((await own.patch(`${url}/${i.id}`, { name: 'QA alerts', events: ['test.failed', 'ci.summary'], filters: { sources: ['ci', 'studio'], branches: ['main'] } })).status).toBe(200);
    const sent = await own.post(`${url}/${i.id}/test`);
    expect(sent.json).toMatchObject({ ok: true, test: true });
    expect(fake.on(SLACK_SECRET_PATH)).toHaveLength(1);
    expect(fake.on(SLACK_SECRET_PATH)[0].json.text).toContain('[Test]');

    // Validation
    const bad = async (b: object, msg: RegExp) => { const r = await own.post(url, b); expect(r.status, JSON.stringify(b)).toBe(400); expect(r.json.error).toMatch(msg); };
    await bad({ kind: 'carrier-pigeon' }, /Unknown integration type/);
    await bad({ kind: 'slack' }, /webhook URL is required/i);
    await bad({ kind: 'slack', secrets: { webhookUrl: 'https://example.com/hook' } }, /Slack webhook address/);
    await bad({ kind: 'slack', secrets: { webhookUrl: 'http://hooks.slack.com/services/x' } }, /https/);
    await bad({ kind: 'slack', config: { webhookUrl: 'https://hooks.slack.com/services/x' } }, /is a secret/);
    await bad({ kind: 'webhook', secrets: { url: 'https://10.0.0.5/hook' } }, /private address/);
    await bad({ kind: 'webhook', secrets: { url: 'https://169.254.169.254/latest' } }, /private address/);
    await bad({ kind: 'teams', secrets: { webhookUrl: 'https://evil.example.com/workflows' } }, /Microsoft Teams webhook/);
    await bad({ kind: 'jira', config: { baseUrl: 'https://acme.atlassian.net', projectKey: 'qa' }, secrets: { apiToken: 't' } }, /Project key/);
    await bad({ kind: 'jira', config: { baseUrl: 'https://acme.atlassian.net', projectKey: 'QA' }, secrets: { apiToken: 't' } }, /account email/);
    await bad({ kind: 'slack', secrets: { webhookUrl: 'https://hooks.slack.com/services/x' }, events: ['test.nope'] }, /Unknown event/);
    await bad({ kind: 'jira', config: { baseUrl: 'https://acme.atlassian.net', projectKey: 'QA', email: 'a@b.c' }, secrets: { apiToken: 't' }, events: ['ci.summary'] }, /does not support/);
    expect((await own.post(url, { kind: 'slack', secrets: { webhookUrl: 'https://hooks.slack.com/services/T/B/x' } })).status).toBe(200);

    // The activity trail records changes without secrets.
    const act = await own.get(`/api/workspaces/${ws}/activity`);
    const ours = act.json.filter((e: { action: string }) => e.action.startsWith('integration.'));
    expect(ours.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['integration.created', 'integration.updated', 'integration.tested']));
    expect(JSON.stringify(ours)).not.toContain('sEcReT');

    // Deleting the workspace removes its integrations.
    expect((await own.del(`${url}/${i.id}`)).status).toBe(200);
    expect((await own.get(url)).json).toHaveLength(1);
    expect((await admin.del(`/api/workspaces/${ws}`)).status).toBe(200);
    const after = await new Promise<string>((r) => setTimeout(() => r(readFileSync(path.join(dataDir, 'db.json'), 'utf8')), 200));
    expect(JSON.parse(after).integrations).toEqual({});
  });
});

// --- alerts from CI uploads -------------------------------------------------------------
test.describe('alerts', () => {
  test('Slack: one message per kind, real failures apart from flaky ones, cool-downs, recovery, branch filter', async () => {
    const { base, server, restoreWarn } = await boot('slack');
    restoreWarn();
    const c = new Client(base);
    const i = (await c.post('/api/workspaces/default/integrations', {
      kind: 'slack', secrets: { webhookUrl: fake.url('/slack') }, config: { mention: '<!subteam^S01>' },
      events: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'ci.summary'], filters: { branches: ['main', 'release/*'] },
    })).json;
    // A test with a history of flip-flopping: its failure today is flaky, not real.
    for (const o of ['passed', 'failed', 'passed'] as const) await c.post('/api/workspaces/default/runs', report([{ testId: 'wobbly', outcome: o }]));
    await server.alerts!.idle();
    fake.clear();

    const heal = { id: 'h1', actionId: 'a1', stepIndex: 1, field: 'target', source: 'ai', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Pay now' }, score: 90 }], confidence: 0.91, model: 'claude', status: 'pending' };
    const up = await c.post('/api/workspaces/default/runs', report([
      { testId: 'search', name: 'Search', outcome: 'failed' },
      { testId: 'checkout', name: 'Checkout', outcome: 'flaky' },
      { testId: 'wobbly', name: 'Wobbly', outcome: 'failed' },
      { testId: 'login', name: 'Login', outcome: 'passed', healProposals: [heal as never] },
    ]));
    expect(up.status).toBe(200);
    await server.alerts!.idle();
    const msgs = fake.on('/slack').map((h) => h.json);
    const texts = msgs.map((m) => JSON.stringify(m));
    expect(msgs).toHaveLength(4); // failed, flaky, heal.review, ci.summary (nothing recovered yet)
    const failed = texts.find((t) => t.includes(':red_circle:'))!;
    expect(failed).toContain('Search: failed at step 2');
    expect(failed).not.toContain('Checkout');
    expect(failed).not.toContain('Wobbly');
    expect(failed).toContain('<!subteam^S01>'); // the owner's mention is kept
    expect(failed).toContain('https://studio.example.com/?dashboard=default');
    expect(failed).toContain('https://github.com/acme/shop/actions/runs/');
    const flaky = texts.find((t) => t.includes(':large_yellow_circle:'))!;
    expect(flaky).toContain('Checkout: passed on attempt 2');
    expect(flaky).toMatch(/Wobbly: failed at step 2 \(Click button \\"Pay\\"\), flipped \d time\(s\)/);
    expect(texts.find((t) => t.includes(':wrench:'))).toContain("Login › Click button \\\"Pay\\\": AI locator getByRole('button', { name: 'Pay now' }) (91% confidence)");
    expect(texts.find((t) => t.includes(':bar_chart:'))).toContain('2/4 passed (1 flaky)');

    // The same failures within the cool-down are not repeated; the CI summary is.
    fake.clear();
    await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search', outcome: 'failed' }, { testId: 'checkout', name: 'Checkout', outcome: 'flaky' }]));
    await server.alerts!.idle();
    expect(fake.on('/slack').map((h) => h.json.text)).toEqual([expect.stringContaining('CI run')]);

    // Search passes again: "passing again", and its next failure is reported at once.
    fake.clear();
    await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search', outcome: 'passed' }]));
    await server.alerts!.idle();
    expect(fake.on('/slack').map((h) => h.json.text)).toEqual([expect.stringContaining('"Search" is passing again'), expect.stringContaining('CI run')]);
    expect(server.store.getAlertState(i.id, 'cd:test.failed:search')).toBeUndefined(); // the next break is reported at once
    // Failed, passed, failed again: that is flip-flopping, so it is reported as flaky now.
    fake.clear();
    await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search', outcome: 'failed' }]));
    await server.alerts!.idle();
    expect(fake.on('/slack').map((h) => h.json.text)).toEqual([expect.stringContaining('"Search" is flaky'), expect.stringContaining('CI run')]);

    // Other branches are filtered out; release/* matches.
    fake.clear();
    await c.post('/api/workspaces/default/runs', report([{ testId: 'other', outcome: 'failed' }], { ci: { provider: 'gh', branch: 'feature/x' } }));
    await server.alerts!.idle();
    expect(fake.on('/slack')).toHaveLength(0);
    await c.post('/api/workspaces/default/runs', report([{ testId: 'other', outcome: 'failed' }], { ci: { provider: 'gh', branch: 'release/2.0' } }));
    await server.alerts!.idle();
    expect(fake.on('/slack')).toHaveLength(2);

    // Turned off: nothing.
    fake.clear();
    await c.patch(`/api/workspaces/default/integrations/${i.id}`, { enabled: false });
    await c.post('/api/workspaces/default/runs', report([{ testId: 'x2', outcome: 'failed' }]));
    await server.alerts!.idle();
    expect(fake.on('/slack')).toHaveLength(0);

    // Studio runs alert only when the integration asks for them.
    await c.patch(`/api/workspaces/default/integrations/${i.id}`, { enabled: true, filters: { sources: ['ci'], branches: [] } });
    const studioRun = { id: 'ex1', workspaceId: 'default', testId: 'st', testName: 'Studio test', source: 'studio' as const, outcome: 'failed' as const, startedAt: Date.now(), finishedAt: Date.now(), durationMs: 1, attempts: 1, steps: [], heals: [] };
    server.alerts!.onRuns('default', [studioRun]);
    await server.alerts!.idle();
    expect(fake.on('/slack')).toHaveLength(0);
    await c.patch(`/api/workspaces/default/integrations/${i.id}`, { filters: { sources: ['studio'] } });
    server.alerts!.onRuns('default', [{ ...studioRun, id: 'ex2', testId: 'st2' }]);
    await server.alerts!.idle();
    expect(fake.on('/slack')).toHaveLength(1);
    expect(fake.on('/slack')[0].json.text).toContain('Studio test');

    const log = await c.get(`/api/workspaces/default/integrations/${i.id}/deliveries`);
    expect(log.json.length).toBeGreaterThan(5);
    expect(log.json[0]).toMatchObject({ ok: true, kind: 'test.failed', attempts: 1 });
  });

  test('Jira: one issue per real failure, comments while open, a new issue once resolved, a comment when it passes again', async () => {
    const { base, server, restoreWarn } = await boot('jira');
    restoreWarn();
    const c = new Client(base);
    const r = await c.post('/api/workspaces/default/integrations', {
      kind: 'jira', name: 'QA board', config: { baseUrl: fake.url('/jira'), projectKey: 'QA', email: 'bot@acme.com', labels: 'e2e, nightly run' },
      secrets: { apiToken: 'jira-tok-SECRET-1' }, cooldownMinutes: 0,
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.events).toEqual(['test.failed', 'test.recovered']);
    const id = r.json.id;

    // A test message checks sign-in and project, and files nothing.
    expect((await c.post(`/api/workspaces/default/integrations/${id}/test`)).json).toMatchObject({ ok: true, detail: 'Signed in; project QA is reachable' });
    expect(fake.on('/jira/rest/api/2/issue')).toHaveLength(0);

    await c.post('/api/workspaces/default/runs', report([
      { testId: 'search', name: 'Search {noformat} [x|http://evil]', outcome: 'failed', error: 'boom {noformat}\n{color:red}injected{color}' },
      { testId: 'checkout', outcome: 'flaky' },
      { testId: 'login', outcome: 'passed' },
    ]));
    await server.alerts!.idle();
    const creates = fake.hits.filter((h) => h.method === 'POST' && h.path === '/jira/rest/api/2/issue');
    expect(creates).toHaveLength(1);
    const f = creates[0].json.fields;
    expect(f).toMatchObject({ project: { key: 'QA' }, issuetype: { name: 'Bug' }, labels: ['healwright', 'e2e', 'nightly-run'] });
    expect(f.summary).toBe('[healwright] Search {noformat} [x|http://evil] is failing');
    // User text cannot close the {noformat} block or add links / macros.
    expect(f.description).toContain('\\{noformat\\} \\[x\\|http://evil\\]');
    expect(f.description.match(/\{noformat\}/g)).toHaveLength(2);
    expect(creates[0].headers.authorization).toBe('Basic ' + Buffer.from('bot@acme.com:jira-tok-SECRET-1').toString('base64'));

    // Fails again while QA-1 is open: a comment, not a second issue.
    await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search', outcome: 'failed' }]));
    await server.alerts!.idle();
    expect(fake.issues.size).toBe(1);
    expect(fake.issues.get('QA-1')!.comments).toEqual([expect.stringContaining('(x) Failed again at step 2')]);

    // QA-1 resolved, the test breaks again: a new issue.
    fake.issues.get('QA-1')!.status = 'done';
    await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search', outcome: 'failed' }]));
    await server.alerts!.idle();
    expect([...fake.issues.keys()]).toEqual(['QA-1', 'QA-2']);

    // Passing again: a comment on the open issue.
    await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search', outcome: 'passed' }]));
    await server.alerts!.idle();
    expect(fake.issues.get('QA-2')!.comments).toEqual([expect.stringContaining('is passing again')]);

    const log = (await c.get(`/api/workspaces/default/integrations/${id}/deliveries`)).json;
    expect(log.map((d: { detail: string }) => d.detail)).toEqual(['commented on QA-2', 'QA-2 created', 'commented on QA-1', 'QA-1 created', 'Signed in; project QA is reachable']);
  });

  test('Teams cards, signed webhooks, retries, and failures that never leak secrets', async () => {
    const { base, server, warnings, restoreWarn } = await boot('teams');
    const c = new Client(base);
    try {
      const teams = (await c.post('/api/workspaces/default/integrations', { kind: 'teams', secrets: { webhookUrl: fake.url('/teams/workflows/abc') }, events: ['test.failed'] })).json;
      const hook = (await c.post('/api/workspaces/default/integrations', { kind: 'webhook', secrets: { url: fake.url('/hook'), signingSecret: 'whsec_0123456789abcdef' } })).json;
      const broken = (await c.post('/api/workspaces/default/integrations', { kind: 'slack', secrets: { webhookUrl: fake.url(SLACK_SECRET_PATH) } })).json;
      expect(teams.id && hook.id && broken.id).toBeTruthy();

      // Teams answers 503 once (retried), the broken Slack hook always 404s and echoes its path.
      let teamsCalls = 0;
      fake.reply = (h) => {
        if (h.path.startsWith('/teams') && ++teamsCalls === 1) return [503, 'busy'];
        if (h.path === SLACK_SECRET_PATH) return [404, `no_service for ${SLACK_SECRET_PATH}`];
        return undefined;
      };
      await c.post('/api/workspaces/default/runs', report([{ testId: 'search', name: 'Search *bold* [link](http://x)', outcome: 'failed' }]));
      await server.alerts!.idle();

      const t = fake.on('/teams');
      expect(t).toHaveLength(2);
      const card = t[1].json.attachments[0];
      expect(card.contentType).toBe('application/vnd.microsoft.card.adaptive');
      expect(JSON.stringify(card.content.body)).toContain('Search \\\\*bold\\\\* \\\\[link\\\\]\\\\(http://x\\\\)');
      expect(card.content.actions[0]).toMatchObject({ type: 'Action.OpenUrl', title: 'Open dashboard' });
      const teamsLog = (await c.get(`/api/workspaces/default/integrations/${teams.id}/deliveries`)).json;
      expect(teamsLog[0]).toMatchObject({ ok: true, attempts: 2 });

      const w = fake.on('/hook');
      expect(w.length).toBeGreaterThanOrEqual(2); // test.failed and ci.summary at least
      for (const h of w) {
        expect(h.headers['x-healwright-signature']).toBe(webhookSignature('whsec_0123456789abcdef', String(h.headers['x-healwright-timestamp']), h.body));
        expect(h.json).toMatchObject({ version: 1, tenant: 'default', workspace: { id: 'default' } });
      }
      expect(w.map((h) => h.headers['x-healwright-event'])).toEqual(expect.arrayContaining(['test.failed', 'ci.summary']));

      // The broken hook: 404 is not retried, and neither the log, the API nor the server warning shows the secret path.
      expect(fake.on(SLACK_SECRET_PATH)).toHaveLength(1);
      const blog = (await c.get(`/api/workspaces/default/integrations/${broken.id}/deliveries`)).json;
      expect(blog[0]).toMatchObject({ ok: false, status: 404, attempts: 1 });
      expect(blog[0].detail).toContain('HTTP 404');
      const all = JSON.stringify(blog) + JSON.stringify((await c.get('/api/workspaces/default/integrations')).json) + warnings.join('\n');
      expect(all).not.toContain('sEcReT');
      expect(warnings.join('\n')).toContain('not delivered');
    } finally { restoreWarn(); }
  });
});

// --- UI ---------------------------------------------------------------------------------
test.describe('alerts UI', () => {
  test('an owner adds a Slack alert, sends a test message and sees it delivered', async ({ page }) => {
    const { base, restoreWarn } = await boot('ui');
    restoreWarn();
    await page.goto(base + '/');
    await page.getByTestId('alerts-btn').click();
    await expect(page.getByRole('dialog', { name: 'Alerts for My workspace' })).toBeVisible();
    await page.getByTestId('add-slack').click();
    await page.getByLabel('Integration name').fill('QA channel');
    await page.getByTestId('field-webhookUrl').fill(fake.url('/ui-slack'));
    await page.getByTestId('integration-save').click();
    await expect(page.getByTestId('integration-row')).toContainText('QA channel');
    await expect(page.getByTestId('integration-row')).toContainText('Test failures · Flaky tests · AI fixes to review');
    await page.getByTestId('integration-test').click();
    await expect(page.getByTestId('integration-notice')).toHaveText('Delivered: Posted to Slack');
    await expect(page.getByTestId('integration-last')).toContainText('delivered');
    expect(fake.on('/ui-slack')).toHaveLength(1);
    // Editing shows the saved secret as a hint, never the value.
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.getByTestId('field-webhookUrl')).toHaveValue('');
    await expect(page.getByTestId('field-webhookUrl')).toHaveAttribute('placeholder', /Saved \(127\.0\.0\.1:\d+\/…lack\)/);
  });

  test('editors see alerts read-only; viewers have no Alerts button', async ({ page }) => {
    const { base, restoreWarn } = await boot('ui-roles', { auth: 'local' });
    restoreWarn();
    const admin = new Client(base);
    await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    for (const [k, role] of [['ed', 'editor'], ['vic', 'viewer']] as const) {
      const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
      await new Client(base).post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
      await admin.post('/api/workspaces/default/members', { email: `${k}@example.com`, role });
    }
    await admin.post('/api/workspaces/default/integrations', { kind: 'slack', name: 'QA channel', secrets: { webhookUrl: fake.url('/x') } });
    await signIn(page, base, 'ed@example.com');
    await page.getByTestId('alerts-btn').click();
    await expect(page.getByTestId('integration-row')).toContainText('QA channel');
    await expect(page.getByTestId('add-slack')).toHaveCount(0);
    await expect(page.getByTestId('integration-test')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close' }).click();
    await page.context().clearCookies();
    await signIn(page, base, 'vic@example.com');
    await expect(page.getByTestId('alerts-btn')).toHaveCount(0);
  });
});

async function signIn(page: Page, base: string, email: string) {
  await page.goto(base + '/');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PW);
  await page.getByTestId('auth-submit').click();
  await expect(page.getByTestId('dashboard-btn')).toBeVisible();
}
