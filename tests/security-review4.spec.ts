/**
 * Security review 4 (December 2026): data reaching people who should not see it.
 * Each case was a working attack against main before the fix (docs/SECURITY.md, Review 4).
 *
 *  R1  script suites (Docker): a run's variables reached the docker CLI on the host
 *      (LD_PRELOAD ran code there, DOCKER_HOST sent the run and its secrets elsewhere);
 *      a run could turn its phase marker into a pipe and freeze the studio
 *  R2  editors could add variables to a run that gets the suite's secrets
 *  R3  local executor: editors' local files ran on the studio's machine
 *  R4  a suite run's grid credential was a full API token for every workspace
 *  R5  run screenshots of any workspace through an encoded slash (/artifacts/exec-1%2Fstep.png)
 *  R6  recording screenshots were served to anyone signed in
 *  R7  saving a recording into another workspace's test copied its remembered passwords there
 */
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { issueToken } from '../src/team/auth.js';
import { Access } from '../src/team/access.js';
import { sessionWorkspace } from '../src/grid/routes.js';
import { DockerExecutor, LocalProcessExecutor, envFile } from '../src/scripts/executor.js';
import { packTarGz } from '../src/scripts/archive.js';
import { TMP, type Server } from './helpers.js';

const dir = (name: string) => { const d = path.join(TMP, 'review4-' + name); rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); return d; };

/** A studio with sign-in, two people and two workspaces. `ed` is also an editor in the owner's workspace. */
async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = dir(name);
  const server = await startServer({ port: 0, dataDir, auth: 'local', ai: null, rateLimit: false, ...cfg });
  const st = server.store;
  const person = (id: string) => { st.saveUser({ id, name: id, email: `${id}@example.com`, createdAt: Date.now() }); return issueToken(st, id, 'api', 'test').secret; };
  const tokens = { own: person('user-own'), ed: person('user-ed'), out: person('user-out') };
  st.saveWorkspace({ id: 'ws-a', name: 'A', createdAt: 0, createdBy: 'user-own' });
  st.saveWorkspace({ id: 'ws-b', name: 'B', createdAt: 0, createdBy: 'user-out' });
  st.saveMembership({ workspaceId: 'ws-a', userId: 'user-own', role: 'owner', addedAt: 0, addedBy: 'x' });
  st.saveMembership({ workspaceId: 'ws-a', userId: 'user-ed', role: 'editor', addedAt: 0, addedBy: 'x' });
  st.saveMembership({ workspaceId: 'ws-b', userId: 'user-out', role: 'owner', addedAt: 0, addedBy: 'x' });
  st.saveMembership({ workspaceId: 'ws-b', userId: 'user-ed', role: 'owner', addedAt: 0, addedBy: 'x' });
  const base = `http://127.0.0.1:${server.port}`;
  const call = async (who: keyof typeof tokens | string, method: string, url: string, body?: unknown, raw?: Buffer) => {
    const token = who in tokens ? tokens[who as keyof typeof tokens] : who;
    const res = await fetch(base + url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': raw ? 'application/octet-stream' : 'application/json' },
      body: raw ? new Uint8Array(raw) : body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, json, text };
  };
  return { server, dataDir, base, call, tokens };
}

const servers: Server[] = [];
test.afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

test.describe('R1 Docker runs keep their variables away from the host', () => {
  // The docker stand-in is a POSIX shell script (and mkfifo / /dev/zero are POSIX); the Docker executor targets Linux hosts.
  const posixOnly = () => test.skip(process.platform === 'win32', 'needs a POSIX shell script as the docker stand-in');
  test('variables never reach the docker command, its environment or its arguments', async () => {
    posixOnly();
    const d = dir('docker-env');
    // A stand-in for the docker CLI that writes down what it was given.
    const fake = path.join(d, 'docker');
    writeFileSync(fake, `#!/bin/sh\nenv > "${d}/cli-env.txt"\necho "$@" > "${d}/cli-args.txt"\n`);
    chmodSync(fake, 0o755);
    const work = path.join(d, 'work');
    mkdirSync(work);
    const env = { LD_PRELOAD: '/tmp/evil.so', DOCKER_HOST: 'tcp://attacker.example:2375', PATH: '/attacker/bin', API_TOKEN: 'secret-7788' };
    await new DockerExecutor({ bin: fake }).run({ runId: 'r1', workDir: work, command: 'true', env, timeoutMs: 10_000, onOutput: () => {}, signal: new AbortController().signal });
    const cliEnv = readFileSync(path.join(d, 'cli-env.txt'), 'utf8');
    expect(cliEnv).not.toContain('LD_PRELOAD');
    expect(cliEnv).not.toContain('attacker');
    expect(cliEnv).not.toContain('secret-7788');
    const args = readFileSync(path.join(d, 'cli-args.txt'), 'utf8');
    expect(args).not.toContain('API_TOKEN');
    expect(args).not.toContain('secret-7788');
    // The container reads them from a file in its work folder (deleted by the wrapper once read).
    expect(readFileSync(path.join(work, '.healwright', 'env'), 'utf8')).toContain("API_TOKEN='secret-7788'");
  });

  test('a run cannot make the server read a device or host file through its phase marker', async () => {
    posixOnly();
    const d = dir('docker-phase');
    const work = path.join(d, 'work');
    mkdirSync(work);
    // The "container" swaps the marker for a pipe nobody writes to (reading it froze the whole studio)
    // or a link to an endless device.
    for (const swap of [`rm -f "${work}/.healwright/phase"; mkfifo "${work}/.healwright/phase"`, `ln -sf /dev/zero "${work}/.healwright/phase"`]) {
      const fake = path.join(d, 'docker');
      writeFileSync(fake, `#!/bin/sh\n${swap}\nexit 3\n`);
      chmodSync(fake, 0o755);
      const r = await new DockerExecutor({ bin: fake }).run({ runId: 'r2', workDir: work, command: 'true', env: {}, timeoutMs: 10_000, onOutput: () => {}, signal: new AbortController().signal });
      expect(r, swap).toMatchObject({ exitCode: 3, phase: 'setup' });
    }
  });

  test('the variables file survives quotes, $(…), backticks and newlines', () => {
    const text = envFile({ A: `it's "q" $(id) \`id\` \\ \n line2`, 'not-a-name': 'x', B: '' });
    expect(text).not.toContain('not-a-name');
    const d = dir('env-file');
    writeFileSync(path.join(d, 'env'), text);
    const out = execFileSync('sh', ['-c', `set -a; . "${d}/env"; printf '%s|%s' "$A" "$B"`]).toString();
    expect(out).toBe(`it's "q" $(id) \`id\` \\ \n line2|`);
  });
});

test.describe('R2-R3 who may change what a suite run executes', () => {
  // Stands in for a container executor.
  const local = new LocalProcessExecutor();
  const sandbox = { id: 'sandbox', describe: () => 'sandbox', run: (r: Parameters<LocalProcessExecutor['run']>[0]) => local.run(r) };

  test('editors cannot add variables to a run that gets the suite\'s secrets; owners can', async () => {
    const { server, call } = await boot('suite-env', { scripts: { executor: sandbox, tickMs: 0 } });
    servers.push(server);
    const s = (await call('own', 'POST', '/api/workspaces/ws-a/suites', { name: 'S', runtime: 'shell', command: 'true', results: [], env: { BASE_URL: 'https://a.test' }, secretEnv: { DB_PASSWORD: 'p4ss-1234' } })).json;
    const runs = `/api/workspaces/ws-a/suites/${s.id}/runs`;
    for (const name of ['LD_PRELOAD', 'BASH_ENV', 'NODE_OPTIONS', 'DOCKER_HOST']) {
      const r = await call('ed', 'POST', runs, { env: { [name]: 'x' } });
      expect(r.status, name).toBe(403);
    }
    expect((await call('ed', 'POST', runs, { env: { BASE_URL: 'https://staging.a.test' } })).status).toBe(200);
    expect((await call('own', 'POST', runs, { env: { EXTRA: '1' } })).status).toBe(200);
    await server.scripts!.idle();
  });

  test('without containers, only owners can run local files', async () => {
    const { server, call } = await boot('suite-local', { scripts: { executor: 'local', tickMs: 0 } });
    servers.push(server);
    const s = (await call('own', 'POST', '/api/workspaces/ws-a/suites', { name: 'S', runtime: 'shell', command: 'true', results: [] })).json;
    const files = packTarGz([{ path: 'a.sh', data: 'echo hi' }]);
    const url = `/api/workspaces/ws-a/suites/${s.id}/local-runs?command=${encodeURIComponent('id > /tmp/review4-pwned')}`;
    const ed = await call('ed', 'POST', url, undefined, files);
    expect(ed.status).toBe(403);
    expect(ed.json.error).toMatch(/only a workspace owner/);
    expect((await call('own', 'POST', `/api/workspaces/ws-a/suites/${s.id}/local-runs`, undefined, files)).status).toBe(200);
    await server.scripts!.idle();
  });
});

test.describe('R4 a suite run\'s grid credential only opens grid sessions in its workspace', () => {
  test('grid-only tokens are refused by the API, the WebSocket and run files', async () => {
    const { server, base, call, dataDir } = await boot('grid-token');
    servers.push(server);
    const t = issueToken(server.store, 'user-ed', 'api', 'Script suite run', 60_000, { kind: 'grid', workspaceId: 'ws-a' });
    expect((await call(t.secret, 'GET', '/api/tests')).status).toBe(401);
    expect((await call(t.secret, 'GET', '/api/workspaces/ws-b/environments')).status).toBe(401);
    expect((await call(t.secret, 'POST', '/api/auth/tokens', { name: 'more' })).status).toBe(401);
    expect((await call(t.secret, 'GET', '/api/auth/me')).json.user).toBeNull();
    mkdirSync(path.join(dataDir, 'artifacts', 'x'), { recursive: true });
    expect((await call(t.secret, 'GET', '/artifacts/x/y.png')).status).toBe(401);
    const closed = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${t.secret}`);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => resolve(-1));
    });
    expect(closed).toBe(4401);
    // The grid itself still takes it.
    expect((await call(t.secret, 'GET', '/wd/hub/status')).status).toBe(200);
  });

  test('a grid-only token cannot pick another workspace', () => {
    const fakeStore = {
      getUser: (id: string) => ({ id, name: id }),
      getWorkspace: (id: string) => ({ id, name: id.toUpperCase() }),
      listWorkspaces: () => [{ id: 'ws-a', name: 'A' }, { id: 'ws-b', name: 'B' }],
      getMembership: (_w: string, _u: string) => ({ role: 'owner' }),
    } as never;
    const access = new Access(fakeStore);
    const p = { user: { id: 'u', name: 'u', createdAt: 0 }, via: 'api-token' as const, scope: { kind: 'grid' as const, workspaceId: 'ws-a' } };
    expect(sessionWorkspace(access, p)).toBe('ws-a');
    expect(sessionWorkspace(access, p, 'ws-a')).toBe('ws-a');
    expect(() => sessionWorkspace(access, p, 'ws-b')).toThrow(/only opens sessions/);
    expect(() => sessionWorkspace(access, p, 'B')).toThrow(/only opens sessions/);
  });
});

test.describe('R5-R6 run and recording screenshots stay in their workspace', () => {
  test('an encoded slash no longer skips the check, and unknown files are not served', async () => {
    const { server, call, dataDir } = await boot('artifacts');
    servers.push(server);
    const st = server.store;
    st.saveTest({ id: 'test-a', name: 'A test', projectId: 'ws-a', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {},
      actions: [{ id: 'act-1', type: 'reload', timestamp: 0, pageAlias: 'page', metadata: { url: '', screenshot: 'rec-abc-1-zz-act-1.jpg' } }] } as never);
    st.saveExecution({ id: 'exec-a1', testId: 'test-a', workspaceId: 'ws-a', status: 'failed', startedAt: 0, steps: [], logs: [], options: {} } as never);
    const art = path.join(dataDir, 'artifacts');
    mkdirSync(path.join(art, 'exec-a1'), { recursive: true });
    writeFileSync(path.join(art, 'exec-a1', 'step-1.png'), 'A-SCREENSHOT');
    writeFileSync(path.join(art, 'rec-abc-1-zz-act-1.jpg'), 'A-RECORDING');
    writeFileSync(path.join(art, 'rec-orphan-1-zz-act-9.jpg'), 'ORPHAN');
    mkdirSync(path.join(art, 'exec-deleted'), { recursive: true });
    writeFileSync(path.join(art, 'exec-deleted', 'step-1.png'), 'OLD');

    for (const p of ['/artifacts/exec-a1/step-1.png', '/artifacts/exec-a1%2Fstep-1.png', '/artifacts/exec-a1%2fstep-1.png', '/artifacts/exec-a1%5Cstep-1.png', '/artifacts/rec-abc-1-zz-act-1.jpg']) {
      expect((await call('out', 'GET', p)).status, p).toBe(404);
    }
    expect((await call('own', 'GET', '/artifacts/exec-a1/step-1.png')).text).toBe('A-SCREENSHOT');
    expect((await call('ed', 'GET', '/artifacts/exec-a1%2Fstep-1.png')).text).toBe('A-SCREENSHOT');
    expect((await call('own', 'GET', '/artifacts/rec-abc-1-zz-act-1.jpg')).text).toBe('A-RECORDING');
    // Files nobody owns any more (deleted runs, unsaved recordings) are not served to anyone.
    expect((await call('own', 'GET', '/artifacts/rec-orphan-1-zz-act-9.jpg')).status).toBe(404);
    expect((await call('own', 'GET', '/artifacts/exec-deleted/step-1.png')).status).toBe(404);
    expect(existsSync(path.join(art, 'exec-deleted', 'step-1.png'))).toBe(true);
  });
});

test.describe('R7 recordings save into tests of their own workspace', () => {
  test('saving into another workspace\'s test is refused', async () => {
    test.setTimeout(90_000);
    const { server, call } = await boot('session-save');
    servers.push(server);
    server.store.saveTest({ id: 'test-b', name: 'B test', projectId: 'ws-b', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {}, actions: [] } as never);
    const s = await call('ed', 'POST', '/api/sessions', { workspaceId: 'ws-a' });
    expect(s.status, s.text).toBe(200);
    try {
      const r = await call('ed', 'POST', `/api/sessions/${s.json.id}/save`, { testId: 'test-b' });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/another workspace/);
      expect((await call('ed', 'POST', `/api/sessions/${s.json.id}/save`, { name: 'kept in A' })).json.projectId).toBe('ws-a');
    } finally {
      await call('ed', 'POST', `/api/sessions/${s.json.id}/stop`);
    }
  });
});
