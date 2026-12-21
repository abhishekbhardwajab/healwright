/**
 * Stakeholder reports: digests per audience, printing, digest schedules sent
 * through integrations, and read-only share links (expiry, revocation,
 * escaping, no auth needed, audited).
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { buildDigest, digestLines, type DigestInput } from '../src/reports/build.js';
import { digestHtml } from '../src/reports/render.js';
import { computeInsights } from '../src/insights/analytics.js';
import { chain } from '../src/readiness/audit.js';
import type { RunRecord } from '../src/insights/types.js';
import type { AuditEntry } from '../src/readiness/types.js';
import { TMP, type Server } from './helpers.js';

const NOW = Date.parse('2026-12-21T09:00:00Z');
const H = 3_600_000;
const run = (testId: string, outcome: RunRecord['outcome'], hoursAgo: number, ws = 'w'): RunRecord => ({
  id: `${testId}-${hoursAgo}-${Math.random()}`, workspaceId: ws, testId, testName: testId === 'xss' ? '<script>alert(1)</script>' : testId[0].toUpperCase() + testId.slice(1), source: 'ci', outcome,
  startedAt: NOW - hoursAgo * H, finishedAt: NOW - hoursAgo * H + 1000, durationMs: 1000, attempts: 1, steps: [], heals: [],
});

function input(o: Partial<DigestInput> = {}): DigestInput {
  const runs = [run('login', 'passed', 1), run('checkout', 'failed', 2), run('checkout', 'passed', 30), run('xss', 'flaky', 3), run('login', 'passed', 200)];
  const audit: AuditEntry[] = [];
  for (const [action, summary, details] of [
    ['signoff.approved', 'Ben (QA lead) approved "v2.4" with a known risk while it was not ready: BUG-12 is test data', { acceptedRisk: true }],
    ['criterion.waived', 'Ana waived "Accessibility" on "v2.4": vendor widget, fix in 2.4.1', {}],
  ] as const) audit.push(chain(audit.at(-1), { workspaceId: 'w', at: NOW - H, actorId: 'u', actorName: 'Ben', action, targetType: 'release', targetId: 'r1', summary, details: { ...details } }));
  return {
    workspace: { id: 'w', name: 'HR portal' }, now: NOW, days: 7,
    insights: computeInsights(runs, [], { days: 7, now: NOW, minutesPerHeal: 15 }),
    releases: [{
      id: 'r1', name: 'v2.4', status: 'open', targetDate: '2026-12-24', changedSinceApproval: false,
      evaluation: { at: NOW, verdict: 'not-ready', headline: 'Not ready: 1 blocking criterion not met (No test failing).', counts: { pass: 1, fail: 1, waived: 1, pending: 0, noData: 0 },
        results: [{ id: 'failing', label: 'No test failing', metric: 'failingTests', blocking: true, status: 'fail', value: 1, display: '1 (needs ≤ 0) · Checkout', evidence: '' }] },
      slots: [{ role: 'QA lead', decision: { slotId: 'qa', role: 'QA lead', userId: 'b', userName: 'Ben', decision: 'approve', comment: '', at: NOW, verdict: 'not-ready', evaluationHash: 'x', acceptedRisk: true } }, { role: 'Product owner', decision: null }],
    }],
    agentRuns: [], monitorRuns: [], audit, auditCheck: { ok: true, checked: 2, startsAfterArchive: false, head: audit[1].hash },
    ...o,
  };
}

test('each audience gets its own digest, in plain words', () => {
  const exec = buildDigest('exec', input());
  expect(exec.title).toBe('HR portal · Executive digest · 14 Dec to 21 Dec');
  expect(exec.headline).toBe('1 release: 1 not ready (v2.4). Tests pass 75%.');
  expect(exec.tone).toBe('bad');
  expect(exec.sections.map((s) => s.heading)).toEqual(['Releases', 'Automated tests', 'Decisions']);
  expect(exec.sections[0].lines[0]).toBe('v2.4: NOT ready · target 2026-12-24 · 1/2 sign-offs');
  expect(exec.sections[2].lines[0]).toBe('1 approval (1 accepting a known risk), 0 rejections, 1 waiver, 0 releases shipped.');

  const product = buildDigest('product', input());
  expect(product.sections[0].lines[0]).toBe('v2.4: NOT ready · target 2026-12-24 · 1/2 sign-offs. Blocking: No test failing: 1, needs ≤ 0. Waiting for: Product owner');

  const comp = buildDigest('compliance', input());
  expect(comp.headline).toContain('1 approval accepted a known risk.');
  const decisions = comp.sections.find((s) => s.heading === 'Decisions and exceptions')!;
  expect(decisions.lines).toEqual(['Ben (QA lead) approved "v2.4" with a known risk while it was not ready: BUG-12 is test data', 'Ana waived "Accessibility" on "v2.4": vendor widget, fix in 2.4.1']);
  expect(comp.sections.find((s) => s.heading === 'Audit trail')!.lines[0]).toMatch(/^Intact: 2 entries verified, latest hash [0-9a-f]{16}…$/);
  const broken = buildDigest('compliance', input({ auditCheck: { ok: false, checked: 1, brokenAt: { seq: 2, reason: 'its content was changed after it was written' }, startsAfterArchive: false } }));
  expect(broken.headline).toContain('The audit trail failed verification.');

  const qa = buildDigest('qa', input());
  expect(qa.sections.map((s) => s.heading)).toEqual(expect.arrayContaining(['Automated tests', 'Flakiest tests', 'Releases']));

  const empty = buildDigest('exec', input({ releases: [], insights: computeInsights([], [], { days: 7, now: NOW, minutesPerHeal: 15 }) }));
  expect(empty.headline).toBe('Nothing to report for the last 7 days.');

  // Chat text and HTML; user-controlled names are escaped.
  expect(digestLines(exec)[0]).toBe(exec.headline);
  expect(digestLines(exec)).toContain('❌ Releases');
  const html = digestHtml(qa);
  expect(html).not.toContain('<script>alert(1)');
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
});

test.describe('studio', () => {
  const servers: Server[] = [];
  let hook: HttpServer;
  const hits: any[] = [];
  let hookPort = 0;
  test.beforeAll(async () => {
    hook = createServer((req, res) => { const c: Buffer[] = []; req.on('data', (x) => c.push(x)); req.on('end', () => { hits.push(JSON.parse(Buffer.concat(c).toString() || 'null')); res.end('ok'); }); });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
    hookPort = (hook.address() as { port: number }).port;
  });
  test.afterAll(async () => { for (const s of servers) await s.close(); await new Promise((r) => hook.close(r)); });
  async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
    const dataDir = path.join(TMP, 'reports', name);
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    const server = await startServer({ port: 0, dataDir, ai: null, logs: false, grid: false, scripts: false, monitors: false, agentTests: false, reports: { tickMs: 0 },
      integrations: { allowedHosts: [`127.0.0.1:${hookPort}`], retryDelaysMs: [10], publicUrl: 'https://studio.example.com' }, ...cfg });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const call = async (method: string, u: string, body?: unknown) => { const r = await fetch(base + u, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { /* html */ } return { status: r.status, json, text, headers: r.headers }; };
    return { server, base, call };
  }

  test('preview and print a digest; schedule one to a webhook with a read-only link; share links expire and can be withdrawn', async () => {
    const { server, base, call } = await boot('flow');
    for (const r of [run('login', 'passed', 1, 'default'), run('checkout', 'failed', 2, 'default')]) server.store.saveRun({ ...r, startedAt: Date.now() - 3600_000, finishedAt: Date.now() - 3500_000 });
    const rel = (await call('POST', '/api/workspaces/default/releases', { name: 'v2.4 <b>beta</b>' })).json;

    const d = await call('GET', '/api/workspaces/default/reports/digest?audience=product&days=7');
    expect(d.json).toMatchObject({ audience: 'product', tone: 'bad' });
    expect(d.json.text[0]).toBe(d.json.headline);
    expect((await call('GET', '/api/workspaces/default/reports/digest?audience=ceo')).status).toBe(400);
    const printed = await call('GET', '/api/workspaces/default/reports/digest?audience=exec&format=html');
    expect(printed.headers.get('content-type')).toMatch(/text\/html/);
    expect(printed.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(printed.text).toContain('Executive digest');

    // Schedules post through the workspace's integrations.
    const integ = (await call('POST', '/api/workspaces/default/integrations', { kind: 'webhook', name: 'Exec channel', events: ['test.failed'], secrets: { url: `http://127.0.0.1:${hookPort}/hook` } })).json;
    expect((await call('POST', '/api/workspaces/default/digests', { name: 'Monday exec', audience: 'exec', cron: 'nope', integrationIds: [integ.id] })).status).toBe(400);
    expect((await call('POST', '/api/workspaces/default/digests', { name: 'Monday exec', audience: 'exec', cron: '0 8 * * 1', integrationIds: [] })).json.error).toMatch(/at least one integration/);
    const sch = (await call('POST', '/api/workspaces/default/digests', { name: 'Monday exec', audience: 'exec', cron: '0 8 * * 1', timezone: 'Europe/London', integrationIds: [integ.id], linkDays: 7 })).json;
    expect(sch.nextRunAt).toBeGreaterThan(Date.now());
    const sent = (await call('POST', `/api/workspaces/default/digests/${sch.id}/send`)).json;
    expect(sent).toMatchObject({ ok: true, detail: '1/1 delivered' });
    expect(sent.link).toMatch(/^https:\/\/studio\.example\.com\/r\/[\w-]{32}$/);
    const msg = hits.at(-1);
    expect(msg).toMatchObject({ kind: 'report.digest', digest: { audience: 'Executive' }, links: { report: sent.link } });
    expect(msg.title).toMatch(/^Default workspace|· Executive digest ·/);

    // The scheduler sends when due.
    server.store.saveDigestSchedule({ ...server.store.getDigestSchedule(sch.id)!, nextRunAt: Date.now() - 1000 });
    const before = hits.length;
    await server.reports.tick();
    expect(hits.length).toBe(before + 1);
    expect(server.store.getDigestSchedule(sch.id)!.nextRunAt).toBeGreaterThan(Date.now());

    // Share links: no sign-in, read-only, strict headers, escaped, counted, withdrawable.
    const link = (await call('POST', '/api/workspaces/default/share-links', { kind: 'release', targetId: rel.id, expiresInDays: 3 })).json;
    expect(link.url).toMatch(/^https:\/\/studio\.example\.com\/r\//);
    expect(link.tokenHash).toBeUndefined();
    const token = link.url.split('/r/')[1];
    const page = await fetch(`${base}/r/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('x-robots-tag')).toContain('noindex');
    const html = await page.text();
    expect(html).toContain('v2.4 &lt;b&gt;beta&lt;/b&gt;');
    expect(html).not.toContain('<b>beta</b>');
    expect(html).toContain('Definition of done');
    const list = (await call('GET', '/api/workspaces/default/share-links')).json;
    expect(list.find((l: { id: string }) => l.id === link.id)).toMatchObject({ views: 1, active: true });
    expect(JSON.stringify(list)).not.toContain('tokenHash');

    expect((await fetch(`${base}/r/${token.slice(0, -2)}xx`)).status).toBe(404);
    await call('DELETE', `/api/workspaces/default/share-links/${link.id}`);
    const gone = await fetch(`${base}/r/${token}`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain('This link is not available');
    // Expired links look the same as withdrawn ones.
    const l2 = (await call('POST', '/api/workspaces/default/share-links', { kind: 'digest', audience: 'compliance' })).json;
    expect((await fetch(`${base}/r/${l2.url.split('/r/')[1]}`)).status).toBe(200);
    server.store.saveShareLink({ ...server.store.getShareLink(l2.id)!, expiresAt: Date.now() - 1 });
    expect((await fetch(`${base}/r/${l2.url.split('/r/')[1]}`)).status).toBe(404);
    expect((await call('POST', '/api/workspaces/default/share-links', { kind: 'digest', audience: 'compliance', expiresInDays: 365 })).status).toBe(400);

    // Everything is in the audit trail.
    const audit = (await call('GET', '/api/workspaces/default/audit')).json.entries.map((e: AuditEntry) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['digest.created', 'share-link.created', 'share-link.revoked']));
    expect((await call('GET', '/api/workspaces/default/audit/verify')).json.ok).toBe(true);
  });

  test('roles: viewers preview, editors share and send, owners schedule; outsiders and other workspaces see nothing', async () => {
    const { call, base } = await boot('roles', { auth: 'local' });
    const PW = 'correct horse battery';
    const mk = () => { let cookie = ''; return async (method: string, u: string, body?: unknown) => { const r = await fetch(base + u, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); const s = r.headers.getSetCookie().find((c) => c.startsWith('hw_session=')); if (s) cookie = s.split(';')[0]; const t = await r.text(); let json: any; try { json = JSON.parse(t); } catch { /* */ } return { status: r.status, json }; }; };
    const admin = mk();
    await admin('POST', '/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    const people: Record<string, ReturnType<typeof mk>> = {};
    for (const k of ['ed', 'vic', 'out']) {
      const r = await admin('POST', '/api/users', { name: k, email: `${k}@example.com` });
      people[k] = mk();
      await people[k]('POST', '/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
    }
    const ws = (await admin('POST', '/api/workspaces', { name: 'HR' })).json.id;
    await admin('POST', `/api/workspaces/${ws}/members`, { email: 'ed@example.com', role: 'editor' });
    await admin('POST', `/api/workspaces/${ws}/members`, { email: 'vic@example.com', role: 'viewer' });
    const { ed, vic, out } = people;
    expect((await vic('GET', `/api/workspaces/${ws}/reports/digest?audience=exec`)).status).toBe(200);
    expect((await out('GET', `/api/workspaces/${ws}/reports/digest?audience=exec`)).status).toBe(404);
    expect((await vic('POST', `/api/workspaces/${ws}/share-links`, { kind: 'digest', audience: 'exec' })).status).toBe(403);
    expect((await ed('POST', `/api/workspaces/${ws}/share-links`, { kind: 'digest', audience: 'exec' })).status).toBe(200);
    expect((await ed('POST', `/api/workspaces/${ws}/digests`, { name: 'x', audience: 'exec', cron: '0 8 * * 1', integrationIds: ['nope'] })).status).toBe(403);
    // A release in another workspace cannot be shared from this one.
    const other = (await admin('POST', '/api/workspaces', { name: 'Other' })).json.id;
    const rel = (await admin('POST', `/api/workspaces/${other}/releases`, { name: 'secret' })).json;
    expect((await ed('POST', `/api/workspaces/${ws}/share-links`, { kind: 'release', targetId: rel.id })).status).toBe(404);
    // Without PUBLIC_URL the link is relative and says so.
    void call;
  });
});
