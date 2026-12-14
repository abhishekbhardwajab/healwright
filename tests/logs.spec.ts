/**
 * Server logs during runs: Splunk, Grafana Loki, Datadog, Elasticsearch and
 * generic JSON connectors against one fake log server; fingerprints; errors
 * placed next to the failing step; the team's decisions (link a Jira issue,
 * ignore, pass) applied to the next run; learning from filed bugs; Jira alerts
 * commenting on the linked issue; CI uploads; the CLI's healwright.logs.json.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { main } from '../src/cli/main.js';
import { createHttpClient } from '../src/integrations/http.js';
import { fingerprint, maskLogMessage, normalizeMessage, parseLevel, parseTime, similarity } from '../src/logs/fingerprint.js';
import { splunkConnector } from '../src/logs/connectors/splunk.js';
import { lokiConnector } from '../src/logs/connectors/loki.js';
import { datadogConnector } from '../src/logs/connectors/datadog.js';
import { elasticConnector } from '../src/logs/connectors/elastic.js';
import { httpConnector } from '../src/logs/connectors/http.js';
import { collectRunLogs, stepAt, triageWithLogs, type ReadySource } from '../src/logs/collect.js';
import { applyDecisions, type DecisionBook } from '../src/logs/book.js';
import { loadLogsFile } from '../src/logs/file.js';
import { searchWords } from '../src/server/logs.js';
import type { Action, Execution, StepResult, TestCase } from '../src/model/actions.js';
import type { RunRecord } from '../src/insights/types.js';
import type { KnownLogError, LogFinding, LogQuery } from '../src/logs/types.js';
import type { RunReport } from '../src/ci/types.js';
import { ROOT, TMP, type Server } from './helpers.js';

// --- a fake app + log server ---------------------------------------------------------------
interface Line { ts: number; level: string; message: string; service: string; traceId?: string }
interface Hit { method: string; path: string; headers: IncomingMessage['headers']; body: string }
class Fake {
  lines: Line[] = [];
  hits: Hit[] = [];
  issues = new Map<string, { comments: string[]; summary: string }>();
  /** What the shop's order API does: fail with a server error (and log it) or succeed. */
  orderFails = true;
  /** The error the shop logs when an order fails. */
  orderError = 'java.lang.NullPointerException: Cannot invoke "Cart.total()" because cart is null at OrderService.place order=';
  private n = 0;
  server!: HttpServer;
  port = 0;
  url(p = '') { return `http://127.0.0.1:${this.port}${p}`; }
  on(prefix: string) { return this.hits.filter((h) => h.path.startsWith(prefix)); }
  log(level: string, message: string, service = 'checkout-api', ts = Date.now()) { this.lines.push({ ts, level, message, service, traceId: `t${++this.n}` }); }
  inWindow(from: number, to: number) { return this.lines.filter((l) => l.ts >= from && l.ts <= to); }
  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const u = new URL(req.url!, 'http://x');
        this.hits.push({ method: req.method!, path: req.url!, headers: req.headers, body });
        const json = (status: number, b: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
        // --- the shop under test
        if (u.pathname === '/shop') { res.setHeader('content-type', 'text/html'); res.end(`<title>Shop</title><button id="order" onclick="fetch('/shop/api/order',{method:'POST'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent=j.message})">Order</button><p id="out"></p>`); return; }
        if (u.pathname === '/shop/api/order') {
          if (this.orderFails) { this.log('ERROR', this.orderError + Math.floor(Math.random() * 1e6)); return json(200, { message: 'Something went wrong' }); }
          return json(200, { message: 'Order placed' });
        }
        // --- Splunk
        if (u.pathname === '/services/search/jobs/export') {
          if (req.headers.authorization !== 'Bearer splunk-token') return json(401, {});
          const f = new URLSearchParams(body);
          const from = Number(f.get('earliest_time')) * 1000, to = Number(f.get('latest_time')) * 1000;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(this.inWindow(from, to).map((l) => JSON.stringify({ preview: false, result: { _time: new Date(l.ts).toISOString(), _raw: `${new Date(l.ts).toISOString()} ${l.level} ${l.message}`, host: 'app-1', sourcetype: l.service, log_level: l.level } })).join('\n'));
          return;
        }
        // --- Loki (direct, or through Grafana's data source proxy)
        if (u.pathname === '/loki/api/v1/query_range' || u.pathname === '/api/datasources/proxy/uid/loki-uid/loki/api/v1/query_range') {
          const from = Number(BigInt(u.searchParams.get('start')!) / 1000000n), to = Number(BigInt(u.searchParams.get('end')!) / 1000000n);
          const values = this.inWindow(from, to).map((l) => [`${l.ts}000000`, JSON.stringify({ level: l.level.toLowerCase(), msg: l.message, trace_id: l.traceId })]);
          return json(200, { status: 'success', data: { resultType: 'streams', result: [{ stream: { service_name: 'checkout-api', host: 'pod-1' }, values }] } });
        }
        // --- Datadog
        if (u.pathname === '/api/v2/logs/events/search') {
          if (req.headers['dd-api-key'] !== 'dd-api' || req.headers['dd-application-key'] !== 'dd-app') return json(403, { errors: ['Forbidden'] });
          const q = JSON.parse(body);
          const lines = this.inWindow(Date.parse(q.filter.from), Date.parse(q.filter.to));
          return json(200, { data: lines.map((l) => ({ id: 'x', attributes: { timestamp: new Date(l.ts).toISOString(), status: l.level.toLowerCase(), message: l.message, service: l.service, host: 'h', attributes: { trace_id: l.traceId } } })) });
        }
        // --- Elasticsearch
        if (/^\/[^/]+\/_search$/.test(u.pathname)) {
          const q = JSON.parse(body);
          const r = q.query.bool.filter[0].range['@timestamp'];
          return json(200, { hits: { hits: this.inWindow(r.gte, r.lte).map((l) => ({ _source: { '@timestamp': new Date(l.ts).toISOString(), message: l.message, log: { level: l.level }, service: { name: l.service }, trace: { id: l.traceId } } })) } });
        }
        // --- any JSON API
        if (u.pathname === '/custom/logs') {
          const from = Number(u.searchParams.get('from')), to = Number(u.searchParams.get('to'));
          return json(200, { data: { items: this.inWindow(from, to).map((l) => ({ when: l.ts, text: l.message, sev: l.level, app: l.service })) } });
        }
        // --- Jira
        let m: RegExpMatchArray | null;
        if (req.method === 'POST' && u.pathname === '/jira/rest/api/2/issue') {
          const key = `QA-${++this.n}`;
          this.issues.set(key, { comments: [], summary: JSON.parse(body).fields.summary });
          return json(201, { key });
        }
        if ((m = u.pathname.match(/^\/jira\/rest\/api\/2\/issue\/([^/]+)\/comment$/))) { const i = this.issues.get(m[1]); if (!i) return json(404, {}); i.comments.push(JSON.parse(body).body); return json(201, {}); }
        if ((m = u.pathname.match(/^\/jira\/rest\/api\/2\/issue\/([^/]+)$/))) { if (!this.issues.has(m[1])) return json(404, {}); return json(200, { fields: { status: { statusCategory: { key: 'indeterminate' } } } }); }
        if (u.pathname === '/jira/rest/api/2/search') return json(200, { issues: [...this.issues.entries()].map(([key, i]) => ({ key, fields: { summary: i.summary, status: { name: 'Open' } } })) });
        if (u.pathname.startsWith('/jira/rest/api/2/project/')) return json(200, {});
        json(404, {});
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }
  close() { return new Promise((r) => this.server.close(r)); }
}

let fake: Fake;
test.beforeAll(async () => { fake = await new Fake().start(); });
test.afterAll(async () => { await fake.close(); });

const until = async (fn: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out');
};
const nav = (url: string): Action => ({ id: 'n1', type: 'navigate', url, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } } as Action);
const click = (css: string): Action => ({ id: 'c1', type: 'click', target: { tagName: 'BUTTON', selectors: [{ strategy: 'css', value: css, score: 90 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
const textIs = (css: string, text: string): Action => ({ id: 'a1', type: 'assert', target: { tagName: 'P', selectors: [{ strategy: 'css', value: css, score: 90 }] }, assertion: { kind: 'hasText', expected: text }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
const orderTest = () => [nav(fake.url('/shop')), click('#order'), textIs('#out', 'Order placed')];

// --- fingerprints ------------------------------------------------------------------------
test.describe('fingerprints and parsing', () => {
  test('the same error with other ids, times, users and hosts has one fingerprint; another error does not', () => {
    const a = fingerprint('2026-12-14T01:02:03.456Z ERROR NullPointerException at OrderService.place order=81723 user=ann@shop.test host 10.0.0.7 req 3f2a9c1e-1111-2222-3333-444455556666', 'checkout');
    const b = fingerprint('2026-12-15T09:12:13Z ERROR NullPointerException at OrderService.place order=99 user=bob@shop.test host 10.0.0.9 req 9a9a9c1e-1111-2222-3333-444455556666', 'checkout');
    const c = fingerprint('ERROR PaymentDeclined at PaymentService.charge order=81723', 'checkout');
    const d = fingerprint(a.pattern, 'search');
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
    expect(a.fingerprint).not.toBe(d.fingerprint); // same words, other service
    expect(a.fingerprint).toMatch(/^lf_[0-9a-f]{16}$/);
    expect(a.pattern).toBe('NullPointerException at OrderService.place order=<n> user=<email> host <ip> req <uuid>');
    // stack frames below the first line do not change the error; Python puts it last
    expect(normalizeMessage('TypeError: x is undefined\n    at a (app.js:10:3)')).toBe(normalizeMessage('TypeError: x is undefined\n    at b (app.js:99:1)'));
    expect(normalizeMessage('Traceback (most recent call last):\n  File "a.py", line 3\nKeyError: \'sku-1\'')).toBe("KeyError: '<str>'");
    expect(similarity('Timeout talking to inventory after <n> ms', 'Timeout talking to inventory service after <n> ms')).toBeGreaterThan(0.75);
  });

  test('log lines are masked before they are kept', () => {
    const m = maskLogMessage('login failed password=hunter2 Authorization: Bearer abc.def.ghijklmnop token="tok_123456" card 4111111111111111 eyJhbGciOi.eyJzdWIiOi.c2ln', ['s3cr3t-value']);
    expect(m).not.toMatch(/hunter2|abc\.def|tok_123456|4111111111111111|eyJhbGciOi/);
    expect(maskLogMessage('the vault value s3cr3t-value leaked', ['s3cr3t-value'])).not.toContain('s3cr3t-value');
    expect(maskLogMessage('x'.repeat(5000)).length).toBeLessThan(1100);
  });

  test('levels and times in the many shapes log tools use', () => {
    expect([parseLevel('ERROR'), parseLevel('err'), parseLevel('Warning'), parseLevel('crit'), parseLevel(50), parseLevel(3), parseLevel('', 'Unhandled exception in worker'), parseLevel('', 'GET / 200')]).toEqual(['error', 'error', 'warn', 'fatal', 'error', 'error', 'error', 'info']);
    const ms = Date.UTC(2026, 11, 14, 1, 2, 3);
    expect([parseTime(ms), parseTime(ms / 1000), parseTime(`${ms}000000`), parseTime(new Date(ms).toISOString()), parseTime('nope')]).toEqual([ms, ms, ms, ms, undefined]);
  });

  test('a log line belongs to the step that was running when it was written', () => {
    const steps = [{ index: 0, startedAt: 1000, durationMs: 500 }, { index: 1, startedAt: 2000, durationMs: 300 }, { index: 2, startedAt: 5000, durationMs: 100 }] as StepResult[];
    expect([stepAt(500, steps, 0), stepAt(1200, steps, 0), stepAt(2100, steps, 0), stepAt(3500, steps, 0), stepAt(2400, steps, 200), stepAt(9000, steps, 0)]).toEqual([undefined, 0, 1, undefined, 1, 2]);
  });
});

// --- connectors --------------------------------------------------------------------------
test.describe('connectors', () => {
  const http = () => createHttpClient({ allowedHosts: [`127.0.0.1:${fake.port}`] });
  const window = (): LogQuery => ({ from: Date.now() - 60_000, to: Date.now() + 1000, query: '', minLevel: 'error', limit: 100 });
  test.beforeEach(() => {
    fake.lines = []; fake.hits = [];
    fake.log('INFO', 'GET /health 200');
    fake.log('ERROR', 'NullPointerException at OrderService.place order=1');
    fake.log('WARN', 'Slow query 900 ms');
    fake.log('ERROR', 'old error', 'checkout-api', Date.now() - 10 * 60_000); // outside the window
  });

  test('Splunk, Loki (direct and through Grafana), Datadog, Elasticsearch and a JSON API each return the errors in the window', async () => {
    const h = http();
    const cases: Array<[string, () => Promise<unknown[]>]> = [
      ['splunk', () => splunkConnector.search({ ...window(), query: 'index=shop' }, { config: { baseUrl: fake.url() }, secrets: { token: 'splunk-token' } }, h)],
      ['loki', () => lokiConnector.search({ ...window(), query: '{app="shop"}' }, { config: { baseUrl: fake.url(), via: 'loki' }, secrets: {} }, h)],
      ['grafana', () => lokiConnector.search({ ...window(), query: '{app="shop"}' }, { config: { baseUrl: fake.url(), via: 'grafana', datasourceUid: 'loki-uid', tenant: 'team-a' }, secrets: { token: 'glsa_x' } }, h)],
      ['datadog', () => datadogConnector.search({ ...window(), query: 'service:checkout' }, { config: { baseUrl: fake.url() }, secrets: { apiKey: 'dd-api', appKey: 'dd-app' } }, h)],
      ['elastic', () => elasticConnector.search({ ...window(), query: 'service.name:checkout' }, { config: { baseUrl: fake.url(), index: 'logs-*' }, secrets: { apiKey: 'es-key' } }, h)],
      ['http', () => httpConnector.search(window(), { config: { url: fake.url('/custom/logs?from={from}&to={to}&q={query}'), entriesPath: 'data.items', timeField: 'when', messageField: 'text', levelField: 'sev', serviceField: 'app' }, secrets: { token: 'abc' } }, h)],
    ];
    for (const [name, run] of cases) {
      const got = await run() as Array<{ message: string; level: string }>;
      expect(got.map((e) => e.message), name).toEqual([expect.stringContaining('NullPointerException at OrderService.place order=1')]);
      expect(got[0].level, name).toBe('error');
    }
    // What each tool was asked
    const splunk = new URLSearchParams(fake.on('/services/search/jobs/export')[0].body);
    expect(splunk.get('search')).toMatch(/^search index=shop \(error OR fatal.*\) \| head 100$/);
    expect(splunk.get('output_mode')).toBe('json');
    const grafana = fake.on('/api/datasources/proxy/uid/loki-uid/')[0];
    expect(grafana.headers.authorization).toBe('Bearer glsa_x');
    expect(grafana.headers['x-scope-orgid']).toBe('team-a');
    expect(new URL(grafana.path, 'http://x').searchParams.get('query')).toBe('{app="shop"} |~ "(?i)(error|fatal|critical|exception|panic|severe|traceback)"');
    expect(JSON.parse(fake.on('/api/v2/logs/events/search')[0].body).filter.query).toBe('service:checkout status:(error OR critical OR emergency OR alert)');
    expect(fake.on('/logs-*/_search')[0].headers.authorization).toBe('ApiKey es-key');
    expect(fake.on('/custom/logs')[0].headers.authorization).toBe('Bearer abc');
  });

  test('bad credentials and bad settings give a clear reason without the secret', async () => {
    const h = http();
    await expect(splunkConnector.search(window(), { config: { baseUrl: fake.url() }, secrets: { token: 'wrong-token-123' } }, h)).rejects.toThrow(/Splunk refused the credentials \(HTTP 401\)/);
    await expect(datadogConnector.search(window(), { config: { baseUrl: fake.url() }, secrets: { apiKey: 'nope-nope', appKey: 'x' } }, h)).rejects.toThrow(/refused the credentials/);
    await expect(lokiConnector.search({ ...window(), query: 'app=shop' }, { config: { baseUrl: fake.url(), via: 'loki' }, secrets: {} }, h)).rejects.toThrow(/stream selector/);
    // the outbound guard applies: a private address that is not allow-listed is refused
    await expect(lokiConnector.search({ ...window(), query: '{a="b"}' }, { config: { baseUrl: fake.url(), via: 'loki' }, secrets: {} }, createHttpClient())).rejects.toThrow(/must use https|private address/);
    expect(() => elasticConnector.validate({ baseUrl: 'https://es.example.com', index: 'logs/../_all' }, { apiKey: 'k' }, h)).toThrow(/Index must be/);
    expect(() => httpConnector.validate({ url: 'https://logs.example.com/x', headerName: 'Host' }, {}, h)).toThrow(/cannot be used/);
  });
});

// --- decisions ---------------------------------------------------------------------------
test.describe('decisions', () => {
  const k = (fp: string, pattern: string, decision?: KnownLogError['decision'], extra: Partial<KnownLogError> = {}): KnownLogError =>
    ({ workspaceId: 'w', fingerprint: fp, pattern, sample: pattern, service: 'api', level: 'error', firstSeen: 0, lastSeen: 0, failedRuns: 0, passedRuns: 0, tests: [], history: [], ...(decision ? { decision } : {}), ...extra });
  const f = (fp: string, message: string, step?: number): LogFinding => ({ fingerprint: fp, ts: 1, level: 'error', message, service: 'api', sourceId: 's', sourceName: 'S', count: 1, status: 'new', ...(step !== undefined ? { step } : {}) });
  const book = (list: KnownLogError[]): DecisionBook => ({ get: (fp) => list.find((x) => x.fingerprint === fp), decided: () => list.filter((x) => x.decision) });

  test('exact decisions apply; similar errors get a suggestion; errors seen mostly in passing runs are suggested as harmless', () => {
    const d = (action: 'link' | 'ignore' | 'pass', extra = {}) => ({ action, by: 'u', at: 1, origin: 'manual' as const, reviewed: true, ...extra });
    const list = [
      k('lf_1', 'Timeout talking to inventory after <n> ms', d('link', { issueKey: 'INV-7' })),
      k('lf_2', 'Health check ping failed', d('ignore')),
      k('lf_3', 'Deprecated API used: /v<n>/cart', d('pass')),
      k('lf_4', 'Cache miss storm on key <str>', undefined, { passedRuns: 9, failedRuns: 1 }),
      k('lf_5', 'Learned one', { ...d('link', { issueKey: 'QA-1' }), origin: 'bug-report', reviewed: false }),
    ];
    const fs = [f('lf_1', 'x'), f('lf_2', 'x'), f('lf_3', 'x'), f('lf_4', 'Cache miss storm on key "a"'), f('lf_9', 'Timeout talking to inventory service after 3000 ms'), f('lf_5', 'x'), f('lf_10', 'Totally different')];
    applyDecisions(fs, book(list));
    expect(fs.map((x) => x.status)).toEqual(['linked', 'ignored', 'passed', 'new', 'new', 'linked', 'new']);
    expect(fs[0].issueKey).toBe('INV-7');
    expect(fs[3].suggestion).toMatchObject({ action: 'pass', why: expect.stringContaining('9 runs that passed') });
    expect(fs[4].suggestion).toMatchObject({ action: 'link', issueKey: 'INV-7', fingerprint: 'lf_1' });
    expect(fs[5]).toMatchObject({ needsReview: true, decidedBy: 'bug-report' });
    expect(fs[6].suggestion).toBeUndefined();
  });

  test('server errors sharpen the triage: known issue, new product bug, or extra evidence', () => {
    const ex = { steps: [{ index: 0, status: 'passed' }, { index: 1, status: 'failed' }] } as Execution;
    const base = { category: 'assertion' as const, confidence: 'medium' as const, headline: 'Text differs', reasons: ['Expected "Order placed"'], nextStep: 'x', owner: 'qa' as const, signature: 'assertion:x', step: 1 };
    const logs = (fs: LogFinding[]) => ({ checkedAt: 0, window: { from: 0, to: 0 }, sources: [], findings: fs, ignored: 0 });
    const known = triageWithLogs(base, logs([{ ...f('lf_1', 'NPE in OrderService', 1), status: 'linked', issueKey: 'SHOP-42' }]), ex, ['Open', 'Click Order']);
    expect(known).toMatchObject({ category: 'product-bug', confidence: 'high', headline: 'Known issue SHOP-42: NPE in OrderService', signature: 'known:SHOP-42', logs: { status: 'linked', issueKey: 'SHOP-42' } });
    expect(known!.reasons[0]).toBe('Server log at step 2 (Click Order): api: NPE in OrderService');
    const fresh = triageWithLogs(base, logs([f('lf_1', 'NPE in OrderService', 1)]), ex);
    expect(fresh).toMatchObject({ category: 'product-bug', headline: 'Server error in api: NPE in OrderService', signature: 'log:lf_1' });
    // A missing element stays "test needs updating"; the log line is evidence only.
    const maint = triageWithLogs({ ...base, category: 'test-maintenance' }, logs([f('lf_1', 'NPE', 1)]), ex);
    expect(maint).toMatchObject({ category: 'test-maintenance' });
    expect(maint!.logs).toBeUndefined();
    expect(maint!.reasons.at(-1)).toContain('NPE');
    // Passed or ignored errors never become the cause
    expect(triageWithLogs(base, logs([{ ...f('lf_1', 'NPE', 1), status: 'passed' }]), ex)).toBe(base);
  });

  test('collectRunLogs reads every source, groups repeats, and a broken source does not fail the run', async () => {
    const t0 = Date.now() - 5000;
    const ex = { id: 'e', testId: 't', status: 'failed', startedAt: t0, finishedAt: t0 + 3000, options: {}, logs: [], steps: [{ index: 0, actionId: 'a', status: 'passed', startedAt: t0, durationMs: 1000 }, { index: 1, actionId: 'b', status: 'failed', startedAt: t0 + 1000, durationMs: 2000 }] } as unknown as Execution;
    const src = (id: string, entries: Array<{ ts: number; message: string }> | Error): ReadySource => ({
      id, name: id, kind: 'x', query: '', minLevel: 'error', padBeforeMs: 0, padAfterMs: 0, target: { config: {}, secrets: {} },
      connector: { kind: 'x', label: 'x', description: '', fields: [], queryHelp: '', queryPlaceholder: '', validate() {}, async search() { if (entries instanceof Error) throw entries; return entries.map((e) => ({ ...e, level: 'error' as const, service: 'api' })); } },
    });
    const logs = await collectRunLogs(ex, [
      src('a', [{ ts: t0 + 1500, message: 'NPE order=1 password=hunter2' }, { ts: t0 + 1600, message: 'NPE order=2 password=hunter3' }, { ts: t0 + 200, message: 'Health ping failed' }]),
      src('b', new Error('boom')),
    ], { book: { get: () => undefined, decided: () => [] }, http: createHttpClient(), maxWaitMs: 0 });
    expect(logs!.findings.map((x) => [x.step, x.count, x.status])).toEqual([[0, 1, 'new'], [1, 2, 'new']]);
    expect(logs!.findings[1].message).not.toContain('hunter2');
    expect(logs!.sources).toEqual([expect.objectContaining({ id: 'a', ok: true, entries: 3 }), expect.objectContaining({ id: 'b', ok: false, detail: 'Could not read b: boom' })]);
  });

  test('Jira search words are the telling ones', () => {
    expect(searchWords(fingerprint('java.lang.NullPointerException: Cannot invoke "Cart.total()" because cart is null at OrderService.place order=1').pattern))
      .toEqual(['java.lang.NullPointerException', 'OrderService.place', expect.any(String)]);
  });
});

// --- studio -----------------------------------------------------------------------------
test.describe('studio', () => {
  let server: Server;
  let base: string;
  test.beforeAll(async () => {
    const dataDir = path.join(TMP, 'logs-studio');
    rmSync(dataDir, { recursive: true, force: true });
    server = await startServer({
      port: 0, dataDir, ai: null, rateLimit: false,
      integrations: { allowedHosts: [`127.0.0.1:${fake.port}`], retryDelaysMs: [10] },
      logs: { maxWaitMs: 300 },
    });
    base = `http://localhost:${server.port}`;
  });
  test.afterAll(async () => { await server.close(); });
  test.beforeEach(() => { fake.lines = []; fake.hits = []; fake.orderFails = true; });
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => undefined) as any };
  };
  const run = async (t: TestCase, options: Record<string, unknown> = {}) => {
    fake.lines = [];
    const { executionId } = (await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1500, stepRetries: 0, screenshots: 'off', ...options } })).json;
    let ex: Execution | undefined;
    await until(async () => { const r = (await call('GET', `/api/tests/${t.id}/runs`)).json as RunRecord[]; ex = (await call('GET', `/api/executions/${executionId}`)).json; return r.some((x) => x.id === executionId || (ex as Execution)?.retry?.retried === false) && !!ex && ex.status !== 'running' && ex.status !== 'queued'; });
    const rec = ((await call('GET', `/api/tests/${t.id}/runs`)).json as RunRecord[]).find((r) => r.id === executionId);
    return { ex: ex!, rec: rec! };
  };

  test('errors land on the failing step; the team decides once and later runs follow; learned from a filed bug; Jira comments on the linked issue', async () => {
    const ws = 'default';
    // connect Loki (owner); the token never comes back
    const created = await call('POST', `/api/workspaces/${ws}/log-sources`, { kind: 'loki', name: 'Loki (shop)', config: { baseUrl: fake.url(), via: 'loki' }, secrets: { token: 'loki-secret-token' }, query: '{app="shop"}', padAfterSec: 0 });
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const src = created.json;
    expect(JSON.stringify(src)).not.toContain('loki-secret-token');
    expect(src.secretHints.token).toMatch(/^••••/);
    expect((await call('POST', `/api/workspaces/${ws}/log-sources/${src.id}/test`, { minutes: 5 })).json).toMatchObject({ ok: true });
    // moving the source to another host drops the saved token unless it is entered again
    const moved = await call('PATCH', `/api/workspaces/${ws}/log-sources/${src.id}`, { config: { baseUrl: 'https://evil.example.com' }, secrets: {} });
    expect(moved.status).toBe(200);
    expect(moved.json.secretHints.token).toBeUndefined();
    await call('PATCH', `/api/workspaces/${ws}/log-sources/${src.id}`, { config: { baseUrl: fake.url() }, secrets: { token: 'loki-secret-token' } });

    const t = (await call('POST', '/api/tests', { name: 'Place an order', actions: orderTest() })).json as TestCase;
    // 1) a new server error at the click: the "text differs" failure becomes a likely product bug
    const r1 = await run(t, { testRetries: 1 });
    expect(r1.ex.serverLogs!.findings).toHaveLength(1);
    const f1 = r1.ex.serverLogs!.findings[0];
    expect([1, 2]).toContain(f1.step);
    expect(f1).toMatchObject({ status: 'new', service: 'checkout-api', sourceName: 'Loki (shop)' });
    expect(r1.ex.triage).toMatchObject({ category: 'product-bug', logs: { status: 'new', fingerprint: f1.fingerprint } });
    expect(r1.ex.triage!.headline).toContain('NullPointerException');
    expect(r1.ex.retry).toMatchObject({ retried: false, reason: expect.stringContaining('server logged an error') });
    expect(r1.rec.logs).toMatchObject({ newErrors: 1, errors: [{ fingerprint: f1.fingerprint, status: 'new', step: 1 }] });
    let list = (await call('GET', `/api/workspaces/${ws}/log-errors`)).json;
    expect(list.counts).toMatchObject({ all: 1, new: 1 });
    expect(list.items[0]).toMatchObject({ fingerprint: f1.fingerprint, failedRuns: 1, tests: [{ id: t.id }] });

    // 2) file it as a bug from the run: healwright learns that this error is that issue
    const jira = (await call('POST', `/api/workspaces/${ws}/integrations`, { kind: 'jira', config: { baseUrl: fake.url('/jira'), projectKey: 'QA', email: 'bot@example.com' }, secrets: { apiToken: 'jira-token' }, events: ['test.failed'], filters: { sources: ['studio', 'ci'] }, cooldownMinutes: 0 })).json;
    const report = (await call('GET', `/api/runs/${r1.ex.id}/bug-report`)).json;
    expect(report.markdown).toContain('**Server logs**');
    expect(report.markdown).toMatch(/ERROR \(step [23]\) checkout-api: java\.lang\.NullPointerException/);
    const filed = (await call('POST', `/api/runs/${r1.ex.id}/bug-report/jira`, { integrationId: jira.id })).json;
    expect(filed).toMatchObject({ key: 'QA-' + filed.key.split('-')[1], linkedLogErrors: 1 });
    const learned = (await call('GET', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}`)).json as KnownLogError;
    expect(learned.decision).toMatchObject({ action: 'link', issueKey: filed.key, origin: 'bug-report', reviewed: false });
    expect((await call('GET', `/api/workspaces/${ws}/log-errors?status=review`)).json.counts.review).toBe(1);
    // "has the team filed this already?" searches Jira with the error's telling words
    const search = (await call('POST', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}/jira-search`, {})).json;
    expect(search.jql).toContain('NullPointerException');
    expect(search.issues[0]).toMatchObject({ key: filed.key });

    // 3) the next run (new order id, same error) is a known issue, not retried, and the Jira alert comments on that issue
    fake.hits = [];
    const r2 = await run(t, { testRetries: 1 });
    expect(r2.ex.serverLogs!.findings[0]).toMatchObject({ status: 'linked', issueKey: filed.key, needsReview: true, decidedBy: 'bug-report' });
    expect(r2.ex.triage).toMatchObject({ category: 'product-bug', signature: `known:${filed.key}` });
    expect(r2.ex.triage!.headline).toMatch(new RegExp(`^Known issue ${filed.key}:`));
    expect(r2.ex.retry!.reason).toContain(`known issue ${filed.key}`);
    expect(r2.rec.logs!.knownIssue).toBe(filed.key);
    // another test that hits the same server error: its Jira alert goes to the linked issue instead of a new one
    const t2 = (await call('POST', '/api/tests', { name: 'Reorder', actions: orderTest() })).json as TestCase;
    const before = fake.issues.size;
    await run(t2);
    await until(() => fake.issues.get(filed.key)!.comments.length > 0);
    expect(fake.issues.size).toBe(before);

    // 4) a person confirms, then overrides: ignore hides it from later runs and it is no longer the cause
    expect((await call('POST', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}/confirm`)).json.decision.reviewed).toBe(true);
    const bad = await call('PUT', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}/decision`, { action: 'link' });
    expect(bad.status).toBe(400);
    const ign = (await call('PUT', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}/decision`, { action: 'ignore', note: 'Known noise on staging' })).json as KnownLogError;
    expect(ign.decision).toMatchObject({ action: 'ignore', origin: 'manual', reviewed: true });
    expect(ign.history[0]).toMatchObject({ action: 'link', issueKey: filed.key });
    const r3 = await run(t);
    expect(r3.ex.serverLogs).toMatchObject({ findings: [], ignored: 1 });
    expect(r3.ex.triage!.category).toBe('assertion');
    // pass through: shown, but not the cause
    await call('PUT', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}/decision`, { action: 'pass' });
    const r4 = await run(t);
    expect(r4.ex.serverLogs!.findings[0].status).toBe('passed');
    expect(r4.ex.triage!.category).toBe('assertion');
    // export for the CLI
    const exp = (await call('GET', `/api/workspaces/${ws}/log-errors-export`)).json;
    expect(exp.known).toEqual([expect.objectContaining({ fingerprint: f1.fingerprint, action: 'pass' })]);

    // 5) a run that passes, with no errors, has nothing to show
    fake.orderFails = false;
    const ok = await run(t);
    expect(ok.ex.status).toBe('passed');
    expect(ok.ex.serverLogs).toMatchObject({ findings: [], ignored: 0 });
    expect(ok.rec.logs).toBeUndefined();

    // 6) CI uploads: the workspace's decisions win over what the CLI knew
    await call('PUT', `/api/workspaces/${ws}/log-errors/${f1.fingerprint}/decision`, { action: 'link', issueKey: 'SHOP-42' });
    const now = Date.now();
    const exec: Execution = { id: 'ci1', testId: 'ci-test', status: 'failed', startedAt: now - 2000, finishedAt: now, options: {}, logs: [],
      steps: [{ actionId: 'a', index: 0, status: 'failed', error: 'boom' }],
      serverLogs: { checkedAt: now, window: { from: now - 2000, to: now }, sources: [], ignored: 0, findings: [{ ...f1, status: 'new', step: 0, issueKey: undefined }, { fingerprint: 'lf_0000000000000000', ts: now, level: 'error', message: 'x'.repeat(5000), sourceId: 's', sourceName: 's', count: 1, status: 'new' }, { fingerprint: 'bad', ts: 1, message: 'x' } as never] } };
    const rep: RunReport = { tool: 'healwright', version: 1, tenant: 'default', startedAt: now - 2000, finishedAt: now, ci: { provider: 'github-actions', branch: 'main', commit: 'abc', runId: '9' },
      options: { workers: 1, retries: 0, aiHealing: 'off', failOnFlaky: false }, totals: { total: 1, passed: 0, failed: 1, flaky: 0, skipped: 0, healedSteps: 0 },
      tests: [{ testId: 'ci-test', name: 'CI order', projectId: 'p', source: 'x.json', outcome: 'failed', durationMs: 2000, stepNames: ['Pay'], attempts: [exec], healedSteps: 0, healProposals: [], failedStep: 0, error: 'boom' }] } as RunReport;
    expect((await call('POST', `/api/workspaces/${ws}/runs`, rep)).status).toBe(200);
    const ci = ((await call('GET', `/api/workspaces/${ws}/runs?source=ci`)).json as RunRecord[])[0];
    expect(ci.logs!.knownIssue).toBe('SHOP-42');
    expect(ci.logs!.errors.map((e) => e.status)).toEqual(['linked', 'new']);
    expect(ci.logs!.errors[1].message.length).toBeLessThanOrEqual(300);
    list = (await call('GET', `/api/workspaces/${ws}/log-errors`)).json;
    expect(list.items.find((x: KnownLogError) => x.fingerprint === f1.fingerprint).tests.map((x: { id: string }) => x.id)).toContain('ci-test');
  });

  test('a source that is down is reported on the run, which still finishes', async () => {
    const ws = 'default';
    const s = (await call('POST', `/api/workspaces/${ws}/log-sources`, { kind: 'splunk', name: 'Splunk (down)', config: { baseUrl: 'http://127.0.0.1:1' }, secrets: { token: 'x' } })).json;
    expect(s.error).toMatch(/must use https|private address/); // not allow-listed: refused at save
    const down = (await call('POST', `/api/workspaces/${ws}/log-sources`, { kind: 'splunk', name: 'Splunk', config: { baseUrl: fake.url() }, secrets: { token: 'wrong' } })).json;
    fake.orderFails = false;
    const t = (await call('POST', '/api/tests', { name: 'Order ok', actions: orderTest() })).json as TestCase;
    const r = await run(t);
    expect(r.ex.status).toBe('passed');
    expect(r.ex.serverLogs!.sources.find((x) => x.id === down.id)).toMatchObject({ ok: false, detail: expect.stringContaining('refused the credentials') });
    expect(r.ex.logs.some((l) => /Server logs: Splunk refused/.test(l.message))).toBe(true);
    const listed = (await call('GET', `/api/workspaces/${ws}/log-sources`)).json;
    expect(listed.find((x: { id: string }) => x.id === down.id).lastCheck).toMatchObject({ ok: false });
    await call('DELETE', `/api/workspaces/${ws}/log-sources/${down.id}`);
  });
});

// --- CLI --------------------------------------------------------------------------------
test.describe('CLI', () => {
  const DIR = path.join(TMP, 'logs-cli');
  test.beforeEach(() => { fake.lines = []; fake.hits = []; fake.orderFails = true; rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true }); });

  test('healwright.logs.json: secrets from the environment, known errors from the studio, results carry the server logs', async () => {
    const t: TestCase = { id: 'order', name: 'Order', projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {}, actions: orderTest() };
    writeFileSync(path.join(DIR, 'order.json'), JSON.stringify(t));
    const cfg = (known: unknown[], token = '${DD_KEY}') => {
      writeFileSync(path.join(DIR, 'logs.json'), JSON.stringify({ sources: [{ kind: 'datadog', name: 'Datadog', config: { baseUrl: fake.url() }, secrets: { apiKey: token, appKey: '${DD_APP}' }, query: 'service:checkout', padAfterSec: 0 }], known }));
    };
    const cli = async (extra: string[] = [], env: Record<string, string> = { DD_KEY: 'dd-api', DD_APP: 'dd-app' }) => {
      const out: string[] = [];
      fake.lines = [];
      const code = await main(['run', path.join(DIR, 'order.json'), '--logs', path.join(DIR, 'logs.json'), '--step-timeout', '2', '--step-retries', '0', '--report-dir', path.join(DIR, 'r'), ...extra], { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
      return { code, out: out.join('\n'), rep: (() => { try { return JSON.parse(readFileSync(path.join(DIR, 'r/results.json'), 'utf8')) as RunReport; } catch { return undefined; } })() };
    };
    cfg([], 'dd-api');
    expect((await cli()).out).toContain('must be an environment variable reference');
    cfg([]);
    expect((await cli([], { DD_APP: 'dd-app' })).out).toContain('DD_KEY is not set');
    // new error: product bug, shown in the report
    let r = await cli();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('server logs from Datadog');
    const res = r.rep!.tests[0];
    expect(res.triage).toMatchObject({ category: 'product-bug', logs: { status: 'new' } });
    const fp = res.attempts.at(-1)!.serverLogs!.findings[0].fingerprint;
    // known: linked by fingerprint (as the studio exports it)
    cfg([{ fingerprint: fp, action: 'link', issueKey: 'shop-7' }]);
    r = await cli();
    expect(r.rep!.tests[0].triage).toMatchObject({ headline: expect.stringMatching(/^Known issue SHOP-7:/) });
    // known: ignored by text
    cfg([{ match: 'NullPointerException', action: 'ignore' }]);
    r = await cli();
    expect(r.rep!.tests[0].attempts.at(-1)!.serverLogs).toMatchObject({ findings: [], ignored: 1 });
    expect(r.rep!.tests[0].triage!.category).toBe('assertion');
    // --no-logs skips it
    r = await cli(['--no-logs']);
    expect(r.rep!.tests[0].attempts.at(-1)!.serverLogs).toBeUndefined();
    expect(() => loadLogsFile({ sources: [{ kind: 'nope' }] }, {})).toThrow(/unknown kind/);
  });
});
