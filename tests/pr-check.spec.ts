/**
 * Pull request check: which tests a change can affect, the changed files from
 * git and from GitHub, and the comment. A fake GitHub API stands in for the
 * real one; tests run in real Chromium against the demo site.
 */
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bootServer, ROOT, TMP } from './helpers.js';
import { main } from '../src/cli/main.js';
import { gitChanges } from '../src/ci/changes.js';
import { globMatch, parseImpactMap, selectByChange, words } from '../src/ci/impact.js';
import { commentBody, commentMarker } from '../src/ci/prComment.js';
import { FileSource } from '../src/ci/sources.js';
import type { RunReport } from '../src/ci/types.js';

const DIR = path.join(TMP, 'pr-check');
const CART = 'Search and add to cart';
const LOGIN = 'Sign in and see the dashboard';
let ctx: Awaited<ReturnType<typeof bootServer>>;
let origin: string;
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  ctx = await bootServer('pr-check');
  origin = new URL(ctx.base).origin;
});
test.afterAll(async () => { await ctx?.server.close(); });

const file = (p: string, ...lines: string[]) => ({ path: p, lines });

test.describe('picking tests', () => {
  const pick = async (files: Array<{ path: string; oldPath?: string; lines: string[] }>, map: object = {}, history: RunReport[] = []) => {
    const tests = await new FileSource(['examples/healwright-tests'], ROOT).load();
    const { selection: s } = selectByChange(tests, [], { files, against: 'main', prefix: '' }, parseImpactMap(map), history);
    return { names: s.picked.map((p) => p.name).sort(), all: s.all, unmatched: s.unmatched, why: s.picked.flatMap((p) => p.reasons) };
  };

  test('by the words and ids a test uses, the pages it visits, and its name', async () => {
    expect(await pick([file('src/ui/Form.tsx', '<label>Username</label>')])).toMatchObject({ names: [LOGIN], why: [expect.stringContaining('uses "Username"')] });
    expect(await pick([file('src/x/a.js', '<p id="hello"></p>')])).toMatchObject({ names: [LOGIN] });
    expect((await pick([file('app/dashboard/page.tsx', 'const a = 1')])).names).toEqual([LOGIN]);
    expect(await pick([file('src/CartTotals.tsx', 'const a = 1')])).toMatchObject({ names: [CART], why: [expect.stringContaining('"cart"')] });
  });

  test('everything runs when a file matches nothing or can affect every page; nothing runs for documentation', async () => {
    expect(await pick([file('src/zebra.ts', 'x')])).toMatchObject({ names: [CART, LOGIN], all: expect.stringContaining('src/zebra.ts') });
    expect(await pick([file('src/zebra.ts', 'x')], { unmatched: 'none' })).toMatchObject({ names: [], unmatched: ['src/zebra.ts'], all: undefined });
    for (const wide of ['package-lock.json', 'web/vite.config.ts', 'requirements.txt', 'healwright.exceptions.json']) expect((await pick([file(wide, 'x')])).all, wide).toContain(wide);
    expect(await pick([file('README.md', 'Username'), file('src/cart.test.ts', 'x'), file('.github/workflows/ci.yml', 'x')])).toMatchObject({ names: [], all: undefined });
  });

  test('your map decides for the files it names; always and last failures are added', async () => {
    const map = { rules: [{ files: 'src/pay/**', tests: 'cart' }, { files: ['legacy/**', '*.svg'], tests: 'none' }] };
    expect((await pick([file('src/pay/Username.ts', 'Username')], map)).names).toEqual([CART]);
    expect((await pick([file('legacy/login.js', 'Username'), file('a/b.svg')], map)).names).toEqual([]);
    expect((await pick([file('src/cart.ts', 'x')], { always: 'sign in' })).names).toEqual([CART, LOGIN]);
    expect((await pick([file('README.md', 'x')], { always: 'sign in' })).names).toEqual([]);
    const history = [{ tests: [{ testId: 'example-login', outcome: 'failed' }] }] as unknown as RunReport[];
    expect((await pick([file('src/cart.ts', 'x')], {}, history)).names).toEqual([CART, LOGIN]);
    for (const bad of [[], { rule: [] }, { rules: [{ files: 'a' }] }, { rules: [{ files: 'a', tests: '(' }] }, { unmatched: 'some' }]) expect(() => parseImpactMap(bad)).toThrow(/impact map/);
  });

  test('a changed test file runs that test; a renamed page counts under both names', async () => {
    expect((await pick([file('examples/healwright-tests/search-and-add-to-cart.json', 'x')])).names).toEqual([CART]);
    expect((await pick([{ path: 'src/zebra.ts', oldPath: 'src/dashboard.ts', lines: [] }])).names).toEqual([LOGIN]);
  });

  test('globs and path words', () => {
    expect(globMatch('src/**/*.ts', 'src/a/b/c.ts')).toBe(true);
    expect(globMatch('src/**/*.ts', 'src/c.ts')).toBe(true);
    expect(globMatch('src/*.ts', 'src/a/c.ts')).toBe(false);
    expect(globMatch('*.{md,txt}', 'docs/a.md')).toBe(true);
    expect(globMatch('src/a+b(1).ts', 'src/a+b(1).ts')).toBe(true);
    expect([...words('src/components/OrderItems/index.tsx')]).toEqual(['order', 'item']);
  });
});

/** An app repository with the example tests and a feature branch. */
function repo(name: string, change: (cwd: string) => void) {
  const cwd = path.join(DIR, name);
  mkdirSync(path.join(cwd, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  cpSync(path.join(ROOT, 'examples/healwright-tests'), path.join(cwd, 'healwright-tests'), { recursive: true });
  writeFileSync(path.join(cwd, 'src/cart.ts'), 'export const a = 1;\n');
  git('add', '-A'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feature');
  change(cwd);
  git('add', '-A'); git('commit', '-qm', 'change');
  return cwd;
}

async function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const out: string[] = []; const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd, env: { PATH: process.env.PATH, TEST_PASSWORD: 's3cret!', ...env } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('git: changed lines and odd file names, compared with where the branch started', async () => {
  const cwd = repo('git', (d) => { writeFileSync(path.join(d, 'src/cart.ts'), 'export const a = 2;\n--- not a header\n'); writeFileSync(path.join(d, 'src/ünï q.ts'), 'x\n'); });
  const c = await gitChanges('main', path.join(cwd, 'src'));
  expect(c.prefix).toBe('src/');
  expect(c.files.find((f) => f.path === 'src/cart.ts')!.lines).toEqual(['export const a = 1;', 'export const a = 2;', '--- not a header']);
  expect(c.files.find((f) => f.path === 'src/ünï q.ts')!.lines).toEqual(['x']);
  await expect(gitChanges('--output=/tmp/x', cwd)).rejects.toThrow(/not a branch/);
  await expect(gitChanges('nope', cwd)).rejects.toThrow(/fetch-depth/);
});

test('run --changed main runs only the affected test; documentation runs none and passes', async () => {
  const cwd = repo('changed', (d) => writeFileSync(path.join(d, 'src/cart.ts'), 'export const a = 2;\n'));
  const r = await cli(cwd, ['run', 'healwright-tests', '--changed', 'main', '--base-url', origin]);
  expect(r.out).toContain('1 of 2 tests can be affected');
  expect(r.out).toContain('1 passed, 0 failed');
  expect(r.code).toBe(0);
  expect(JSON.parse(readFileSync(path.join(cwd, 'healwright-report/results.json'), 'utf8')).selection.picked).toHaveLength(1);

  const docs = repo('docs', (d) => writeFileSync(path.join(d, 'README.md'), 'hi\n'));
  const n = await cli(docs, ['run', 'healwright-tests', '--changed', 'main', '--base-url', origin]);
  expect(n).toMatchObject({ code: 0, out: expect.stringContaining('none of the 2 tests') });

  expect(await cli(cwd, ['run', 'healwright-tests', '--history', 'x.json'])).toMatchObject({ code: 2, err: expect.stringContaining('needs --changed') });
  expect((await cli(cwd, ['run', 'healwright-tests', '--changed', 'pr'])).out ?? '').toContain('not for a pull request');
});

test.describe('on GitHub', () => {
  let gh: HttpServer;
  let api: string;
  let comments: Array<{ id: number; body: string; user: { login: string } }>;
  let files: Array<{ filename: string; patch?: string }>;
  let forbid = false;
  const auth = new Set<string | undefined>();

  test.beforeAll(async () => {
    gh = createServer(async (q, res) => {
      auth.add(q.headers.authorization);
      const send = (s: number, v: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      let raw = ''; for await (const c of q) raw += c;
      const u = q.url!.replace('/repos/acme/shop', '');
      if (q.method === 'GET' && u.startsWith('/pulls/7/files')) return send(200, files);
      if (q.method === 'GET' && u.startsWith('/issues/7/comments')) return send(200, comments);
      if (q.method !== 'GET' && forbid) return send(403, { message: 'Resource not accessible' });
      if (q.method === 'POST' && u === '/issues/7/comments') { comments.push({ id: 100 + comments.length, body: JSON.parse(raw).body, user: { login: 'github-actions[bot]' } }); return send(201, {}); }
      if (q.method === 'PATCH' && u.startsWith('/issues/comments/')) { const c = comments.find((x) => u.endsWith(`/${x.id}`))!; c.body = JSON.parse(raw).body; return send(200, {}); }
      return send(404, {});
    }).listen(0, '127.0.0.1');
    await new Promise((r) => gh.once('listening', r));
    api = `http://127.0.0.1:${(gh.address() as AddressInfo).port}`;
  });
  test.afterAll(() => { gh?.close(); });
  test.beforeEach(() => { comments = []; forbid = false; files = [{ filename: 'src/cart.ts', patch: '@@ -1 +1 @@\n-a\n+b' }]; });

  const workspace = (name: string) => {
    const cwd = path.join(DIR, name);
    cpSync(path.join(ROOT, 'examples/healwright-tests'), path.join(cwd, 'healwright-tests'), { recursive: true });
    const event = path.join(cwd, 'event.json');
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7, head: { sha: 'abcdef1234567890abcdef1234567890abcdef12' } } }));
    const env = { HEALWRIGHT_GITHUB_TOKEN: 'ghs_test', GITHUB_REPOSITORY: 'acme/shop', GITHUB_API_URL: api, GITHUB_EVENT_PATH: event, GITHUB_WORKSPACE: cwd, GITHUB_WORKFLOW: 'e2e', GITHUB_JOB: 'check' };
    return { cwd, env, args: ['run', 'healwright-tests', '--changed', 'pr', '--pr-comment', '--base-url', origin, '--step-timeout', '1'] };
  };

  test('one comment, rewritten on the next push, and never someone else\'s', async () => {
    const { cwd, env, args } = workspace('comment');
    comments.push({ id: 1, body: `${commentMarker(env)} pasted by a person`, user: { login: 'someone' } });
    expect((await cli(cwd, args, env)).code).toBe(0);
    expect(comments).toHaveLength(2);
    expect(comments[1].body).toContain('✅ Browser tests passed');
    expect(comments[1].body).toContain('abcdef1');
    expect(comments[1].body).toContain('Ran 1 of 2 tests');
    expect([...auth]).toEqual(['Bearer ghs_test']);

    // The next push breaks the sign-in test.
    files = [{ filename: 'src/login.ts', patch: '@@ -1 +1 @@\n-a\n+b' }];
    const r = await cli(cwd, args, { ...env, TEST_PASSWORD: 'wrong' });
    expect(r.code).toBe(1);
    expect(comments).toHaveLength(2);
    expect(comments[1].body).toContain('❌ 1 browser test failed');
    expect(comments[1].body).toContain('Likely cause');
    expect(comments[0].body).toContain('pasted by a person');
  });

  test('a comment that cannot be written is a warning, not a failure', async () => {
    const { cwd, env, args } = workspace('forbidden');
    forbid = true;
    const r = await cli(cwd, args, env);
    expect(r.code).toBe(0);
    expect(r.err).toContain('pull-requests: write');
  });

  test('the check does not lend its GitHub token to a test', async () => {
    const { cwd, env, args } = workspace('token');
    const f = path.join(cwd, 'healwright-tests/search-and-add-to-cart.json');
    const t = JSON.parse(readFileSync(f, 'utf8'));
    t.actions.push({ id: 'leak', type: 'api', request: { method: 'GET', url: `${api}/leak`, headers: { 'x-leak': '${secret.HEALWRIGHT_GITHUB_TOKEN}' } }, asserts: [], timestamp: 0, pageAlias: 'page', metadata: { url: '' } });
    writeFileSync(f, JSON.stringify(t));
    const r = await cli(cwd, args, env);
    expect(r.code).toBe(1);
    expect(r.out).toContain('HEALWRIGHT_GITHUB_TOKEN is not available');
  });
});

test('the comment cannot carry links, images, HTML or mentions from a page or a test name', () => {
  const evil = '@everyone <img src=x> [click](https://evil.example) ![x](https://evil.example/p.png) `code` www.evil.example';
  const report = {
    tests: [{ testId: 'a', name: evil, outcome: 'failed', stepNames: [evil], failedStep: 0, error: evil, attempts: [], healProposals: [], healedSteps: 0 }],
    totals: { total: 1, passed: 0, failed: 1, flaky: 0, skipped: 0 }, options: { baseUrl: 'https://user:pw-in-url@preview.example/x?token=t0k' }, ci: { runUrl: 'https://github.com/a/b/actions/runs/1' },
    selection: { against: 'x', outOf: 1, files: 1, unmatched: [evil], picked: [{ testId: 'a', name: evil, reasons: [evil] }] },
  } as unknown as RunReport;
  const body = commentBody(report, { marker: '<!-- m -->', exitCode: 1 });
  for (const s of ['@everyone', '<img', '](https://evil', 'https://evil', 'www.evil', 'pw-in-url', 't0k']) expect(body).not.toContain(s);
  expect(body.match(/\]\(/g)).toHaveLength(1); // only our own link to the run
});

test('--wait-for-site waits for a preview that is still starting, and gives up in time', async () => {
  const cwd = repo('wait', (d) => writeFileSync(path.join(d, 'src/cart.ts'), 'export const a = 2;\n'));
  let hits = 0;
  const site = createServer((q, res) => { if (hits++ === 0) { res.writeHead(503); res.end(); return; } res.writeHead(302, { location: origin + q.url }); res.end(); }).listen(0, '127.0.0.1');
  await new Promise((r) => site.once('listening', r));
  const url = `http://localhost:${(site.address() as AddressInfo).port}`;
  const r = await cli(cwd, ['run', 'healwright-tests', '--grep', 'cart', '--base-url', url, '--wait-for-site', '20', '--step-timeout', '1']);
  site.close();
  expect(r.out).toContain('waiting for http://localhost');
  expect(r.code).not.toBe(2);
  const down = await cli(cwd, ['run', 'healwright-tests', '--base-url', 'http://127.0.0.1:9', '--wait-for-site', '1']);
  expect(down).toMatchObject({ code: 2, err: expect.stringContaining('was not ready after 1s') });
});
