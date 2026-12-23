/**
 * Bug-catching score: bugs planted in the JSON a page receives, and which
 * tests notice. Real Chromium against a small shop with a cookie sign-in.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TMP } from './helpers.js';
import { main } from '../src/cli/main.js';
import { endpointOf, plant, shapeOf, wrongValue } from '../src/bugscore/mutate.js';
import { bugScoreHtml, bugScoreMarkdown } from '../src/bugscore/report.js';
import { onPage, type BugScore } from '../src/bugscore/score.js';
import type { Action, NetworkRule } from '../src/model/actions.js';

const DIR = path.join(TMP, 'bug-score');
const PAGE = `<!doctype html><title>Cart</title><h1>Cart</h1><p id="time"></p><p id="visits"></p><ul id="items"></ul><p id="total"></p><p id="owner"></p>
<script>
document.getElementById('time').textContent = 'Updated ' + new Date().toTimeString().slice(0, 8);
fetch('/api/cart/1042?x=' + Math.random()).then((r) => r.json()).then((c) => {
  document.getElementById('visits').textContent = 'Visit ' + c.visits;
  for (const i of c.items) { const li = document.createElement('li'); li.textContent = i.name + ' $' + i.price.toFixed(2); document.getElementById('items').append(li); }
  document.getElementById('total').textContent = 'Total $' + (c.totalCents / 100).toFixed(2);
  document.getElementById('owner').textContent = 'Card ' + c.owner;
}).catch(() => { document.getElementById('total').textContent = 'Something went wrong'; });
</script>`;

let app: HttpServer;
let base: string;
let calls = 0;
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  app = createServer((q, res) => {
    if (q.url!.startsWith('/api/cart/')) {
      calls++;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ id: 1042, visits: calls, note: 'internal', totalCents: 4250, owner: 'hunter22', items: [{ sku: 1, name: 'Red shoe', price: 40 }, { sku: 2, name: 'Socks', price: 2.5 }] }));
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(q.url === '/static' ? '<h1>About</h1>' : PAGE);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(() => { app?.close(); });

const see = (text: string) => ({ type: 'assert', assertion: { kind: 'containsText', expected: text }, target: { selectors: [{ strategy: 'css', value: 'body', score: 50 }] } });
function saved(name: string, steps: object[], extra: object = {}) {
  const actions = steps.map((s, i) => ({ id: `s${i}`, timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/cart` }, ...s })) as unknown as Action[];
  return { id: name.toLowerCase().replace(/\W+/g, '-'), name, projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {}, actions, ...extra };
}
const go = (p = '/cart') => ({ type: 'navigate', url: base + p });

async function score(name: string, tests: object[], args: string[] = [], env: Record<string, string> = {}) {
  const cwd = path.join(DIR, name);
  mkdirSync(path.join(cwd, 't'), { recursive: true });
  tests.forEach((t, i) => writeFileSync(path.join(cwd, 't', `${i}.json`), JSON.stringify(t)));
  const out: string[] = []; const err: string[] = [];
  const code = await main(['bug-score', 't', '--workers', '2', '--step-timeout', '1', ...args], { out: (s) => out.push(s), err: (s) => err.push(s), cwd, env: { PATH: process.env.PATH, ...env } });
  let report: BugScore | undefined;
  try { report = JSON.parse(readFileSync(path.join(cwd, 'healwright-bug-score/bug-score.json'), 'utf8')); } catch { /* --list or an error */ }
  return { code, out: out.join('\n'), err: err.join('\n'), cwd, report: report! };
}
const verdictOf = (r: BugScore, kind: string, at: string) => r.bugs.find((b) => b.kind === kind && b.path.join('.') === at)?.verdict;

test('says which planted bugs a test catches, which it misses, and the check to add', async () => {
  const r = await score('mixed', [saved('Cart total', [go(), see('Total $42.50')])], ['--max-bugs', '30']);
  expect(r.code, r.err).toBe(0);
  expect(verdictOf(r.report, 'error', '')).toBe('caught');
  expect(verdictOf(r.report, 'wrong-value', 'totalCents')).toBe('caught');
  expect(verdictOf(r.report, 'wrong-value', 'items.[].price')).toBe('missed');
  expect(verdictOf(r.report, 'wrong-value', 'items.[].name')).toBe('missed');
  expect(verdictOf(r.report, 'empty-list', 'items')).toBe('missed');
  expect(verdictOf(r.report, 'missing-item', 'items')).toBe('missed');
  // Not shown anywhere, or different on every visit: neither says anything about the test.
  expect(verdictOf(r.report, 'wrong-value', 'note')).toBe('no-effect');
  expect(verdictOf(r.report, 'wrong-value', 'visits')).toBe('no-effect');
  expect(r.report.bugs.some((b) => b.path.includes('id'))).toBe(false);

  const { caught, missed, score: s } = r.report;
  expect(s).toBe(Math.floor((100 * caught) / (caught + missed)));
  const price = r.report.trials.find((t) => t.bugId.includes('price'))!;
  expect(price).toMatchObject({ step: 1, expected: 'Red shoe $40.00', shown: 'Red shoe $41.00' });
  expect(r.out).toContain('GET /api/cart/* returns a wrong items[].price');
  expect(r.out).toContain('Add a check for "Red shoe $40.00"');
  expect(r.report.trials.find((t) => t.bugId.includes('totalCents'))).toMatchObject({ by: 'check', step: 2 });
  expect(readFileSync(path.join(r.cwd, 'healwright-bug-score/index.html'), 'utf8')).toContain('Checks to add');
});

test('a bug counts as caught when any test notices, and --fail-under gates on the score', async () => {
  const weak = saved('Opens the cart', [go(), see('Cart')]);
  const strong = saved('Cart lines', [go(), see('Red shoe $40.00'), see('Socks $2.50'), see('Total $42.50'), see('Card hunter22')]);
  const both = await score('both', [weak, strong], ['--max-bugs', '6', '--fail-under', '100']);
  expect(both.err).toBe('');
  expect(both.code).toBe(0);
  expect(both.report).toMatchObject({ score: 100, missed: 0, tests: [{ name: 'Opens the cart', caught: 0, missed: 6 }, { name: 'Cart lines', caught: 6, missed: 0 }] });

  const alone = await score('weak', [weak], ['--max-bugs', '3', '--fail-under', '50']);
  expect(alone.report).toMatchObject({ score: 0, caught: 0, missed: 3 });
  expect(alone.report.untried).toBeGreaterThan(0);
  expect(alone).toMatchObject({ code: 1, err: expect.stringContaining('--fail-under is 50') });
});

test('tests that fail on their own, use no data or fake it are left out, with the reason', async () => {
  const mock: NetworkRule[] = [{ id: 'm', url: '**/api/cart/**', action: 'mock', status: 200, contentType: 'application/json', body: '{"visits":1,"totalCents":100,"owner":"x","items":[]}' }];
  const r = await score('left-out', [
    saved('Broken already', [go(), see('Total $1')]), saved('Static page', [go('/static'), see('About')]),
    saved('Faked data', [go(), see('Cart')], { network: mock }), saved('Flaky', [go()], { quarantine: { reason: 'x', at: 0 } }),
  ], ['--max-bugs', '3']);
  const why = Object.fromEntries(r.report.tests.map((t) => [t.name, t.skipped]));
  expect(why['Broken already']).toMatch(/does not pass without a bug/);
  expect(why['Static page']).toMatch(/no JSON data/);
  expect(why.Flaky).toBe('quarantined');
  expect(r.report).toMatchObject({ score: null, caught: 0, missed: 0 });
  expect(r.code).toBe(0);
  expect((await score('all-broken', [saved('Broken', [go(), see('nope')])]))).toMatchObject({ code: 1, err: expect.stringContaining('nothing to score') });
});

test('--list plants nothing, and secrets on the page stay out of the report', async () => {
  const t = saved('Owner', [go(), { type: 'api', request: { method: 'GET', url: `${base}/api/cart/1`, headers: { 'x-pass': '${secret.CARD_OWNER}' } }, asserts: [] }, see('Cart')]);
  const before = calls;
  const l = await score('list', [t], ['--list', '--max-bugs', '2'], { CARD_OWNER: 'hunter22' });
  expect(l).toMatchObject({ code: 0, report: undefined });
  expect(l.out).toContain('2 run(s) with a bug');
  expect(calls - before).toBe(4); // two clean runs, each with one page and one API call

  const r = await score('secret', [t], ['--max-bugs', '30'], { CARD_OWNER: 'hunter22' });
  expect(verdictOf(r.report, 'wrong-value', 'owner')).toBe('missed');
  for (const f of ['bug-score.json', 'index.html', 'summary.md']) expect(readFileSync(path.join(r.cwd, 'healwright-bug-score', f), 'utf8'), f).not.toContain('hunter22');
  expect(r.out).not.toContain('hunter22');
  expect(await score('bad', [t], ['--max-bugs', '0'])).toMatchObject({ code: 2 });
});

test('a check of an unknown type fails instead of passing without doing anything', async () => {
  const cwd = path.join(DIR, 'unknown');
  mkdirSync(path.join(cwd, 't'), { recursive: true });
  const body = see('x').target;
  const cases = [
    { type: 'assert', assertion: { kind: 'containText', expected: 'not on the page' }, target: body },
    { type: 'assert', assertion: { kind: 'containText', expected: 'x', negate: true }, target: body },
  ];
  cases.forEach((s, i) => writeFileSync(path.join(cwd, 't', `${i}.json`), JSON.stringify(saved(`Typo ${i}`, [go('/static'), s]))));
  const out: string[] = [];
  const code = await main(['run', 't', '--step-timeout', '1'], { out: (s) => out.push(s), err: () => {}, cwd, env: { PATH: process.env.PATH } });
  expect(code).toBe(1);
  expect(out.join('\n')).toContain('0 passed, 2 failed');
  expect(out.join('\n')).toContain('Unknown check type "containText". Use one of: visible');
});

test('planting: only the named value changes, and answers without it are left alone', () => {
  const json = JSON.parse('{"a":[{"p":1,"q":"x"},{"p":2.5}],"ok":true,"__proto__":{"z":1}}');
  expect(plant(json, { kind: 'wrong-value', path: ['a', '[]', 'p'] })!.json).toEqual(JSON.parse('{"a":[{"p":2,"q":"x"},{"p":3.5}],"ok":true,"__proto__":{"z":1}}'));
  expect(plant(json, { kind: 'missing-item', path: ['a'] })!.json).toMatchObject({ a: [{ p: 2.5 }] });
  expect(plant([1, 2], { kind: 'empty-list', path: [] })!.json).toEqual([]);
  expect(plant({ b: 1 }, { kind: 'empty-list', path: ['a'] })).toBeUndefined();
  expect(plant({}, { kind: 'wrong-value', path: ['constructor'] })).toBeUndefined();
  expect(json.a[0].p).toBe(1);

  expect(wrongValue('2026-12-23T10:00:00Z')).toBe('2025-12-23T10:00:00Z');
  expect(wrongValue('Zoe 9')).toBe('Apf 0');
  expect(wrongValue('日本')).toBe('本日');
  for (const [v, k] of [['https://x.example', 'link'], ['abc', 'userId'], [7, 'id'], ['abc', 'access_token'], [null, 'a'], ['', 'a']] as const) expect(wrongValue(v, k), String(k)).toBeUndefined();
  expect(wrongValue(3, 'paid')).toBe(4); // "paid" is not an id
  expect(shapeOf({ rows: [], n: 1 }).lists).toEqual([]);

  expect(endpointOf('GET', 'https://a.example/v1/orders/123/items?token=t')).toBe('GET https://a.example/v1/orders/*/items');
  expect(endpointOf('POST', 'https://a.example/graphql', '{"operationName":"Cart"}')).toBe('POST https://a.example/graphql Cart');
  expect(onPage(4250, 'Total $42.50')).toBe(true);
  expect(onPage(1299, '1,299 items')).toBe(true);
  expect(onPage(4, 'Total 42')).toBe(false);
});

test('page text cannot add markup, links or mentions to the reports', () => {
  const evil = '<img src=x> @team [a](https://evil.example)';
  const r = {
    score: 0, caught: 0, missed: 1, ignored: 0, untried: 0, startedAt: 0, finishedAt: 1, tests: [{ testId: 't', name: evil, source: '', caught: 0, missed: 1, untried: 0 }],
    bugs: [{ id: 'b', endpoint: 'GET https://a.example/api', kind: 'wrong-value', path: [evil], verdict: 'missed', caughtBy: [], missedBy: [evil] }],
    trials: [{ bugId: 'b', testId: 't', verdict: 'missed', step: 1, expected: evil, shown: evil }],
  } as unknown as BugScore;
  expect(bugScoreHtml(r)).not.toContain('<img');
  const markdown = bugScoreMarkdown(r);
  for (const s of ['<img', '@team', '](', 'https://evil']) expect(markdown).not.toContain(s);
});
