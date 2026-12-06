/**
 * Environment profiles (dev / staging / production): the same recorded test
 * runs on another site with that environment's variables and secrets. Covers
 * roles, secret handling (write-only, sealed at rest), protected environments,
 * studio runs, the CI runner (--env), run history and the Environments page.
 *
 * "Two sites" are the studio's own demo pages reached as 127.0.0.1 (where the
 * test was recorded) and localhost (the environment's base URL).
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { main } from '../src/cli/main.js';
import { pickEnvironment, readEnvFile } from '../src/envs/file.js';
import { applyEnvironment, missingSecrets } from '../src/envs/apply.js';
import type { Action, ElementTarget, Execution, TestCase } from '../src/model/actions.js';
import type { RunReport } from '../src/ci/types.js';
import { ROOT, TMP, type Server } from './helpers.js';

const PW = 'correct horse battery';
const SECRET = 's3cret!';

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

const servers: Server[] = [];
test.afterAll(async () => { for (const s of servers) await s.close(); });

async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'envs-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false, ...cfg });
  servers.push(server);
  return { server, dataDir, base: `http://localhost:${server.port}` };
}

const css = (sel: string, tag = 'input'): ElementTarget => ({ tagName: tag, selectors: [{ strategy: 'css', value: sel, score: 50 }] });
/** Login on the demo site: username from ${user}, password a masked secret, lands on the dashboard. */
function loginTest(origin: string): Omit<TestCase, 'id' | 'createdAt' | 'updatedAt' | 'projectId'> {
  const m = { url: `${origin}/fixtures/login.html` };
  const actions = [
    { id: 's1', type: 'navigate', url: `${origin}/fixtures/login.html`, timestamp: 0, pageAlias: 'page', metadata: m },
    { id: 's2', type: 'fill', target: css('#u'), value: '${user}', timestamp: 0, pageAlias: 'page', metadata: m },
    { id: 's3', type: 'fill', target: css('#p'), value: '••••', secretVariable: 'PASSWORD', timestamp: 0, pageAlias: 'page', metadata: m },
    { id: 's4', type: 'click', target: css('button[type=submit]', 'button'), timestamp: 0, pageAlias: 'page', metadata: m },
    { id: 's5', type: 'assert', assertion: { kind: 'url', expected: 'dashboard\\.html', regex: true }, timestamp: 0, pageAlias: 'page', metadata: m },
  ] as Action[];
  return { name: 'Sign in', viewport: { width: 1000, height: 700 }, variables: { user: 'nobody' }, actions, startUrl: m.url };
}

async function runAndWait(c: Client, testId: string, options: Record<string, unknown>): Promise<Execution> {
  const r = await c.post(`/api/tests/${testId}/run`, { options: { stepTimeoutMs: 4000, stepRetries: 0, screenshots: 'off', ...options } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const e = (await c.get<Execution>(`/api/executions/${r.json.executionId}`)).json;
    if (e.status !== 'running' && e.status !== 'queued') return e;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('run did not finish');
}

test('applyEnvironment swaps the recorded origin and layers variables; the test itself is untouched', () => {
  const t = { ...loginTest('http://127.0.0.1:1234'), id: 't', projectId: 'p', createdAt: 0, updatedAt: 0 } as TestCase;
  const env = { id: 'e', name: 'staging', baseUrl: 'https://staging.example.com', variables: { user: 'qa', plan: 'trial' }, secrets: { PASSWORD: 'x' } };
  const { test: moved, variables } = applyEnvironment(t, env, { plan: 'pro' });
  expect((moved.actions[0] as { url: string }).url).toBe('https://staging.example.com/fixtures/login.html');
  expect(moved.actions[1].metadata.url).toBe('https://staging.example.com/fixtures/login.html');
  expect((t.actions[0] as { url: string }).url).toBe('http://127.0.0.1:1234/fixtures/login.html');
  expect(variables).toEqual({ user: 'qa', plan: 'pro' }); // run variables win over the environment's
  expect(missingSecrets(t, env)).toEqual([]);
  expect(missingSecrets(t, { ...env, secrets: {} })).toEqual(['PASSWORD']);
  expect(missingSecrets(t, { ...env, secrets: {} }, { PASSWORD: 'from-ci' })).toEqual([]);
  expect(applyEnvironment(t, undefined, { a: '1' })).toEqual({ test: t, variables: { a: '1' } });
});

test('roles, validation, and secrets that are write-only and sealed at rest', async () => {
  const { base, dataDir } = await boot('roles', { auth: 'local', encryptAtRest: false });
  const admin = new Client(base);
  expect((await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW })).status).toBe(200);
  const people: Record<string, Client> = {};
  for (const k of ['own', 'ed', 'vic', 'out']) {
    const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
    const c = new Client(base);
    expect((await c.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
    people[k] = c;
  }
  const ws = (await admin.post('/api/workspaces', { name: 'Shop' })).json.id as string;
  await admin.post(`/api/workspaces/${ws}/members`, { email: 'own@example.com', role: 'owner' });
  await admin.post(`/api/workspaces/${ws}/members`, { email: 'ed@example.com', role: 'editor' });
  await admin.post(`/api/workspaces/${ws}/members`, { email: 'vic@example.com', role: 'viewer' });
  const { own, ed, vic, out } = people;
  const url = `/api/workspaces/${ws}/environments`;

  // validation
  expect((await ed.post(url, {})).status).toBe(400);
  expect((await ed.post(url, { name: 'x', baseUrl: 'ftp://a' })).json.error).toMatch(/http/);
  expect((await ed.post(url, { name: 'x', baseUrl: 'https://u:p@a.com' })).json.error).toMatch(/secrets/);
  expect((await ed.post(url, { name: 'x', variables: { 'bad name': '1' } })).status).toBe(400);
  // who may add
  expect((await vic.post(url, { name: 'staging' })).status).toBe(403);
  expect((await out.post(url, { name: 'staging' })).status).toBe(404);
  const created = await ed.post(url, { name: 'staging', baseUrl: 'https://staging.example.com/any/path', variables: { user: 'qa' }, secrets: { PASSWORD: 'hunter2-staging' }, isDefault: true });
  expect(created.status, JSON.stringify(created.json)).toBe(200);
  const env = created.json;
  expect(env).toMatchObject({ name: 'staging', baseUrl: 'https://staging.example.com', isDefault: true, secretHints: { PASSWORD: '••••ging' } });
  expect(JSON.stringify(env)).not.toContain('hunter2');
  expect((await ed.post(url, { name: 'Staging' })).json.error).toMatch(/already/);
  // viewers can see, never secrets
  const seen = await vic.get(url);
  expect(seen.json).toHaveLength(1);
  expect(JSON.stringify(seen.json)).not.toContain('hunter2');
  // only one default
  const dev = (await ed.post(url, { name: 'dev', baseUrl: 'http://localhost:5173', isDefault: true })).json;
  const list = (await ed.get(url)).json as Array<{ id: string; isDefault?: boolean }>;
  expect(list.filter((e) => e.isDefault).map((e) => e.id)).toEqual([dev.id]);
  // protecting needs an owner, and then only owners may change it
  expect((await ed.patch(`${url}/${env.id}`, { protected: true })).status).toBe(403);
  expect((await own.patch(`${url}/${env.id}`, { protected: true, color: 'red' })).status).toBe(200);
  expect((await ed.patch(`${url}/${env.id}`, { variables: {} })).status).toBe(403);
  expect((await ed.del(`${url}/${env.id}`)).status).toBe(403);
  // secret replace + remove
  const upd = await own.patch(`${url}/${env.id}`, { secrets: { PASSWORD: 'a-much-longer-new-secret', TOKEN: 'tok-123456789' } });
  expect(upd.json.secretHints).toEqual({ PASSWORD: '••••cret', TOKEN: '••••6789' });
  const rem = await own.patch(`${url}/${env.id}`, { secrets: { TOKEN: '' } });
  expect(Object.keys(rem.json.secretHints)).toEqual(['PASSWORD']);
  // CI export: names the CI variable, never the value
  const exp = await ed.get(`${url}/export`);
  expect(exp.json.environments.find((e: { name: string }) => e.name === 'staging')).toMatchObject({ baseUrl: 'https://staging.example.com', protected: true, secrets: { PASSWORD: 'STAGING_PASSWORD' } });
  expect(JSON.stringify(exp.json)).not.toContain('longer-new-secret');
  expect((await vic.get(`${url}/export`)).status).toBe(403);
  // sealed at rest even with db.json encryption off
  await new Promise((r) => setTimeout(r, 200));
  const raw = readFileSync(path.join(dataDir, 'db.json'), 'utf8');
  expect(raw).toContain('"environments"');
  expect(raw).not.toContain('longer-new-secret');
  expect(raw).not.toContain('hunter2');
  // activity trail records changes without values
  const act = JSON.stringify((await own.get(`/api/workspaces/${ws}/activity`)).json);
  expect(act).toContain('environment.updated');
  expect(act).not.toContain('longer-new-secret');
});

test('studio runs: the same test passes in an environment, protected ones need confirmation, history records it', async () => {
  const { server, base } = await boot('run');
  const c = new Client(base);
  const recordedOn = `http://127.0.0.1:${server.port}`;
  const t = (await c.post('/api/tests', loginTest(recordedOn))).json as TestCase;
  const url = `/api/workspaces/${t.projectId}/environments`;

  // On the recorded site with the test's own variables it cannot sign in (no secret, wrong user).
  const plain = await runAndWait(c, t.id, {});
  expect(plain.status).toBe('failed');
  expect(plain.environment).toBeUndefined();
  expect(plain.steps[2].error).toMatch(/Secret PASSWORD is not available/);

  const env = (await c.post(url, { name: 'local', baseUrl: base, variables: { user: 'test-user' }, secrets: { PASSWORD: SECRET }, color: 'green' })).json;
  // preview: what changes
  const pv = (await c.get(`/api/tests/${t.id}/environments/${env.id}/preview`)).json;
  expect(pv).toMatchObject({ recordedOn, runsOn: base, missingSecrets: [], urls: [{ step: 1, from: `${recordedOn}/fixtures/login.html`, to: `${base}/fixtures/login.html` }] });
  expect(pv.variables).toEqual([{ name: 'user', value: 'test-user', from: 'environment' }]);

  const ok = await runAndWait(c, t.id, { environment: 'local' });
  expect(ok.status, JSON.stringify(ok.steps)).toBe('passed');
  expect(ok.environment).toEqual({ id: env.id, name: 'local', baseUrl: base });
  expect(JSON.stringify(ok.logs)).not.toContain(SECRET);
  expect(ok.logs.some((l) => l.message.includes('Environment: local'))).toBe(true);
  // the saved test still points at where it was recorded
  expect(((await c.get(`/api/tests/${t.id}`)).json.actions[0] as { url: string }).url).toBe(`${recordedOn}/fixtures/login.html`);

  // default environment is used when a run names none; '' forces the recorded site
  await c.patch(`${url}/${env.id}`, { isDefault: true });
  expect((await runAndWait(c, t.id, {})).environment?.name).toBe('local');
  expect((await runAndWait(c, t.id, { environment: '' })).environment).toBeUndefined();

  // protected: refuse without confirmation
  await c.patch(`${url}/${env.id}`, { protected: true });
  const refused = await c.post(`/api/tests/${t.id}/run`, { options: { environment: env.id } });
  expect(refused.status).toBe(409);
  expect(refused.json.error).toMatch(/protected/);
  expect((await runAndWait(c, t.id, { environment: env.id, confirmProtected: true })).status).toBe('passed');
  expect((await c.post(`/api/tests/${t.id}/run`, { options: { environment: 'nope' } })).json.error).toMatch(/No environment "nope"/);

  // run history carries the environment name
  await new Promise((r) => setTimeout(r, 200));
  const runs = server.store.listRuns({ workspaceId: t.projectId });
  expect(runs.filter((r) => r.environment === 'local').length).toBeGreaterThanOrEqual(3);
});

test('CI: --env picks a profile from healwright.environments.json and reads its secrets from CI variables', async () => {
  const { server, base } = await boot('cli');
  const dir = path.join(TMP, 'envs-cli-files');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const recordedOn = `http://127.0.0.1:${server.port}`;
  writeFileSync(path.join(dir, 'login.json'), JSON.stringify({ ...loginTest(recordedOn), id: 'login', projectId: 'shop', createdAt: 0, updatedAt: 0 }));
  const envFile = path.join(dir, 'envs.json');
  writeFileSync(envFile, JSON.stringify({ environments: [
    { name: 'local', baseUrl: base, variables: { user: 'test-user' }, secrets: { PASSWORD: 'LOCAL_PASSWORD' } },
    { name: 'prod', baseUrl: 'https://example.invalid', protected: true },
  ] }));
  const cli = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const out: string[] = []; const err: string[] = [];
    const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const reportDir = path.join(dir, 'report');
  const r = await cli(['run', path.join(dir, 'login.json'), '--env-file', envFile, '--env', 'local', '--report-dir', reportDir, '--step-timeout', '4'], { LOCAL_PASSWORD: SECRET });
  expect(r.code, r.out + r.err).toBe(0);
  expect(r.out).toContain('in local against ' + base);
  const results = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8')) as RunReport;
  expect(results.options).toMatchObject({ environment: 'local', baseUrl: base });
  expect(readFileSync(path.join(reportDir, 'results.json'), 'utf8')).not.toContain(SECRET);

  // missing CI variable: warned, and the masked step fails
  const miss = await cli(['run', path.join(dir, 'login.json'), '--env-file', envFile, '--env', 'local', '--report-dir', reportDir, '--step-timeout', '2']);
  expect(miss.err).toContain('LOCAL_PASSWORD');
  expect(miss.code).toBe(1);
  // config errors exit 2
  expect((await cli(['run', path.join(dir, 'login.json'), '--env-file', envFile, '--env', 'prod'])).err).toMatch(/protected environment; add --confirm-protected/);
  expect((await cli(['run', path.join(dir, 'login.json'), '--env-file', envFile, '--env', 'qa'])).code).toBe(2);
  expect((await cli(['run', path.join(dir, 'login.json'), '--env', 'qa', '--env-file', path.join(dir, 'none.json')])).code).toBe(2);

  // uploading the report files the environment into history
  const up = await cli(['upload', path.join(reportDir, 'results.json'), '--upload', base]);
  expect(up.code, up.err).toBe(0);
  expect(server.store.listRuns({ workspaceId: 'default', source: 'ci' })[0].environment).toBe('local');

  // file parsing
  expect(() => readEnvFile(path.join(dir, 'login.json'))).toThrow(/environments/);
  expect(pickEnvironment(readEnvFile(envFile), undefined, {})).toEqual({ missing: [] });
});

test('Environments page: add a profile, check a test against it, pick it next to Run', async ({ page }) => {
  test.setTimeout(60_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const { server, base } = await boot('ui');
  const c = new Client(base);
  const t = (await c.post('/api/tests', loginTest(`http://127.0.0.1:${server.port}`))).json as TestCase;
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(base + '/');
  await page.getByTestId('environments-btn').click();
  await expect(page.getByTestId('environments-page')).toBeVisible();
  await page.getByTestId('env-add').click();
  await page.getByTestId('env-name').fill('staging');
  await page.getByTestId('env-url').fill(base);
  await page.getByTestId('env-vars').fill('user=test-user');
  await page.getByTestId('env-secret-name').fill('PASSWORD');
  await page.getByTestId('env-secret-value').fill(SECRET);
  await page.getByTestId('env-save').click();
  await expect(page.getByTestId('env-row')).toHaveCount(1);
  await expect(page.getByTestId('env-secrets')).toContainText('PASSWORD');
  await expect(page.getByTestId('env-secrets')).not.toContainText(SECRET);
  await page.getByTestId('env-preview-test').selectOption(t.id);
  await expect(page.getByTestId('env-preview-runs-on')).toHaveText(base);
  await expect(page.getByTestId('env-preview')).toContainText('Everything this test needs is set');
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/environments.png') });

  await page.getByRole('button', { name: 'Back to tests' }).click();
  await page.getByTestId('test-select').selectOption(t.id);
  await page.getByTestId('run-env').selectOption({ label: 'staging' });
  await page.getByTestId('run').click();
  await expect(page.getByTestId('tab-results')).toBeVisible();
  await expect.poll(async () => server.store.listExecutions(t.id)[0]?.status, { timeout: 30_000 }).toBe('passed');
  expect(server.store.listExecutions(t.id)[0].environment?.name).toBe('staging');
});
