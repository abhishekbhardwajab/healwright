/**
 * Null/undefined crash hunt. The fuzzer (tests/fuzz/api-fuzz.ts) sends
 * malformed input to every API route and checks that nothing answers with a
 * crash message or a 5xx, nothing hangs, and nothing saved breaks reading
 * endpoints for the rest of the workspace. The other tests replay the crashes
 * it found.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { startServer } from '../src/server/index.js';
import { fuzz, summarize } from './fuzz/api-fuzz.js';
import { bootFuzzTarget, FUZZ_SKIP } from '../scripts/fuzz-api.js';
import { normalizeAction, normalizeActions, repairStoredTest } from '../src/model/validate.js';
import { toTestCase } from '../src/ci/sources.js';
import { ROOT, TMP, type Server } from './helpers.js';

const servers: Server[] = [];
test.afterAll(async () => { for (const s of servers) await s.close(); });

test('fuzz: every API route survives malformed input (no crash messages, 5xx, hangs or poisoned data)', async () => {
  test.setTimeout(300_000);
  const t = await bootFuzzTarget(path.join(TMP, 'fuzz-api-spec'));
  servers.push(t.server);
  try {
    const probes = ['/api/tests', `/api/tests/${t.testId}`, `/api/workspaces/${t.ws}/insights`, '/api/lint', `/api/workspaces/${t.ws}/planner`, `/api/tests/${t.testId}/export?format=playwright-ts`, `/api/tests/${t.testId}/lint`];
    const a = await fuzz({ base: t.base, ids: t.ids, probes, skip: FUZZ_SKIP, root: ROOT });
    const b = await fuzz({ base: t.base, ids: { ...t.ids, id: t.testId }, probes: ['/api/tests'], skip: FUZZ_SKIP, root: ROOT });
    const findings = [...a.findings, ...b.findings].filter((f) => !(f.kind === 'poisoned' && f.route.startsWith('DELETE')));
    expect(a.routes).toBeGreaterThan(100);
    expect(summarize(findings)).toEqual([]);
    expect(t.unhandled()).toBe(0);
  } finally { t.done(); }
});

test('a WebSocket frame of "null" (or any non-object) no longer stops the server', async () => {
  const server = await startServer({ port: 0, dataDir: path.join(TMP, 'fuzz-ws'), ai: null, rateLimit: false, grid: false });
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { origin: base });
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  for (const frame of ['null', '[]', '1', '"x"', '{"t":"input"}', '{"t":"input","sessionId":"x","ev":null}', '{"t":"input","sessionId":{},"ev":{}}', 'not json']) ws.send(frame);
  await new Promise((r) => setTimeout(r, 300));
  expect((await fetch(`${base}/api/status`)).status).toBe(200);
  ws.close();
});

test('steps are checked on the way in: junk is refused with a message that names the step', () => {
  expect(() => normalizeActions([null])).toThrow(/Step 1 is not a step object/);
  expect(() => normalizeActions([{ type: 'click' }])).toThrow(/Step 1 \(click\) needs an element/);
  expect(() => normalizeActions([{ type: 'click', target: { selectors: 'x' } }])).toThrow(/usable selector/);
  expect(() => normalizeActions([{ type: 'nope' }])).toThrow(/unknown type/);
  expect(() => normalizeActions('x')).toThrow(/list of steps/);
  expect(() => normalizeActions([{ type: 'navigate' }])).toThrow(/needs a url/);
  expect(() => normalizeActions([{ type: 'press' }])).toThrow(/needs a key/);
  expect(() => normalizeActions([{ type: 'assert', assertion: null }])).toThrow(/assertion/);
  const [a] = normalizeActions([{ type: 'fill', value: 5, target: { selectors: [{ strategy: 'css', value: '#q' }, null, 'x'] }, metadata: null, timestamp: 'x', pageAlias: null }]);
  expect(a).toMatchObject({ type: 'fill', value: '5', pageAlias: 'page', metadata: { url: '' }, target: { tagName: '', selectors: [{ strategy: 'css', value: '#q', score: 0 }] } });
  expect(typeof a.id).toBe('string');
  expect(normalizeAction({ type: 'select', values: 'x', target: { selectors: [{ strategy: 'css', value: 's' }] } }, 'Step 1')).toMatchObject({ values: ['x'] });
  // Duplicate ids are made unique.
  const two = normalizeActions([{ id: 'a', type: 'reload' }, { id: 'a', type: 'reload' }]);
  expect(new Set(two.map((x) => x.id)).size).toBe(2);
});

test('the API refuses junk tests instead of saving them (POST, PUT, import)', async () => {
  const server = await startServer({ port: 0, dataDir: path.join(TMP, 'fuzz-put'), ai: null, rateLimit: false, grid: false });
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  const call = async (method: string, p: string, body: unknown) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  expect((await call('POST', '/api/tests', { name: 'x', actions: [null] })).json.error).toMatch(/Step 1/);
  expect((await call('POST', '/api/tests', { name: { a: 1 }, actions: [] })).status).toBe(400);
  expect((await call('POST', '/api/tests', { name: 'v', variables: { a: { b: 1 } } })).status).toBe(400);
  const ok = await call('POST', '/api/tests', { name: 'ok', variables: { n: 5 }, actions: [{ type: 'navigate', url: 'https://example.com' }] });
  expect(ok.status).toBe(200);
  expect(ok.json.variables).toEqual({ n: '5' });
  for (const body of [{ actions: null }, { actions: [1] }, { actions: [{ type: 'click' }] }, { name: [] }, { variables: 'x' }, { dataRows: 'x' }]) {
    const r = await call('PUT', `/api/tests/${ok.json.id}`, body);
    expect(r.status, JSON.stringify(body)).toBe(400);
  }
  expect((await call('PUT', `/api/tests/${ok.json.id}`, null)).status).toBe(400);
  expect((await fetch(`${base}/api/lint`)).status).toBe(200);
});

test('tests saved before the checks are repaired on start: bad steps are turned off, never lost', async () => {
  const t: Record<string, unknown> = { id: 't', name: 7, variables: [], actions: [null, 'x', { type: 'click' }, { type: 'reload' }, { type: 'nope' }] };
  expect(repairStoredTest(t)).toBeGreaterThan(0);
  expect(t.name).toBe('7');
  expect(t.variables).toEqual({});
  const steps = t.actions as Array<{ type: string; disabled?: boolean; name?: string }>;
  expect(steps.map((s) => s.type)).toEqual(['click', 'reload']);
  expect(steps[0]).toMatchObject({ disabled: true, name: expect.stringMatching(/^Needs fixing: .*needs an element/) });

  // A real store file with a poisoned test: every reader works after a restart.
  const dataDir = path.join(TMP, 'fuzz-legacy');
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const first = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: false, encryptAtRest: false, storage: 'json' });
  const ws = (first.store.listWorkspaces?.() ?? [])[0]?.id ?? 'default';
  await first.close();
  const db = JSON.parse((await import('node:fs')).readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  db.tests.bad = { id: 'bad', name: null, projectId: ws, createdAt: 1, updatedAt: 1, viewport: { width: 1280, height: 800 }, variables: null, actions: [null, { type: 'click', target: { selectors: null } }, { type: 'navigate', url: 'https://example.com' }] };
  db.tests.worse = { id: 'worse', name: 'w', projectId: ws, createdAt: 1, updatedAt: 1, viewport: { width: 1280, height: 800 }, variables: {}, actions: 'oops' };
  writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(db));
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: false, encryptAtRest: false });
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  for (const p of ['/api/tests', '/api/tests/bad', '/api/lint', '/api/tests/bad/lint', '/api/tests/bad/export?format=playwright-ts', '/api/tests/worse/export?format=selenium-java', `/api/workspaces/${ws}/insights`, `/api/workspaces/${ws}/flows`]) {
    expect((await fetch(base + p)).status, p).toBe(200);
  }
  const bad = await (await fetch(`${base}/api/tests/bad`)).json();
  expect(bad.actions.map((a: { type: string; disabled?: boolean }) => [a.type, !!a.disabled])).toEqual([['click', true], ['navigate', false]]);
});

test('CI: a test file with junk steps fails with a clear message instead of a crash', () => {
  expect(() => toTestCase({ actions: [{ type: 'click' }] }, 'x')).toThrow(/needs an element/);
  expect(() => toTestCase({ actions: [], variables: { a: [] } }, 'x')).toThrow(/must be text/);
  expect(toTestCase({ actions: [], viewport: 'x', createdAt: 'y' }, 'x')).toMatchObject({ viewport: { width: 1280, height: 800 } });
});
