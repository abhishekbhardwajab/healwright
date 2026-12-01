/**
 * Team features: sign-in (single-user, local accounts, proxy), workspaces and
 * roles enforced on the HTTP API and the WebSocket, sharing tests between
 * workspaces, comments on tests and steps, personal API tokens and the
 * activity / audit trail.
 */
import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { ServerSource } from '../src/ci/sources.js';
import { TMP, type Server } from './helpers.js';
import type { Action, TestCase } from '../src/model/actions.js';

const PW = 'correct horse battery';

class Client {
  cookie?: string;
  bearer?: string;
  constructor(readonly base: string, readonly headers: Record<string, string> = {}) {}
  async call<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(this.base + url, {
      method,
      headers: {
        'content-type': 'application/json', ...this.headers,
        ...(this.cookie ? { cookie: this.cookie } : {}), ...(this.bearer ? { authorization: `Bearer ${this.bearer}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) { const v = set.split(';')[0]; this.cookie = v === 'hw_session=' ? undefined : v; }
    return { status: res.status, json: await res.json().catch(() => undefined) as T };
  }
  get = <T = any>(u: string) => this.call<T>('GET', u);
  post = <T = any>(u: string, b?: unknown) => this.call<T>('POST', u, b ?? {});
  put = <T = any>(u: string, b?: unknown) => this.call<T>('PUT', u, b ?? {});
  patch = <T = any>(u: string, b?: unknown) => this.call<T>('PATCH', u, b ?? {});
  del = <T = any>(u: string) => this.call<T>('DELETE', u);

  /** Opens /ws as this client and collects messages. */
  async socket() {
    const msgs: any[] = [];
    const ws = new WebSocket(this.base.replace('http', 'ws') + '/ws' + (this.bearer ? `?token=${this.bearer}` : ''), { headers: this.cookie ? { cookie: this.cookie } : {} });
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    // The server accepts the upgrade and then closes refused sockets with a 44xx code, so wait a moment after open.
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => setTimeout(resolve, 150));
      ws.once('error', reject);
      ws.once('close', (code) => reject(new Error(`closed ${code}`)));
    });
    return { ws, msgs, send: (m: unknown) => ws.send(JSON.stringify(m)) };
  }
}

const servers: Server[] = [];
async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'team-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  return { server, dataDir, base: `http://localhost:${server.port}` };
}
test.afterAll(async () => { for (const s of servers) await s.close(); });

const nav = (url: string): Action => ({ id: 'step-nav', type: 'navigate', url, pageAlias: 'page', timestamp: 1, metadata: { url } } as Action);
const until = async (fn: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};
const settle = () => new Promise((r) => setTimeout(r, 200));

/** A local-auth studio with an admin, and editor/viewer/outsider accounts created through invites. */
async function team(name: string, cfg: Partial<ServerConfig> = {}) {
  const env = await boot(name, { auth: 'local', ...cfg });
  const admin = new Client(env.base);
  expect((await admin.post('/api/auth/setup', { name: 'Ada Admin', email: 'ada@example.com', password: PW })).status).toBe(200);
  const people: Record<string, Client & { id: string }> = {};
  for (const [key, nm] of [['ana', 'Ana Editor'], ['vic', 'Vic Viewer'], ['out', 'Otto Outsider']] as const) {
    const r = await admin.post('/api/users', { name: nm, email: `${key}@example.com` });
    expect(r.status).toBe(200);
    const c = Object.assign(new Client(env.base), { id: r.json.user.id as string });
    expect((await c.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
    people[key] = c;
  }
  const ws = (await admin.post('/api/workspaces', { name: 'Checkout team' })).json;
  expect((await admin.post(`/api/workspaces/${ws.id}/members`, { email: 'ana@example.com', role: 'editor' })).status).toBe(200);
  expect((await admin.post(`/api/workspaces/${ws.id}/members`, { email: 'vic@example.com', role: 'viewer' })).status).toBe(200);
  return { ...env, admin, ...people as { ana: Client & { id: string }; vic: Client & { id: string }; out: Client & { id: string } }, wsId: ws.id as string };
}

test.describe('single-user mode (default)', () => {
  test('works without sign-in: one local user who owns every workspace', async () => {
    const { base } = await boot('none');
    const c = new Client(base);
    const me = (await c.get('/api/auth/me')).json;
    expect(me.mode).toBe('none');
    expect(me.user).toMatchObject({ id: 'local', admin: true });
    expect(me.workspaces).toEqual([expect.objectContaining({ id: 'default', role: 'owner' })]);

    const t = (await c.post('/api/tests', { name: 'Smoke', actions: [nav('https://shop.example/')] })).json as TestCase;
    expect(t.projectId).toBe('default');
    expect(t.createdBy).toBe('local');
    expect((await c.post(`/api/tests/${t.id}/comments`, { body: 'Looks good' })).status).toBe(200);
    const acts = (await c.get('/api/workspaces/default/activity')).json.map((e: any) => e.action);
    expect(acts).toEqual(['comment.added', 'test.created']);
    // Accounts and API tokens need sign-in turned on.
    expect((await c.post('/api/users', { email: 'x@example.com' })).status).toBe(400);
    expect((await c.post('/api/auth/tokens', { name: 'ci' })).status).toBe(400);
  });

  test('STUDIO_TOKEN still gates the API and the WebSocket', async () => {
    const { base } = await boot('none-token', { token: 'tok-123' });
    const c = new Client(base);
    expect((await c.get('/api/tests')).status).toBe(401);
    expect((await c.get('/api/auth/me')).json.user).toBeNull();
    await expect(c.socket()).rejects.toThrow(/closed 4401/);
    c.bearer = 'tok-123';
    expect((await c.get('/api/tests')).status).toBe(200);
    const s = await c.socket(); s.ws.close();
  });
});

test.describe('local accounts', () => {
  test('first admin is created once, from this machine; passwords are hashed; failed sign-ins are audited', async () => {
    const { base, dataDir } = await boot('local-setup', { auth: 'local', encryptAtRest: false });
    const anon = new Client(base);
    expect((await anon.get('/api/tests')).status).toBe(401);
    expect((await anon.get('/api/auth/me')).json).toMatchObject({ mode: 'local', user: null, needsSetup: true });
    // Through a reverse proxy the request is not "from this machine": setup needs SETUP_TOKEN then.
    const proxied = new Client(base, { 'x-forwarded-for': '203.0.113.9' });
    expect((await proxied.post('/api/auth/setup', { name: 'Eve', email: 'eve@example.com', password: PW })).status).toBe(403);
    expect((await anon.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: 'short' })).status).toBe(400);
    const setup = await anon.post('/api/auth/setup', { name: 'Ada', email: 'Ada@Example.com', password: PW });
    expect(setup.status).toBe(200);
    expect(anon.cookie).toBeTruthy();
    expect((await anon.get('/api/auth/me')).json).toMatchObject({ user: { name: 'Ada', email: 'ada@example.com', admin: true }, needsSetup: false });
    expect((await new Client(base).post('/api/auth/setup', { name: 'Eve', email: 'eve@example.com', password: PW })).status).toBe(409);

    const other = new Client(base);
    expect((await other.post('/api/auth/login', { email: 'ada@example.com', password: 'wrong password!' })).status).toBe(401);
    expect((await other.post('/api/auth/login', { email: 'nobody@example.com', password: PW })).status).toBe(401);
    expect((await other.post('/api/auth/login', { email: 'ada@example.com', password: PW })).status).toBe(200);
    expect((await other.get('/api/tests')).status).toBe(200);
    await other.post('/api/auth/logout');
    expect(other.cookie).toBeUndefined();

    const audit = (await anon.get('/api/activity?workspaceId=tenant')).json.map((e: any) => e.action);
    expect(audit.filter((a: string) => a === 'auth.login_failed')).toHaveLength(2);
    expect(audit).toContain('user.created');

    await settle();
    const db = readFileSync(path.join(dataDir, 'db.json'), 'utf8');
    expect(db).not.toContain(PW);
    expect(db).toContain('scrypt$');
  });

  test('invites are single-use; a disabled user is signed out everywhere', async () => {
    const { base, admin } = await team('local-invite');
    const r = await admin.post('/api/users', { name: 'Dee', email: 'dee@example.com' });
    const dee = new Client(base);
    expect((await dee.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
    expect((await new Client(base).post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(400);
    expect((await admin.post('/api/users', { email: 'dee@example.com' })).status).toBe(409);
    expect((await dee.get('/api/workspaces')).status).toBe(200);
    expect((await dee.get('/api/users')).status).toBe(403);
    expect((await admin.patch(`/api/users/${r.json.user.id}`, { disabled: true })).status).toBe(200);
    expect((await dee.get('/api/workspaces')).status).toBe(401);
    expect((await new Client(base).post('/api/auth/login', { email: 'dee@example.com', password: PW })).status).toBe(401);
    // The last admin cannot be demoted or disabled.
    const me = (await admin.get('/api/auth/me')).json.user;
    expect((await admin.patch(`/api/users/${me.id}`, { admin: false })).status).toBe(409);
  });
});

test.describe('roles', () => {
  test('viewer reads and comments; editor edits and runs; outsiders cannot see the workspace at all', async () => {
    const { ana, vic, out, admin, wsId } = await team('roles');
    const created = await ana.post('/api/tests', { name: 'Checkout', workspaceId: wsId, actions: [nav('https://shop.example/')] });
    expect(created.status).toBe(200);
    const t = created.json as TestCase;
    expect(t.projectId).toBe(wsId);

    // viewer
    expect((await vic.get(`/api/tests/${t.id}`)).status).toBe(200);
    expect((await vic.get('/api/tests')).json.map((x: TestCase) => x.id)).toEqual([t.id]);
    expect((await vic.put(`/api/tests/${t.id}`, { name: 'Hacked' })).status).toBe(403);
    expect((await vic.del(`/api/tests/${t.id}`)).status).toBe(403);
    expect((await vic.post(`/api/tests/${t.id}/run`, {})).status).toBe(403);
    expect((await vic.post(`/api/tests/${t.id}/clone`)).status).toBe(403);
    expect((await vic.post('/api/tests', { name: 'x', workspaceId: wsId })).status).toBe(403);
    expect((await vic.post('/api/sessions', { workspaceId: wsId })).status).toBe(403);
    expect((await vic.post(`/api/workspaces/${wsId}/members`, { email: 'out@example.com', role: 'viewer' })).status).toBe(403);
    expect((await vic.post(`/api/tests/${t.id}/comments`, { body: 'Step 1 is flaky on Fridays' })).status).toBe(200);

    // outsider: not even the test's existence is revealed
    expect((await out.get(`/api/tests/${t.id}`)).status).toBe(404);
    expect((await out.get('/api/tests')).json).toEqual([]);
    expect((await out.get(`/api/tests/${t.id}/comments`)).status).toBe(404);
    expect((await out.get(`/api/tests/${t.id}/export?format=json`)).status).toBe(404);
    expect((await out.get(`/api/workspaces/${wsId}/activity`)).status).toBe(404);
    expect((await out.put(`/api/tests/${t.id}`, { name: 'Hacked' })).status).toBe(404);
    expect((await out.get('/api/workspaces')).json.map((w: any) => w.id)).not.toContain(wsId);
    // ...and an import that names the workspace does not land in it.
    expect((await out.post('/api/tests', { name: 'sneaky', workspaceId: wsId })).status).toBe(404);
    expect((await out.post('/api/tests', { name: 'import', projectId: wsId })).status).toBe(403); // no writable workspace yet

    // editor
    const renamed = await ana.put(`/api/tests/${t.id}`, { name: 'Checkout v2', projectId: 'default' });
    expect(renamed.status).toBe(200);
    expect(renamed.json.projectId).toBe(wsId); // PUT cannot move a test between workspaces
    expect(renamed.json.updatedBy).toBe(ana.id);
    expect((await ana.post(`/api/workspaces/${wsId}/members`, { email: 'out@example.com', role: 'viewer' })).status).toBe(403);

    // promote the viewer; the change applies at once
    expect((await admin.patch(`/api/workspaces/${wsId}/members/${vic.id}`, { role: 'editor' })).status).toBe(200);
    expect((await vic.put(`/api/tests/${t.id}`, { name: 'Checkout v3' })).status).toBe(200);
    // remove the member; access ends at once
    expect((await admin.del(`/api/workspaces/${wsId}/members/${vic.id}`)).status).toBe(200);
    expect((await vic.get(`/api/tests/${t.id}`)).status).toBe(404);
  });

  test('workspace owners: creating, renaming, last-owner guard, leaving, deleting', async () => {
    const { ana, vic, admin } = await team('owners');
    const ws = (await ana.post('/api/workspaces', { name: 'Ana sandbox' })).json;
    expect(ws.role).toBe('owner');
    expect((await ana.post(`/api/workspaces/${ws.id}/members`, { email: 'vic@example.com', role: 'viewer' })).status).toBe(200);
    expect((await ana.post(`/api/workspaces/${ws.id}/members`, { email: 'ghost@example.com', role: 'viewer' })).status).toBe(404);
    expect((await ana.post(`/api/workspaces/${ws.id}/members`, { email: 'vic@example.com', role: 'god' })).status).toBe(400);
    expect((await vic.patch(`/api/workspaces/${ws.id}`, { name: 'Vic' })).status).toBe(403);
    expect((await ana.patch(`/api/workspaces/${ws.id}`, { name: 'Ana lab' })).json.name).toBe('Ana lab');
    expect((await ana.patch(`/api/workspaces/${ws.id}/members/${ana.id}`, { role: 'editor' })).status).toBe(409);
    expect((await ana.del(`/api/workspaces/${ws.id}/members/${ana.id}`)).status).toBe(409);
    expect((await vic.del(`/api/workspaces/${ws.id}/members/${vic.id}`)).status).toBe(200); // leave
    const members = (await ana.get(`/api/workspaces/${ws.id}/members`)).json;
    expect(members.map((m: any) => [m.user.name, m.role])).toEqual([['Ana Editor', 'owner']]);
    await ana.post('/api/tests', { name: 'in lab', workspaceId: ws.id });
    expect((await ana.del(`/api/workspaces/${ws.id}`)).status).toBe(409); // still has tests
    expect((await admin.del('/api/workspaces/default')).status).toBe(409);
    const acts = (await ana.get(`/api/workspaces/${ws.id}/activity`)).json.map((e: any) => e.action);
    expect(acts).toEqual(['test.created', 'member.left', 'workspace.renamed', 'member.added', 'workspace.created']);
  });

  test('optimistic locking: a stale edit gets 409 instead of overwriting a teammate', async () => {
    const { ana, admin, wsId } = await team('locking');
    const t = (await ana.post('/api/tests', { name: 'Shared', workspaceId: wsId })).json as TestCase;
    const mine = await ana.put(`/api/tests/${t.id}`, { name: 'Ana edit', baseUpdatedAt: t.updatedAt });
    expect(mine.status).toBe(200);
    expect((await admin.put(`/api/tests/${t.id}`, { name: 'Admin edit', baseUpdatedAt: t.updatedAt })).status).toBe(409);
    expect((await admin.put(`/api/tests/${t.id}`, { name: 'Admin edit', baseUpdatedAt: mine.json.updatedAt })).status).toBe(200);
  });
});

test.describe('sharing', () => {
  test('copy shares a test into another workspace; move transfers it with its comments', async () => {
    const { ana, vic, admin, wsId } = await team('share');
    const other = (await ana.post('/api/workspaces', { name: 'Payments' })).json;
    const t = (await ana.post('/api/tests', { name: 'Pay', workspaceId: wsId, actions: [nav('https://shop.example/pay')] })).json as TestCase;
    await vic.post(`/api/tests/${t.id}/comments`, { body: 'needs an assertion', stepId: 'step-nav' });

    // viewer cannot share out; nobody can share into a workspace they cannot edit
    expect((await vic.post(`/api/tests/${t.id}/share`, { workspaceId: other.id })).status).toBe(403);
    const adminOnly = (await admin.post('/api/workspaces', { name: 'Admin only' })).json;
    expect((await ana.post(`/api/tests/${t.id}/share`, { workspaceId: adminOnly.id })).status).toBe(404);

    const copy = await ana.post(`/api/tests/${t.id}/share`, { workspaceId: other.id, mode: 'copy' });
    expect(copy.status).toBe(200);
    expect(copy.json).toMatchObject({ name: 'Pay', projectId: other.id });
    expect(copy.json.id).not.toBe(t.id);
    expect((await vic.get(`/api/tests/${copy.json.id}`)).status).toBe(404);
    expect((await vic.get(`/api/tests/${t.id}`)).status).toBe(200);

    const moved = await ana.post(`/api/tests/${t.id}/share`, { workspaceId: other.id, mode: 'move' });
    expect(moved.json).toMatchObject({ id: t.id, projectId: other.id });
    expect((await vic.get(`/api/tests/${t.id}`)).status).toBe(404); // vic is not in Payments
    const comments = (await ana.get(`/api/tests/${t.id}/comments`)).json;
    expect(comments).toEqual([expect.objectContaining({ body: 'needs an assertion', stepId: 'step-nav', workspaceId: other.id, author: expect.objectContaining({ name: 'Vic Viewer' }) })]);
    const fromActs = (await ana.get(`/api/workspaces/${wsId}/activity`)).json.map((e: any) => e.action);
    expect(fromActs.slice(0, 2)).toEqual(['test.moved_out', 'test.shared']);
    const toActs = (await ana.get(`/api/workspaces/${other.id}/activity`)).json.map((e: any) => e.action);
    expect(toActs.slice(0, 2)).toEqual(['test.moved_in', 'test.created']);
  });
});

test.describe('comments', () => {
  test('on a test or a step; authors edit, editors resolve, owners delete', async () => {
    const { ana, vic, admin, wsId } = await team('comments');
    const t = (await ana.post('/api/tests', { name: 'Login', workspaceId: wsId, actions: [nav('https://app.example/login')] })).json as TestCase;
    expect((await vic.post(`/api/tests/${t.id}/comments`, { body: '' })).status).toBe(400);
    expect((await vic.post(`/api/tests/${t.id}/comments`, { body: 'x'.repeat(4001) })).status).toBe(400);
    expect((await vic.post(`/api/tests/${t.id}/comments`, { body: 'hi', stepId: 'nope' })).status).toBe(400);
    const c = (await vic.post(`/api/tests/${t.id}/comments`, { body: 'Use the test id here', stepId: 'step-nav' })).json;
    expect(c).toMatchObject({ stepId: 'step-nav', author: { id: vic.id, name: 'Vic Viewer' } });
    const own = (await ana.post(`/api/tests/${t.id}/comments`, { body: 'Whole test: add a logout check' })).json;

    expect((await ana.patch(`/api/comments/${c.id}`, { body: 'rewritten' })).status).toBe(403);
    expect((await vic.patch(`/api/comments/${c.id}`, { body: 'Use getByTestId here' })).json).toMatchObject({ body: 'Use getByTestId here', editedAt: expect.any(Number) });
    expect((await vic.patch(`/api/comments/${own.id}`, { resolved: true })).status).toBe(403); // viewer resolving someone else's
    expect((await ana.patch(`/api/comments/${c.id}`, { resolved: true })).json).toMatchObject({ resolved: true, resolvedBy: ana.id });
    expect((await ana.del(`/api/comments/${c.id}`)).status).toBe(403); // editor deleting someone else's
    expect((await admin.del(`/api/comments/${c.id}`)).status).toBe(200);
    expect((await ana.del(`/api/comments/${own.id}`)).status).toBe(200);
    expect((await ana.get(`/api/tests/${t.id}/comments`)).json).toEqual([]);

    // Deleting a test removes its comments with it.
    await ana.post(`/api/tests/${t.id}/comments`, { body: 'orphan?' });
    await ana.del(`/api/tests/${t.id}`);
    const testActs = (await admin.get(`/api/activity?workspaceId=${wsId}`)).json.filter((e: any) => e.testId === t.id).map((e: any) => e.action);
    expect(testActs).toEqual(['test.deleted', 'comment.added', 'comment.deleted', 'comment.deleted', 'comment.resolved', 'comment.added', 'comment.added', 'test.created']);
  });
});

test.describe('WebSocket', () => {
  test('events reach only members of the workspace; only editors can drive a recording', async () => {
    const { ana, vic, out, base, server, wsId } = await team('ws');
    const sa = await ana.socket(), sv = await vic.socket(), so = await out.socket();
    await expect(new Client(base).socket()).rejects.toThrow(/closed 4401/);

    const t = (await ana.post('/api/tests', { name: 'Live', workspaceId: wsId })).json as TestCase;
    await vic.post(`/api/tests/${t.id}/comments`, { body: 'ping' });
    await until(() => sa.msgs.some((m) => m.t === 'comment') && sv.msgs.some((m) => m.t === 'activity' && m.event.action === 'comment.added'));

    const s = await ana.post('/api/sessions', { workspaceId: wsId, url: `${base}/fixtures/index.html` });
    expect(s.status).toBe(200);
    const sid = s.json.id as string;
    await until(() => sv.msgs.some((m) => m.sessionId === sid && m.t === 'frame'), 10_000); // viewers can watch along
    // Viewers cannot drive it, over the API or the socket.
    expect((await vic.post(`/api/sessions/${sid}/mode`, { mode: 'paused' })).status).toBe(403);
    expect((await out.post(`/api/sessions/${sid}/mode`, { mode: 'paused' })).status).toBe(404);
    const inputs: string[] = [];
    server.sessions.get(sid)!.input = async (ev: any) => { inputs.push(ev.text); };
    sv.send({ t: 'input', sessionId: sid, ev: { type: 'text', text: 'from-viewer' } });
    so.send({ t: 'input', sessionId: sid, ev: { type: 'text', text: 'from-outsider' } });
    sa.send({ t: 'input', sessionId: sid, ev: { type: 'text', text: 'from-editor' } });
    await until(() => inputs.length > 0);
    await settle();
    expect(inputs).toEqual(['from-editor']);
    await ana.post(`/api/sessions/${sid}/stop`);

    // A late joiner outside the workspace learns nothing about it either.
    const so2 = await out.socket();
    await settle();
    expect([...so.msgs, ...so2.msgs]).toEqual([]);
    for (const x of [sa, sv, so, so2]) x.ws.close();
  });
});

test.describe('runs and artifacts', () => {
  test('run history and screenshots follow workspace access', async () => {
    const { ana, vic, out, base, dataDir, wsId } = await team('runs');
    const t = (await ana.post('/api/tests', { name: 'Home', workspaceId: wsId, actions: [nav(`${base}/fixtures/index.html`)] })).json as TestCase;
    const { executionId } = (await ana.post(`/api/tests/${t.id}/run`, { options: { screenshots: 'every-step' } })).json;
    await until(async () => (await vic.get(`/api/tests/${t.id}/executions`)).json.length === 1, 20_000); // saved when finished
    expect((await vic.get(`/api/executions/${executionId}`)).json).toMatchObject({ status: 'passed', workspaceId: wsId, startedBy: ana.id });
    expect((await vic.get(`/api/tests/${t.id}/executions`)).json).toHaveLength(1);
    expect((await out.get(`/api/executions/${executionId}`)).status).toBe(404);
    expect((await vic.post(`/api/executions/${executionId}/stop`)).status).toBe(403);

    const shot = readdirSync(path.join(dataDir, 'artifacts', executionId))[0];
    expect(shot).toBeTruthy();
    const get = (c: Client) => fetch(`${base}/artifacts/${executionId}/${shot}`, { headers: c.cookie ? { cookie: c.cookie } : {} }).then((r) => r.status);
    expect(await get(vic)).toBe(200);
    expect(await get(out)).toBe(404);
    expect(await get(new Client(base))).toBe(401);
    const acts = (await vic.get(`/api/tests/${t.id}/activity`)).json.map((e: any) => [e.action, e.details?.status ?? null]);
    expect(acts).toEqual([['run.finished', 'passed'], ['run.started', null], ['test.created', null]]);
  });
});

test.describe('API tokens and CI', () => {
  test('personal tokens act as their owner, cannot mint more tokens, and can be revoked', async () => {
    const { ana, out, base, wsId } = await team('tokens');
    await ana.post('/api/tests', { name: 'Visible to Ana', workspaceId: wsId });
    await out.post('/api/workspaces', { name: 'Otto' }).then((r) => out.post('/api/tests', { name: 'Otto only', workspaceId: r.json.id }));
    const tok = (await ana.post('/api/auth/tokens', { name: 'GitHub Actions' })).json;
    expect(tok.token).toMatch(/^hwt_/);
    const ci = new Client(base); ci.bearer = tok.token;
    expect((await ci.get('/api/auth/me')).json.user.id).toBe(ana.id);
    expect((await ci.post('/api/auth/tokens', { name: 'more' })).status).toBe(403);
    // The CI runner's server source sees exactly what Ana sees.
    expect((await new ServerSource(base, tok.token).load()).map((l) => l.test.name)).toEqual(['Visible to Ana']);
    const ws = await ci.socket(); ws.ws.close();
    const listed = (await ana.get('/api/auth/tokens')).json;
    expect(listed).toEqual([expect.objectContaining({ id: tok.id, name: 'GitHub Actions' })]);
    expect(JSON.stringify(listed)).not.toContain('tokenHash');
    expect((await out.del(`/api/auth/tokens/${tok.id}`)).status).toBe(404); // not Otto's token
    expect((await ana.del(`/api/auth/tokens/${tok.id}`)).status).toBe(200);
    expect((await ci.get('/api/tests')).status).toBe(401);
  });
});

test.describe('proxy sign-in (SSO via an authenticating proxy)', () => {
  test('trusts identity headers only with the shared secret; provisions users; AUTH_ADMINS decides admins', async () => {
    const { base } = await boot('proxy', { auth: 'proxy', proxyAuth: { secret: 's3cret', admins: ['boss@example.com'] } });
    const forged = new Client(base, { 'x-forwarded-email': 'boss@example.com' });
    expect((await forged.get('/api/tests')).status).toBe(401);
    const boss = new Client(base, { 'x-forwarded-email': 'Boss@Example.com', 'x-forwarded-user': 'The Boss', 'x-auth-proxy-secret': 's3cret' });
    const me = (await boss.get('/api/auth/me')).json;
    expect(me).toMatchObject({ mode: 'proxy', user: { name: 'The Boss', email: 'boss@example.com', admin: true } });
    const dev = new Client(base, { 'x-forwarded-email': 'dev@example.com', 'x-auth-proxy-secret': 's3cret' });
    expect((await dev.get('/api/auth/me')).json.user).toMatchObject({ name: 'dev', admin: false });
    expect((await dev.get('/api/workspaces')).json).toEqual([]);
    expect((await dev.post('/api/tests', { name: 'x' })).status).toBe(403);
    expect((await boss.post('/api/workspaces/default/members', { email: 'dev@example.com', role: 'editor' })).status).toBe(200);
    expect((await dev.post('/api/tests', { name: 'x' })).json.projectId).toBe('default');
    expect((await dev.post('/api/auth/login', { email: 'dev@example.com', password: PW })).status).toBe(400); // no passwords in proxy mode
  });
});
