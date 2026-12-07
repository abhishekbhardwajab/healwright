/**
 * Faster feedback: --shard (round-robin and duration-balanced), --last-failed,
 * and healwright merge, unit-level and through the CLI on real runs.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { TMP, ROOT } from './helpers.js';
import { durationsFrom, failedIds, mergeReports, parseShard, shardTests } from '../src/ci/select.js';
import { ConfigError } from '../src/ci/sources.js';
import { main } from '../src/cli/main.js';
import type { Action, TestCase } from '../src/model/actions.js';
import type { LoadedTest, RunReport, TestRunResult } from '../src/ci/types.js';

const DIR = path.join(TMP, 'fast');
const lt = (id: string): LoadedTest => ({ test: { id, name: id } as TestCase, source: `${id}.json` });

test('shards: every test runs in exactly one shard; durations balance the wall time', () => {
  expect(parseShard('2/3')).toEqual({ index: 2, total: 3 });
  for (const bad of ['0/3', '4/3', '1', 'a/b', '1/0']) expect(() => parseShard(bad)).toThrow(ConfigError);

  const tests = Array.from({ length: 10 }, (_, i) => lt(`t${String(i).padStart(2, '0')}`));
  const shuffled = [...tests].reverse();
  const parts = [1, 2, 3].map((index) => shardTests(shuffled, { index, total: 3 }).map((t) => t.test.id));
  expect(parts.flat().sort()).toEqual(tests.map((t) => t.test.id));
  expect(parts.map((p) => p.length)).toEqual([4, 3, 3]);
  expect(shardTests(tests, { index: 1, total: 1 })).toHaveLength(10);

  // One slow test and many fast ones: the slow one gets a shard to itself.
  const d = new Map<string, number>([['t00', 60_000], ...tests.slice(1).map((t) => [t.test.id, 5_000] as [string, number])]);
  const balanced = [1, 2].map((index) => shardTests(tests, { index, total: 2 }, d));
  expect(balanced.flat().length).toBe(10);
  const load = balanced.map((p) => p.reduce((n, t) => n + d.get(t.test.id)!, 0));
  expect(Math.abs(load[0] - load[1])).toBeLessThanOrEqual(15_000);
  expect(balanced.find((p) => p.some((t) => t.test.id === 't00'))!.length).toBeLessThan(5);
});

const result = (testId: string, outcome: TestRunResult['outcome'], durationMs = 1000): TestRunResult =>
  ({ testId, name: testId, projectId: 'p', source: `${testId}.json`, outcome, durationMs, stepNames: [], attempts: [], healedSteps: outcome === 'passed' ? 1 : 0, healProposals: [] });
const report = (startedAt: number, tests: TestRunResult[], extra: Partial<RunReport> = {}): RunReport => ({
  tool: 'healwright', version: 1, tenant: 'default', startedAt, finishedAt: startedAt + 5000, ci: { provider: 'local' },
  options: { workers: 1, retries: 0, aiHealing: 'off', failOnFlaky: false }, totals: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, healedSteps: 0 }, tests, ...extra,
});

test('last failed and merge: ids, durations, totals, later results win, tenants must match', () => {
  const a = report(1000, [result('a', 'passed', 3000), result('b', 'failed')]);
  const b = report(2000, [result('c', 'flaky'), result('b', 'passed', 1500)]);
  expect([...failedIds(a)]).toEqual(['b']);
  expect([...failedIds(b)]).toEqual(['c']);
  expect(durationsFrom([a, b]).get('b')).toBe(1500);
  const m = mergeReports([b, a]);
  expect(m.tests.map((t) => [t.testId, t.outcome])).toEqual([['a', 'passed'], ['b', 'passed'], ['c', 'flaky']]);
  expect(m.totals).toEqual({ total: 3, passed: 2, failed: 0, flaky: 1, skipped: 0, healedSteps: 2 });
  expect([m.startedAt, m.finishedAt]).toEqual([1000, 7000]);
  expect(() => mergeReports([a, report(0, [], { tenant: 'other' })])).toThrow(/different tenants/);
  expect(() => mergeReports([])).toThrow(ConfigError);
});

test('data rows and browsers: last-failed and shard times use the saved test id; merge keeps each browser', () => {
  const r = report(1000, [result('d#1', 'passed', 2000), result('d#2', 'failed', 3000), { ...result('e', 'passed', 1000), browser: 'firefox' }, result('e', 'failed', 1500)]);
  expect([...failedIds(r)].sort()).toEqual(['d', 'e']);
  const d = durationsFrom([r]);
  expect(d.get('d')).toBe(5000);
  expect(d.get('e')).toBe(2500);
  const m = mergeReports([r]);
  expect(m.tests.map((t) => `${t.testId}@${t.browser ?? 'chromium'}`)).toEqual(['d#1@chromium', 'd#2@chromium', 'e@firefox', 'e@chromium']);
});

let app: HttpServer;
let base: string;
let failing = true;
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  app = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>${req.url === '/flaky' && failing ? 'Broken' : 'OK'}</title><link rel="icon" href="data:,"><h1>hi</h1>`);
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise((r) => app.close(r)); });

const tc = (id: string, pathName: string): TestCase => ({
  id, name: id, projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 640, height: 480 }, variables: {},
  actions: [
    { id: 'n', type: 'navigate', url: base + pathName, timestamp: 0, pageAlias: 'page', metadata: { url: base } },
    { id: 'a', type: 'assert', assertion: { kind: 'title', expected: 'OK' }, timestamp: 0, pageAlias: 'page', metadata: { url: base } },
  ] as Action[],
});

test('CLI: shard a suite, merge the shards, then re-run only what failed', async () => {
  const src = path.join(DIR, 'tests');
  mkdirSync(src, { recursive: true });
  for (const id of ['alpha', 'bravo', 'charlie', 'delta']) writeFileSync(path.join(src, `${id}.json`), JSON.stringify(tc(id, '/ok')));
  writeFileSync(path.join(src, 'echo.json'), JSON.stringify(tc('echo', '/flaky')));
  const out: string[] = [];
  const cli = (args: string[]) => main(args, { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });

  const codes = [];
  for (const i of [1, 2]) codes.push(await cli(['run', src, '--shard', `${i}/2`, '--report-dir', path.join(DIR, `shard-${i}`), '--step-timeout', '2']));
  expect(out.join('\n')).toContain('shard 1/2: 3 of 5 test(s)');
  expect(out.join('\n')).toContain('shard 2/2: 2 of 5 test(s)');
  expect(codes.sort()).toEqual([0, 1]); // echo fails in one of them

  out.length = 0;
  expect(await cli(['merge', path.join(DIR, 'shard-1/results.json'), path.join(DIR, 'shard-2/results.json'), '--report-dir', path.join(DIR, 'merged')])).toBe(1);
  expect(out.join('\n')).toContain('Merged 2 report(s): 5 tests, 4 passed, 1 failed, 0 flaky');
  const merged = JSON.parse(readFileSync(path.join(DIR, 'merged/results.json'), 'utf8')) as RunReport;
  expect(merged.tests.map((t) => t.testId).sort()).toEqual(['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  expect(readFileSync(path.join(DIR, 'merged/junit.xml'), 'utf8')).toContain('tests="5" failures="1"');
  const shot = merged.tests.find((t) => t.testId === 'echo')!.attempts[0].steps[1].screenshot!;
  expect(existsSync(path.join(DIR, 'merged/artifacts', shot))).toBe(true); // screenshots came along
  expect(readdirSync(path.join(DIR, 'merged/artifacts')).length).toBeGreaterThanOrEqual(2);

  // Fix the app, re-run only the failure.
  failing = false;
  out.length = 0;
  expect(await cli(['run', src, '--last-failed', path.join(DIR, 'merged/results.json'), '--report-dir', path.join(DIR, 'rerun')])).toBe(0);
  expect(out.join('\n')).toContain('--last-failed: 1 test(s) failed or were flaky last time; 1 of them found');
  expect((JSON.parse(readFileSync(path.join(DIR, 'rerun/results.json'), 'utf8')) as RunReport).tests.map((t) => t.testId)).toEqual(['echo']);

  // Nothing failed: nothing to do, green.
  out.length = 0;
  expect(await cli(['run', src, '--last-failed', path.join(DIR, 'rerun/results.json'), '--report-dir', path.join(DIR, 'rerun2')])).toBe(0);
  expect(out.join('\n')).toContain('nothing to re-run');

  // Balanced shards from durations; bad inputs are configuration errors.
  out.length = 0;
  expect(await cli(['run', src, '--shard', '1/2', '--durations', path.join(DIR, 'merged/results.json'), '--list'])).toBe(0);
  expect(out.join('\n')).toMatch(/shard 1\/2: \d of 5 test\(s\)/);
  expect(await cli(['run', src, '--shard', '3/2'])).toBe(2);
  expect(await cli(['run', src, '--last-failed', path.join(DIR, 'nope.json')])).toBe(2);
  expect(await cli(['merge'])).toBe(2);
});
