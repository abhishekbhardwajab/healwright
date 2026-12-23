/**
 * New tests run several times before they count (--prove): stable, unstable,
 * slow-server and broken tests against a real page in Chromium, and which
 * tests of a branch are new or changed.
 */
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TMP } from './helpers.js';
import { main } from '../src/cli/main.js';
import { commentBody } from '../src/ci/prComment.js';
import { mergeReports } from '../src/ci/select.js';
import type { RunReport } from '../src/ci/types.js';

const DIR = path.join(TMP, 'prove');
let app: HttpServer;
let base: string;
const visits: Record<string, number> = {};
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  app = createServer((q, res) => {
    const p = q.url!;
    visits[p] = (visits[p] ?? 0) + 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    if (p === '/data') return res.end('Loaded');
    // Every third visit is missing the text; the first visit, the main run, is fine.
    if (p === '/sometimes') return res.end(visits[p] % 3 === 0 ? '<h1>Oops</h1>' : '<h1>Hello</h1>');
    if (p === '/late') return res.end(`<h1>Hello</h1><p id="d">Loading</p><script>fetch('/data').then((r) => r.text()).then((t) => { document.getElementById('d').textContent = t; });</script>`);
    if (p === '/later') return res.end(visits[p] === 1 ? '<h1>Hello</h1>' : '<h1>Gone</h1>');
    res.end('<h1>Hello</h1>');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(() => { app?.close(); });

const see = (css: string, text: string, extra: object = {}) => ({ type: 'assert', assertion: { kind: 'containsText', expected: text }, target: { selectors: [{ strategy: 'css', value: css, score: 50 }] }, ...extra });
const saved = (name: string, page: string, steps: object[] = [see('h1', 'Hello')], extra: object = {}) => ({
  id: name.toLowerCase().replace(/\W+/g, '-'), name, projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {},
  actions: [{ type: 'navigate', url: base + page }, ...steps].map((s, i) => ({ id: `s${i}`, timestamp: 0, pageAlias: 'page', metadata: { url: base + page }, ...s })), ...extra,
});
const write = (cwd: string, file: string, t: object) => { mkdirSync(path.join(cwd, 't'), { recursive: true }); writeFileSync(path.join(cwd, 't', file), JSON.stringify(t)); };

async function run(cwd: string, args: string[], env: Record<string, string> = {}) {
  const out: string[] = []; const err: string[] = [];
  const code = await main(['run', 't', '--step-timeout', '1', '--step-retries', '0', ...args], { out: (s) => out.push(s), err: (s) => err.push(s), cwd, env: { PATH: process.env.PATH, ...env } });
  let report: RunReport | undefined;
  try { report = JSON.parse(readFileSync(path.join(cwd, 'healwright-report/results.json'), 'utf8')); } catch { /* configuration error */ }
  return { code, out: out.join('\n'), err: err.join('\n'), report: report! };
}

test('stable tests pass; unstable and broken ones fail the run and stop early', async () => {
  const cwd = path.join(DIR, 'verdicts');
  write(cwd, 'a.json', saved('Steady', '/steady'));
  write(cwd, 'b.json', saved('Sometimes', '/sometimes'));
  write(cwd, 'c.json', saved('Passed once', '/later'));
  write(cwd, 'd.json', saved('Draft', '/later?draft', [see('h1', 'Hello')], { quarantine: { reason: 'draft', at: 0 } }));
  write(cwd, 'e.json', saved('Fails now', '/steady', [see('h1', 'nope')]));
  const r = await run(cwd, ['--prove', '6', '--no-slow-server', '--workers', '3']);
  const by = Object.fromEntries(r.report.proof!.tests.map((t) => [t.name, t]));
  expect(by.Steady).toMatchObject({ verdict: 'stable', runs: 6, failed: 0, slowRuns: 0 });
  expect(by.Sometimes).toMatchObject({ verdict: 'unstable', runs: 6, failed: 2 });
  expect(by.Sometimes.errors[0].message).toMatch(/Step 2/);
  expect(by['Passed once']).toMatchObject({ verdict: 'broken', runs: 3, failed: 3 });
  expect(by.Draft).toMatchObject({ verdict: 'stable', quarantined: true });
  expect(r.report.proof!.notProven).toEqual(['fails-now']);
  // The repeats are not mixed into the normal results.
  expect(r.report.totals).toMatchObject({ total: 5, passed: 4, failed: 1 });
  expect(r.code).toBe(1);
  expect(r.out).toContain('UNSTABLE Sometimes failed 2 of 6 runs');

  expect((await run(cwd, ['--prove', '2', '--no-slow-server', '--grep', 'Steady|Draft'])).code).toBe(0);
});

test('a test that only works with a fast server is told apart', async () => {
  const cwd = path.join(DIR, 'slow');
  write(cwd, 'a.json', saved('Hurried', '/late', [{ type: 'wait', wait: 'timeout', ms: 150 }, see('#d', 'Loaded', { timeoutMs: 50 })]));
  write(cwd, 'b.json', saved('Patient', '/late', [see('#d', 'Loaded')]));
  const r = await run(cwd, ['--prove', '4', '--workers', '2']);
  const by = Object.fromEntries(r.report.proof!.tests.map((t) => [t.name, t]));
  expect(by.Hurried).toMatchObject({ verdict: 'slow-server', runs: 2, failed: 0, slowRuns: 2, slowFailed: 2 });
  expect(by.Patient).toMatchObject({ verdict: 'stable', slowRuns: 2 });
  expect(r.report.totals.failed).toBe(0);
  expect(r.code).toBe(1);
  const body = commentBody(r.report, { marker: '<!-- m -->', exitCode: 1 });
  expect(body).toContain('1 new or changed test is not stable');
  expect(body).toContain('❌ Hurried failed 2 of 2 runs with a server 0.3 to 0.8 seconds slower');
  expect(readFileSync(path.join(cwd, 'healwright-report/index.html'), 'utf8')).toContain('New and changed tests, run 4 times');
  expect(mergeReports([r.report, { ...r.report, proof: undefined }]).proof!.tests).toHaveLength(2);
});

test('with --changed, only tests whose own file is new or changed are repeated', async () => {
  const cwd = path.join(DIR, 'branch');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' });
  write(cwd, 'old.json', saved('Old', '/steady'));
  write(cwd, 'edited.json', saved('Edited', '/steady'));
  git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-qb', 'feature');
  write(cwd, 'edited.json', saved('Edited', '/steady', [see('h1', 'Hell')]));
  write(cwd, 'new.json', saved('New', '/steady'));
  writeFileSync(path.join(cwd, 'package.json'), '{}');
  git('add', 't', 'package.json'); git('commit', '-qm', 'change');
  const r = await run(cwd, ['--changed', 'main', '--prove', '2', '--workers', '3']);
  expect(r.report.totals.total).toBe(3); // package.json runs everything
  expect(r.report.proof!.tests.map((t) => t.name).sort()).toEqual(['Edited', 'New']);
  expect(r.code).toBe(0);

  git('checkout', '-qb', 'docs'); writeFileSync(path.join(cwd, 'README.md'), 'hi'); git('add', 'README.md'); git('commit', '-qm', 'docs');
  const none = await run(cwd, ['--changed', 'feature', '--prove', '2']);
  expect(none).toMatchObject({ code: 0, out: expect.stringContaining('no new or changed test files') });
  // A push is not a pull request: nothing is new.
  const push = await run(cwd, ['--changed', 'pr', '--prove', '2']);
  expect(push.report.proof).toBeUndefined();
});

test('bad values are refused', async () => {
  const cwd = path.join(DIR, 'verdicts');
  for (const args of [['--prove', '1'], ['--prove', '2.5'], ['--prove', '101'], ['--no-slow-server']]) expect((await run(cwd, args)).code, args.join(' ')).toBe(2);
});
