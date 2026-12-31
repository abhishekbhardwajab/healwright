import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { defaultMaxRecordings, keepRunsFromEnv, startServer } from '../src/server/index.js';
import { JsonFileStore } from '../src/store/Store.js';
import { LocalKeyProvider } from '../src/store/crypto.js';
import { issueToken } from '../src/team/auth.js';
import type { Execution, TestCase } from '../src/model/actions.js';
import { TMP } from './helpers.js';
import { reopen } from './stored.js';

const fresh = (name: string) => { const d = path.join(TMP, `limits-${name}`); rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); return d; };
const aTest = (id: string) => ({ id, name: id, projectId: 'default', createdAt: 1, updatedAt: 1, viewport: { width: 800, height: 600 }, variables: {}, actions: [] }) as TestCase;
const aRun = (id: string, testId: string, startedAt: number) => ({ id, testId, workspaceId: 'default', status: 'passed', startedAt, options: {}, steps: [], logs: [] }) as unknown as Execution;

/** Team studio with people who are already signed in; everyone calls from the same address, as behind an office network or a proxy. */
async function team(name: string, people: number, cfg: Partial<Parameters<typeof startServer>[0]> = {}) {
  const s = await startServer({ port: 0, dataDir: fresh(name), ai: null, auth: 'local', grid: false, ...cfg });
  s.store.saveWorkspace({ id: 'team', name: 'Team', createdAt: 1, createdBy: 'u0' });
  const tokens = Array.from({ length: people }, (_, i) => {
    s.store.saveUser({ id: `u${i}`, name: `Person ${i}`, email: `p${i}@example.com`, createdAt: 1 });
    s.store.saveMembership({ workspaceId: 'team', userId: `u${i}`, role: 'editor', addedAt: 1, addedBy: 'u0' });
    return issueToken(s.store, `u${i}`, 'api', 'test').secret;
  });
  const call = (token: string | undefined, method: string, p: string, body?: unknown) => fetch(`http://localhost:${s.port}${p}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { s, tokens, call };
}

test.describe('old studio runs are cleaned up', () => {
  test('the newest runs stay, and so does the last run of every test', () => {
    const removed: string[] = [];
    const st = new JsonFileStore(fresh('keep'), { keepExecutions: 100, onExecutionsRemoved: (ids) => removed.push(...ids) });
    st.saveTest(aTest('busy')); st.saveTest(aTest('rare'));
    st.saveExecution(aRun('exec-rare-old', 'rare', 1));
    st.saveExecution(aRun('exec-rare', 'rare', 2));
    st.saveExecution(aRun('exec-gone', 'deleted-test', 3));
    for (let i = 0; i < 300; i++) st.saveExecution(aRun(`exec-${i}`, 'busy', 10 + i));
    expect(st.listExecutions('busy').length).toBeLessThanOrEqual(100);
    expect(st.listExecutions('busy').length).toBeGreaterThanOrEqual(90);
    expect(st.listExecutions('busy')[0].id).toBe('exec-299');
    expect(st.listExecutions('rare').map((e) => e.id)).toEqual(['exec-rare']);
    expect(st.getExecution('exec-gone')).toBeUndefined();
    expect(removed).toContain('exec-0');
    expect(removed).not.toContain('exec-299');
    st.flushNow();
  });

  test('a studio that already holds too many runs is cleaned at start, with their screenshots; history stays', async () => {
    const dir = fresh('start');
    const st = new JsonFileStore(dir, { keys: new LocalKeyProvider(dir), keepExecutions: Infinity });
    st.saveTest(aTest('t'));
    for (let i = 0; i < 50; i++) {
      st.saveExecution(aRun(`exec-${i}`, 't', 10 + i));
      mkdirSync(path.join(dir, 'artifacts', `exec-${i}`), { recursive: true });
      writeFileSync(path.join(dir, 'artifacts', `exec-${i}`, 'step-0.jpg'), 'x');
    }
    st.saveRun({ id: 'exec-0', workspaceId: 'default', testId: 't', testName: 't', source: 'studio', outcome: 'passed', startedAt: 10, durationMs: 1, attempts: 1, steps: [], heals: [] } as never);
    st.flushNow();
    const s = await startServer({ port: 0, dataDir: dir, ai: null, grid: false, keepRuns: 20 });
    try {
      expect(s.store.listExecutions('t').length).toBe(19);
      expect(s.store.getRun('exec-0')?.outcome).toBe('passed');
      await expect.poll(() => existsSync(path.join(dir, 'artifacts', 'exec-0'))).toBe(false);
      expect(existsSync(path.join(dir, 'artifacts', 'exec-49', 'step-0.jpg'))).toBe(true);
    } finally { await s.close(); }
    // What was written reads back.
    const again = reopen(dir);
    expect(again.listExecutions('t').length).toBe(19);
    again.close();
  });

  test('STUDIO_RUNS_KEEP is a number or "all"; a typo is refused', () => {
    expect(keepRunsFromEnv({})).toBeUndefined();
    expect(keepRunsFromEnv({ STUDIO_RUNS_KEEP: '200' })).toBe(200);
    expect(keepRunsFromEnv({ STUDIO_RUNS_KEEP: 'all' })).toBe(Infinity);
    for (const v of ['0', '-1', '5k', '1.5']) expect(() => keepRunsFromEnv({ STUDIO_RUNS_KEEP: v })).toThrow('STUDIO_RUNS_KEEP');
  });
});

test('when saving fails the studio keeps running, refuses new changes, still deletes, and recovers', async () => {
  const dir = fresh('full');
  const s = await startServer({ port: 0, dataDir: dir, ai: null, grid: false, storage: 'json' });
  const api = (method: string, p: string, body?: unknown) => fetch(`http://localhost:${s.port}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    const t = await (await api('POST', '/api/tests', { name: 'before', actions: [] })).json() as TestCase;
    await expect.poll(() => existsSync(path.join(dir, 'db.json'))).toBe(true);
    mkdirSync(path.join(dir, 'db.json.tmp')); // the next write fails, as on a full disk
    expect((await api('PUT', `/api/tests/${t.id}`, { name: 'kept in memory' })).status).toBe(200);
    await expect.poll(() => (s.store as JsonFileStore).saveError).toBeTruthy();
    const refused = await api('POST', '/api/tests', { name: 'after', actions: [] });
    expect(refused.status).toBe(507);
    expect((await refused.json() as { error: string }).error).toContain('cannot save');
    expect((await api('GET', '/api/tests')).status).toBe(200);
    expect((await api('DELETE', '/api/tests/none')).status).toBe(404); // let through
    rmSync(path.join(dir, 'db.json.tmp'), { recursive: true });
    await expect.poll(() => (s.store as JsonFileStore).saveError, { timeout: 15_000 }).toBeUndefined();
    expect((await api('POST', '/api/tests', { name: 'after', actions: [] })).status).toBe(200);
  } finally { await s.close(); }
  expect(new JsonFileStore(dir, { keys: new LocalKeyProvider(dir) }).listTests().map((t) => t.name).sort()).toEqual(['after', 'kept in memory']);
});

test.describe('request limits count per person', () => {
  test('one busy person does not use up the allowance of others at the same address', async () => {
    const { s, tokens: [busy, other], call } = await team('person', 2, { rateLimit: { api: { capacity: 5, refillPerSec: 0.01 } } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await call(busy, 'GET', '/api/tests')).status);
      expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
      // A second token of the same person shares the same allowance.
      expect((await call(issueToken(s.store, 'u0', 'api', 'second').secret, 'GET', '/api/tests')).status).toBe(429);
      expect((await call(other, 'GET', '/api/tests')).status).toBe(200);
      // Guessing tokens still counts per address, whatever token is tried.
      const guesses: number[] = [];
      for (let i = 0; i < 6; i++) guesses.push((await call(`hwt_guess${i}`, 'GET', '/api/tests')).status);
      expect(guesses).toEqual([401, 401, 401, 401, 401, 429]);
      expect((await call(other, 'GET', '/api/tests')).status).toBe(200);
    } finally { await s.close(); }
  });

  test('30 people at one address all get live updates', async () => {
    const { s, tokens } = await team('tabs', 30);
    const sockets = tokens.map((t) => new WebSocket(`ws://localhost:${s.port}/ws?token=${t}`));
    try {
      const closed: number[] = [];
      for (const w of sockets) { w.on('close', (c) => closed.push(c)); w.on('error', () => {}); }
      await expect.poll(() => sockets.filter((w) => w.readyState === WebSocket.OPEN).length).toBe(30);
      await new Promise((r) => setTimeout(r, 300));
      expect(closed).toEqual([]);
    } finally { for (const w of sockets) w.terminate(); await s.close(); }
  });
});

test.describe('recordings', () => {
  test('the default grows with the machine; MAX_RECORDINGS sets it', () => {
    expect(defaultMaxRecordings({})).toBe(Math.max(4, 2 * os.cpus().length));
    expect(defaultMaxRecordings({ MAX_RECORDINGS: '12' })).toBe(12);
  });

  test('past the limit the answer says what to do', async () => {
    const { s, tokens: [a, b], call } = await team('rec', 2, { maxSessions: 1 });
    try {
      const body = { url: `http://localhost:${s.port}/fixtures/form.html`, workspaceId: 'team' };
      expect((await call(a, 'POST', '/api/sessions', body)).status).toBe(200);
      const second = await call(b, 'POST', '/api/sessions', body);
      expect(second.status).toBe(429);
      expect((await second.json() as { error: string }).error).toContain('MAX_RECORDINGS');
    } finally { await s.close(); }
  });
});
