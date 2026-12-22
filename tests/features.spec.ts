/**
 * Feature switches: the recommended defaults, who may change them, features
 * that need others, workspaces from before the switches keeping what they use,
 * and the server refusing (or pausing) what is off while saved tests still run.
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { FEATURES, featureDef, type FeatureId, type WorkspaceFeaturesView } from '../src/features/catalog.js';
import { featureDefaultsFromEnv } from '../src/features/service.js';
import { DEFAULT_EXTENSION_ORIGINS } from '../src/server/recordings.js';
import type { Action, TestCase } from '../src/model/actions.js';
import { FakeAi } from './fake-ai.js';
import { TMP, type Server } from './helpers.js';

const servers: Server[] = [];
async function boot(name: string, cfg: Partial<ServerConfig> = {}, fresh = true) {
  const dataDir = path.join(TMP, `features-${name}`);
  if (fresh) rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, featureDefaults: 'recommended', scripts: { executor: 'local', tickMs: 0 }, ...cfg });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  let cookie: string | undefined;
  const call = async <T = any>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) cookie = set.split(';')[0];
    return { status: res.status, json: await res.json().catch(() => undefined) as T };
  };
  const set = (features: Partial<Record<FeatureId, boolean>>, ws = 'default') => call<WorkspaceFeaturesView>('PUT', `/api/workspaces/${ws}/features`, { features });
  return { server, base, call, set, dataDir };
}
test.afterAll(async () => { await Promise.all(servers.map((s) => s.close())); });

const by = (v: WorkspaceFeaturesView) => Object.fromEntries(v.features.map((f) => [f.id, f]));
const nav = (url: string): Action => ({ id: 's1', type: 'navigate', url, timestamp: 1, pageAlias: 'page', metadata: { url } });

test('the catalog is consistent: known needs, no cycles, a default never waits for something off', () => {
  expect(new Set(FEATURES.map((f) => f.id)).size).toBe(FEATURES.length);
  const visit = (id: FeatureId, seen: FeatureId[]) => {
    expect(seen).not.toContain(id);
    for (const n of featureDef(id)!.needs ?? []) { expect(featureDef(n), n).toBeTruthy(); visit(n, [...seen, id]); }
  };
  for (const f of FEATURES) {
    visit(f.id, []);
    if (f.default) for (const n of f.needs ?? []) expect(featureDef(n)!.default, `${f.id} needs ${n}`).toBe(true);
  }
  expect(featureDefaultsFromEnv({})).toBe('recommended');
  expect(featureDefaultsFromEnv({ FEATURES_DEFAULT: 'ALL' })).toBe('all');
  expect(() => featureDefaultsFromEnv({ FEATURES_DEFAULT: 'some' })).toThrow(/recommended or all/);
});

test('a new workspace gets the recommended set, and the server refuses what is off', async () => {
  const { call, set } = await boot('defaults');
  const f = by((await call<WorkspaceFeaturesView>('GET', '/api/workspaces/default/features')).json);
  for (const d of FEATURES.filter((x) => !x.server)) expect(f[d.id].on, d.id).toBe(d.default);
  expect(f.ai.setup).toMatch(/provider and key/);

  for (const p of ['monitors', 'suites', 'agent-tests', 'log-sources', 'readiness', 'releases', 'audit', 'digests', 'share-links', 'defect-style', 'ai/judging']) {
    const r = await call('GET', `/api/workspaces/default/${p}`);
    expect(r.status, p).toBe(403);
    expect(r.json.error).toMatch(/turned off in this workspace\. An owner can turn it on under Features/);
  }
  for (const p of ['planner', 'insights', 'bugs', 'integrations', 'environments', 'flows', 'exceptions', 'runs', 'ai']) expect((await call('GET', `/api/workspaces/default/${p}`)).status, p).toBe(200);

  expect((await set({ monitors: true, dashboard: false })).status).toBe(200);
  expect((await call('GET', '/api/workspaces/default/monitors')).status).toBe(200);
  expect((await call('GET', '/api/workspaces/default/insights')).status).toBe(403);
  const act = (await call('GET', '/api/workspaces/default/activity')).json;
  expect(act.find((e: any) => e.action === 'features.changed').details).toEqual({ monitors: true, dashboard: false });

  const reset = await call<WorkspaceFeaturesView>('PUT', '/api/workspaces/default/features', { reset: true });
  expect(by(reset.json).monitors.on).toBe(false);
  expect(by(reset.json).dashboard.on).toBe(true);
});

test('turning a feature on brings what it needs; turning that off pauses it without losing the choice', async () => {
  const { call, set } = await boot('needs', { ai: new FakeAi() });
  await set({ ai: false });
  let f = by((await set({ jury: true })).json);
  expect([f.jury.on, f.ai.on, f.agents.on]).toEqual([true, true, true]);
  f = by((await set({ ai: false })).json);
  expect(f.jury).toMatchObject({ on: false, chosen: true, waitingFor: ['ai'] });
  expect(f.heal).toMatchObject({ on: false, chosen: true });
  expect((await call('GET', '/api/ai/status?workspace=default')).json).toMatchObject({ enabled: false, model: null });
  f = by((await set({ ai: true })).json);
  expect([f.jury.on, f.heal.on]).toEqual([true, true]);
  expect((await call('GET', '/api/ai/status?workspace=default')).json.enabled).toBe(true);

  for (const [bad, msg] of [[{ record: false }, /always on/], [{ sso: true }, /runs the server/], [{ nope: true }, /No feature/], [{ grid: 'yes' }, /true or false/], [{ constructor: true }, /No feature/]] as const) {
    const r = await set(bad as never);
    expect(r.status).toBe(400);
    expect((r.json as any).error).toMatch(msg);
  }
  expect((await call('PUT', '/api/workspaces/default/features', [])).status).toBe(400);
});

test('only owners change features; members read them; outsiders learn nothing', async () => {
  const { call, base, server } = await boot('roles', { auth: 'local', setupToken: undefined });
  await call('POST', '/api/auth/setup', { name: 'Ana', email: 'ana@example.com', password: 'correct horse battery' });
  const ws = (await call('POST', '/api/workspaces', { name: 'Shop' })).json.id;
  const join = async (email: string, role?: string) => {
    const u = (await call('POST', '/api/users', { name: email, email })).json;
    if (role) expect((await call('POST', `/api/workspaces/${ws}/members`, { email, role })).status).toBe(200);
    const res = await fetch(`${base}/api/auth/accept-invite`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: u.inviteCode, password: 'correct horse battery' }) });
    const cookie = res.headers.getSetCookie()[0].split(';')[0];
    return (method: string, url: string, body?: unknown) => fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  };
  const ed = await join('ed@example.com', 'editor');
  const vi = await join('vi@example.com', 'viewer');
  const out = await join('out@example.com');
  expect((await (await ed('GET', `/api/workspaces/${ws}/features`)).json()).canChange).toBe(false);
  expect((await ed('PUT', `/api/workspaces/${ws}/features`, { features: { grid: true } })).status).toBe(403);
  expect((await vi('GET', `/api/workspaces/${ws}/features`)).status).toBe(200);
  expect((await out('GET', `/api/workspaces/${ws}/features`)).status).toBe(404);
  // A feature that is off does not reveal the workspace to outsiders.
  expect((await ed('GET', `/api/workspaces/${ws}/monitors`)).status).toBe(403);
  expect((await out('GET', `/api/workspaces/${ws}/monitors`)).status).toBe(404);
  // One workspace's choices do not touch another's.
  await call('PUT', `/api/workspaces/${ws}/features`, { features: { monitors: true } });
  expect((await ed('GET', `/api/workspaces/${ws}/monitors`)).status).toBe(200);
  expect((await call('GET', '/api/workspaces/default/monitors')).status).toBe(403);
  // Choices go with the workspace.
  expect((await call('DELETE', `/api/workspaces/${ws}`)).status).toBe(200);
  expect(server.store.getWorkspaceFeatures(ws)).toBeUndefined();
});

test('a feature turned off for the server cannot be turned on', async () => {
  const { call, set } = await boot('server-off', { monitors: false, planner: false, scripts: false });
  const f = by((await call<WorkspaceFeaturesView>('GET', '/api/workspaces/default/features')).json);
  expect(f.planner).toMatchObject({ on: false, unavailable: true });
  expect((await set({ monitors: true })).status).toBe(400);
  expect(f.accounts.on).toBe(false);
});

test('workspaces from before the switches keep what they already use', async () => {
  const old = await boot('upgrade', { featureDefaults: 'all' });
  const t = (await old.call('POST', '/api/tests', { name: 'Phone', actions: [], device: { name: 'Pixel 7' }, network: [{ id: 'n1', url: '**/ads/**', action: 'block' }] })).json as TestCase;
  expect(t.device?.name).toBe('Pixel 7');
  expect((await old.call('POST', '/api/workspaces/default/releases', { name: 'v1' })).status).toBe(200);
  expect((await old.call('POST', '/api/workspaces/default/share-links', { kind: 'digest', audience: 'exec' })).status).toBe(200);
  await old.server.close();
  servers.splice(servers.indexOf(old.server), 1);

  const now = await boot('upgrade', {}, false);
  let f = by((await now.call<WorkspaceFeaturesView>('GET', '/api/workspaces/default/features')).json);
  for (const id of ['phones', 'network', 'readiness', 'digests'] as const) expect(f[id].on, id).toBe(true);
  for (const id of ['monitors', 'scripts', 'a11y', 'native', 'logs'] as const) expect(f[id].on, id).toBe(false);
  // Asked once: an owner's later "off" survives a restart although the data is still there.
  await now.set({ phones: false });
  await now.server.close();
  servers.splice(servers.indexOf(now.server), 1);
  const again = await boot('upgrade', {}, false);
  f = by((await again.call<WorkspaceFeaturesView>('GET', '/api/workspaces/default/features')).json);
  expect([f.phones.on, f.network.on]).toEqual([false, true]);
});

test('saved tests keep running; new uses of an off feature are refused', async () => {
  const { call, base, set, server } = await boot('runs');
  const url = `${base}/fixtures/index.html`;
  const phone = (await call('POST', '/api/tests', { name: 'On a phone', actions: [nav(url)], device: { name: 'Pixel 7' } })).json as TestCase;
  const finished = async (id: string) => {
    await expect.poll(async () => (await call('GET', `/api/executions/${id}`)).json.status, { timeout: 30_000 }).toMatch(/passed|failed/);
    return (await call('GET', `/api/executions/${id}`)).json;
  };
  const r = await call('POST', `/api/tests/${phone.id}/run`, {});
  expect(r.status).toBe(200);
  expect(await finished(r.json.executionId)).toMatchObject({ status: 'passed', device: expect.stringContaining('Pixel 7') });

  for (const options of [{ device: 'iPhone 15' }, { accessibility: { mode: 'pages' } }, { engine: 'webdriver' }]) {
    const x = await call('POST', `/api/tests/${phone.id}/run`, { options });
    expect(x.status, JSON.stringify(options)).toBe(403);
  }
  await set({ retries: false, browsers: false, doctor: false, export: false, bugs: false, ci: false });
  expect((await call('POST', `/api/tests/${phone.id}/run`, { options: { testRetries: 1 } })).status).toBe(403);
  expect((await call('POST', `/api/tests/${phone.id}/run`, { options: { browser: 'firefox' } })).status).toBe(403);
  expect((await call('POST', `/api/tests/${phone.id}/quarantine`, {})).status).toBe(403);
  expect((await call('DELETE', `/api/tests/${phone.id}/quarantine`)).status).toBe(200);
  expect((await call('GET', `/api/tests/${phone.id}/lint`)).status).toBe(403);
  expect((await call('GET', '/api/lint')).status).toBe(403);
  expect((await call('GET', `/api/tests/${phone.id}/export?format=cypress`)).status).toBe(403);
  expect((await fetch(`${base}/api/tests/${phone.id}/export`)).status).toBe(200);
  expect((await call('GET', `/api/runs/${r.json.executionId}/bug-report`)).status).toBe(403);
  expect((await call('POST', '/api/workspaces/default/runs', {})).status).toBe(403);
  expect((await call('GET', '/api/workspaces/default/runs')).status).toBe(200);
  // Recording on a phone needs the feature, except to re-record a test that is already on that phone.
  expect((await call('POST', '/api/sessions', { url, device: { name: 'iPhone 15' } })).status).toBe(403);
  const s = await call('POST', '/api/sessions', { url, testId: phone.id });
  expect(s.status).toBe(200);
  await server.sessions.get(s.json.id)!.stop();
});

test('the extension, the grid, alerts, shared links and schedules all respect their switch', async () => {
  const hits: string[] = [];
  const hook = http.createServer((req, res) => { hits.push(req.url!); res.end('ok'); });
  await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(hook.address() as { port: number }).port}`;
  const { call, base, set, server } = await boot('off', { integrations: { allowedHosts: [host] }, reports: { tickMs: 0 }, monitors: { tickMs: 0 } });
  try {
    // Extension
    const origin = { origin: DEFAULT_EXTENSION_ORIGINS[0] };
    const rec = { name: 'From Chrome', startUrl: 'https://example.com/', actions: [nav('https://example.com/')], recorder: { name: 'chrome-extension', version: '1' } };
    expect((await call('GET', '/api/recorder/config', undefined, origin)).json).toMatchObject({ defaultWorkspaceId: null, workspaces: [{ canRecord: false }] });
    expect((await call('POST', '/api/workspaces/default/recordings', rec, origin)).status).toBe(403);
    await set({ extension: true });
    expect((await call('GET', '/api/recorder/config', undefined, origin)).json.defaultWorkspaceId).toBe('default');
    expect((await call('POST', '/api/workspaces/default/recordings', rec, origin)).status).toBe(200);

    // Grid: refused when off; script suites keep it open for their own browsers.
    const open = () => call('POST', '/wd/hub/session', { capabilities: { alwaysMatch: { browserName: 'no-such-browser' } } });
    expect((await open()).json.value.message).toMatch(/Grid is turned off/);
    await set({ scripts: true });
    expect((await open()).json.value.message).not.toMatch(/turned off/);

    // Alerts
    const i = await call('POST', '/api/workspaces/default/integrations', { kind: 'webhook', name: 'Hook', config: {}, secrets: { url: `http://${host}/hook` }, events: ['test.failed'], filters: { sources: ['studio'] } });
    expect(i.status, JSON.stringify(i.json)).toBe(200);
    const failing = (id: string) => ({ id, workspaceId: 'default', testId: 't', testName: 'T', source: 'studio' as const, outcome: 'failed' as const, startedAt: Date.now(), finishedAt: Date.now(), durationMs: 1, attempts: 1, steps: [], heals: [] });
    await set({ alerts: false });
    server.alerts!.onRuns('default', [failing('a')]);
    await server.alerts!.idle();
    expect(hits).toHaveLength(0);
    await set({ alerts: true });
    server.alerts!.onRuns('default', [failing('b')]);
    await server.alerts!.idle();
    expect(hits).toHaveLength(1);

    // Shared links stop opening, and open again later.
    await set({ digests: true });
    const link = (await call('POST', '/api/workspaces/default/share-links', { kind: 'digest', audience: 'exec' })).json;
    const page = base + new URL(link.url, base).pathname;
    expect((await fetch(page)).status).toBe(200);
    await set({ digests: false });
    expect((await fetch(page)).status).toBe(404);
    await set({ digests: true });
    expect((await fetch(page)).status).toBe(200);

    // Schedules: a due monitor is skipped, with the reason, instead of run.
    await set({ monitors: true });
    const m = await call('POST', '/api/workspaces/default/monitors', { name: 'Home', target: { kind: 'http', url: `${base}/fixtures/index.html` }, load: { iterations: 1, concurrency: 1 }, locations: ['local'], schedules: [{ cron: '* * * * *', timezone: 'UTC', enabled: true }] });
    expect(m.status, JSON.stringify(m.json)).toBe(200);
    const due = () => { const x = server.store.getMonitor(m.json.id)!; server.store.saveMonitor({ ...x, schedules: x.schedules.map((q) => ({ ...q, nextRunAt: Date.now() - 1000 })) }); server.monitors!.tick(); return server.store.getMonitor(m.json.id)!.schedules[0]; };
    await set({ monitors: false });
    const skipped = due();
    expect(skipped.lastSkip?.reason).toMatch(/turned off/);
    expect(skipped.nextRunAt).toBeGreaterThan(Date.now());
    expect(server.store.listMonitorRuns({ workspaceId: 'default' })).toHaveLength(0);
    await set({ monitors: true });
    due();
    expect(server.store.listMonitorRuns({ workspaceId: 'default' })).toHaveLength(1);
  } finally { hook.closeAllConnections(); hook.close(); }
});
