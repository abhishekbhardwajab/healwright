/**
 * Headless CI runner: test sources, base-URL rewriting, retries/flaky,
 * reports (JUnit, HTML, JSON, GitHub), exit codes, and AI fix write-back.
 * Everything runs against real Chromium and the bundled demo site.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bootServer, record, settle, pickAssert, toTest, TMP, ROOT } from './helpers.js';
import { FakeAi } from './fake-ai.js';
import { main, type Io } from '../src/cli/main.js';
import { detectCi, exitCodeFor, recordedOrigin, withBaseUrl } from '../src/ci/runner.js';
import { ConfigError, FileSource, ServerSource, StoreSource, filterTests } from '../src/ci/sources.js';
import { htmlReport, junitXml, markdownSummary, publishToGitHub } from '../src/ci/reporters.js';
import { JsonFileStore } from '../src/store/Store.js';
import { LocalKeyProvider, isSealed } from '../src/store/crypto.js';
import type { Action, TestCase } from '../src/model/actions.js';
import type { RunReport } from '../src/ci/types.js';
import { startServer } from '../src/server/index.js';

const EXAMPLES = path.join(ROOT, 'examples/healwright-tests');
const DIR = path.join(TMP, 'ci');
let ctx: Awaited<ReturnType<typeof bootServer>>;
let origin: string;

test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  ctx = await bootServer('ci');
  origin = new URL(ctx.base).origin;
});
test.afterAll(async () => { await ctx.server.close(); });

/** Runs the CLI in-process and captures its output. */
async function cli(args: string[], env: NodeJS.ProcessEnv = {}, ai?: Io['ai']) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env }, ai });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const nav = (url: string): Action => ({ id: 'n1', type: 'navigate', url, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } } as Action);
const titleIs = (title: string): Action => ({ id: 'a1', type: 'assert', assertion: { kind: 'title', expected: title }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
const tc = (id: string, actions: Action[], extra: Partial<TestCase> = {}): TestCase =>
  ({ id, name: id, projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {}, actions, ...extra });
const writeJson = (file: string, v: unknown) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(v)); return file; };

test('base URL moves only the recorded origin, and leaves the original test alone', () => {
  const t = JSON.parse(readFileSync(path.join(EXAMPLES, 'sign-in-and-see-the-dashboard.json'), 'utf8')) as TestCase;
  expect(recordedOrigin(t)).toBe('http://localhost:3000');
  t.actions.push({ ...nav('https://cdn.example.com/x'), id: 'other' } as Action);
  t.actions.push({ id: 'u', type: 'assert', assertion: { kind: 'url', expected: 'http://localhost:3000/fixtures/dashboard.html' }, timestamp: 0, pageAlias: 'page', metadata: { url: 'http://localhost:3000/fixtures/dashboard.html' } } as Action);
  const moved = withBaseUrl(t, 'https://staging.example.com/ignored-path');
  const json = JSON.stringify(moved);
  expect(json).not.toContain('localhost:3000');
  expect(moved.startUrl).toBe('https://staging.example.com/fixtures/login.html');
  expect((moved.actions[0] as Extract<Action, { type: 'navigate' }>).url).toBe('https://staging.example.com/fixtures/login.html');
  expect(json).toContain('https://cdn.example.com/x'); // other sites untouched
  expect((moved.actions.at(-1) as Extract<Action, { type: 'assert' }>).assertion.expected).toBe('https://staging.example.com/fixtures/dashboard.html');
  expect(JSON.stringify(t)).toContain('localhost:3000'); // not mutated
  // a look-alike origin is not rewritten
  expect(withBaseUrl(tc('x', [nav('http://localhost:30001/a')], { startUrl: 'http://localhost:3000/' }), 'http://b.test').actions[0]).toMatchObject({ url: 'http://localhost:30001/a' });
});

test('file source: single tests, arrays, { tests }, folders; bad files are configuration errors', async () => {
  const d = path.join(DIR, 'files');
  writeJson(path.join(d, 'one.json'), tc('one', [nav('http://a.test/')]));
  writeJson(path.join(d, 'nested/many.json'), [tc('two', []), { name: 'unnamed', actions: [] }]);
  writeJson(path.join(d, 'wrapped.json'), { tests: [tc('three', [], { projectId: 'q' })] });
  writeFileSync(path.join(d, 'notes.txt'), 'ignored');
  const loaded = await new FileSource([d], DIR).load();
  expect(loaded.map((l) => l.test.id).sort()).toEqual(['many-2', 'one', 'three', 'two']);
  expect(loaded.find((l) => l.test.id === 'one')!.file).toBe(path.join(d, 'one.json'));
  expect(loaded.find((l) => l.test.id === 'two')!.file).toBeUndefined(); // arrays are never rewritten
  expect(loaded.find((l) => l.test.id === 'many-2')!.test).toMatchObject({ name: 'unnamed', projectId: 'default' });

  expect(filterTests(loaded, { project: 'q' }).map((l) => l.test.id)).toEqual(['three']);
  expect(filterTests(loaded, { grep: '^t', grepInvert: 'three' }).map((l) => l.test.id)).toEqual(['two']);
  expect(() => filterTests(loaded, { grep: '(' })).toThrow(ConfigError);

  writeFileSync(path.join(DIR, 'broken.json'), '{nope');
  await expect(new FileSource(['broken.json'], DIR).load()).rejects.toThrow(/invalid JSON/);
  writeJson(path.join(DIR, 'notatest.json'), { hello: 1 });
  await expect(new FileSource(['notatest.json'], DIR).load()).rejects.toThrow(/actions/);
  await expect(new FileSource(['missing'], DIR).load()).rejects.toThrow(/not found/);
});

test('store source reads a studio folder read-only, encrypted or not, scoped to the tenant', async () => {
  const plain = path.join(DIR, 'store-plain');
  const s1 = new JsonFileStore(plain, { keys: null });
  s1.saveTest(tc('plain-test', []));
  s1.flushNow();
  const before = readFileSync(path.join(plain, 'db.json'), 'utf8');
  expect((await new StoreSource(plain).load()).map((l) => l.test.id)).toEqual(['plain-test']);
  expect(readFileSync(path.join(plain, 'db.json'), 'utf8')).toBe(before); // not migrated or rewritten
  expect(existsSync(path.join(plain, '.data-key'))).toBe(false); // no key file created

  const enc = path.join(DIR, 'store-enc');
  const keyEnv = { DATA_KEY: 'a'.repeat(64) };
  const s2 = new JsonFileStore(enc, { keys: new LocalKeyProvider(enc, keyEnv), scope: 'acme' });
  s2.saveTest(tc('secret-test', []));
  s2.flushNow();
  expect(isSealed(JSON.parse(readFileSync(path.join(enc, 'db.json'), 'utf8')))).toBe(true);
  const prev = process.env.DATA_KEY;
  try {
    delete process.env.DATA_KEY;
    await expect(new StoreSource(enc, 'acme').load()).rejects.toThrow(/DATA_KEY/);
    process.env.DATA_KEY = keyEnv.DATA_KEY;
    expect((await new StoreSource(enc, 'acme').load()).map((l) => l.test.id)).toEqual(['secret-test']);
    // another tenant's scope cannot read it
    await expect(new StoreSource(enc, 'other').load()).rejects.toThrow(/scope/);
  } finally {
    if (prev === undefined) delete process.env.DATA_KEY; else process.env.DATA_KEY = prev;
  }
  await expect(new StoreSource(path.join(DIR, 'nothing-here')).load()).rejects.toThrow(/No studio database/);
});

test('server source loads tests from a running studio, with its token', async () => {
  const dataDir = path.join(DIR, 'server-src');
  const srv = await startServer({ port: 0, dataDir, token: 'tok-123', encryptAtRest: false, ai: null, rateLimit: false });
  try {
    srv.store.saveTest(tc('remote-test', [nav('http://a.test/')]));
    const url = `http://localhost:${srv.port}`;
    expect((await new ServerSource(url, 'tok-123').load()).map((l) => l.test.id)).toEqual(['remote-test']);
    await expect(new ServerSource(url).load()).rejects.toThrow(/token/);
    const r = await cli(['run', '--server', url, '--list'], { STUDIO_TOKEN: 'tok-123' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('remote-test');
  } finally {
    await srv.close();
  }
});

test('runs the example tests: exit 0, JUnit + HTML + JSON reports, secrets masked', async () => {
  const reportDir = path.join(DIR, 'report-ok');
  const r = await cli(['run', 'examples/healwright-tests', '--base-url', origin, '--workers', '2', '--report-dir', reportDir], { TEST_PASSWORD: 's3cret!' });
  expect(r.code, r.out + r.err).toBe(0);
  expect(r.out).toContain('2 passed, 0 failed');
  const junit = readFileSync(path.join(reportDir, 'junit.xml'), 'utf8');
  expect(junit).toMatch(/<testsuites name="healwright" tests="2" failures="0"/);
  expect(junit).toContain('classname="healwright.demo" name="Sign in and see the dashboard"');
  const results = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8')) as RunReport;
  expect(results).toMatchObject({ tool: 'healwright', tenant: 'default', totals: { total: 2, passed: 2, failed: 0 }, options: { baseUrl: origin } });
  const all = readFileSync(path.join(reportDir, 'results.json'), 'utf8') + junit + readFileSync(path.join(reportDir, 'index.html'), 'utf8');
  expect(all).not.toContain('s3cret!');
  expect(all).toContain(`${origin}/fixtures/login.html`); // ran against the base URL
});

test('a failing test exits 1 with the failing step, screenshot and annotations', async () => {
  const reportDir = path.join(DIR, 'report-fail');
  const gh = path.join(DIR, 'gh');
  mkdirSync(gh, { recursive: true });
  const env = { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: path.join(gh, 'summary.md'), GITHUB_OUTPUT: path.join(gh, 'output'), GITHUB_SHA: 'abc123', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_REF: 'refs/pull/7/merge', GITHUB_HEAD_REF: 'feature' };
  for (const f of ['summary.md', 'output']) writeFileSync(path.join(gh, f), '');
  // No TEST_PASSWORD: the sign-in test cannot log in.
  const r = await cli(['run', 'examples/healwright-tests', '--base-url', origin, '--report-dir', reportDir, '--step-timeout', '3'], env);
  expect(r.code).toBe(1);
  expect(r.err).toContain('TEST_PASSWORD');
  expect(r.out).toMatch(/::error file=examples\/healwright-tests\/sign-in-and-see-the-dashboard\.json,title=healwright%3A Sign in and see the dashboard::Step 3: Secret TEST_PASSWORD/);
  const junit = readFileSync(path.join(reportDir, 'junit.xml'), 'utf8');
  expect(junit).toContain('<failure message="Step 3: Secret TEST_PASSWORD is not available');
  expect(junit).toContain('<property name="commit" value="abc123"/>');
  const res = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8')) as RunReport;
  expect(res.ci).toMatchObject({ provider: 'github-actions', commit: 'abc123', branch: 'feature', pullRequest: '7', runUrl: 'https://github.com/o/r/actions/runs/9' });
  const failed = res.tests.find((t) => t.outcome === 'failed')!;
  expect(failed.failedStep).toBe(2);
  const shot = failed.attempts[0].steps[2].screenshot!;
  expect(existsSync(path.join(reportDir, 'artifacts', shot))).toBe(true);
  expect(readFileSync(path.join(reportDir, 'index.html'), 'utf8')).toContain(`src="artifacts/${shot}"`);
  expect(readFileSync(path.join(gh, 'output'), 'utf8')).toContain('failed=1');
  expect(readFileSync(path.join(gh, 'summary.md'), 'utf8')).toContain('1 passed, 1 failed');
});

test('a test that passes on a re-run is flaky: exit 0, or 1 with --fail-on-flaky', async () => {
  let hits = 0;
  const flaky: HttpServer = createServer((req, res) => {
    hits++;
    res.setHeader('content-type', 'text/html');
    res.end(`<title>${hits % 2 === 1 ? 'Broken' : 'Ready'}</title><h1>hi</h1>`);
  });
  await new Promise<void>((r) => flaky.listen(0, '127.0.0.1', r));
  const port = (flaky.address() as { port: number }).port;
  try {
    const file = writeJson(path.join(DIR, 'flaky/flaky.json'), tc('flaky', [nav(`http://127.0.0.1:${port}/`), titleIs('Ready')]));
    const a = await cli(['run', file, '--retries', '1', '--retry-on', 'any', '--step-timeout', '1', '--report-dir', path.join(DIR, 'report-flaky')]);
    expect(a.code, a.out).toBe(0);
    expect(a.out).toContain('FLAKY flaky');
    const junit = readFileSync(path.join(DIR, 'report-flaky/junit.xml'), 'utf8');
    expect(junit).toContain('<property name="flaky" value="true"/>');
    expect(junit).toContain('--- attempt 1 (failed) ---');
    const b = await cli(['run', file, '--retries', '1', '--retry-on', 'any', '--step-timeout', '1', '--fail-on-flaky', '--report-dir', path.join(DIR, 'report-flaky2')]);
    expect(b.code).toBe(1);
    const c = await cli(['run', file, '--retries', '0', '--step-timeout', '1', '--report-dir', path.join(DIR, 'report-flaky3')]);
    expect(c.code).toBe(1);
  } finally {
    flaky.close();
  }
});

test('configuration errors exit 2 before running anything', async () => {
  expect((await cli([])).code).toBe(2);
  expect((await cli(['frobnicate'])).code).toBe(2);
  expect((await cli(['run'])).err).toMatch(/where the tests are/);
  expect((await cli(['run', 'examples/healwright-tests', '--data-dir', 'x'])).code).toBe(2);
  expect((await cli(['run', 'examples/healwright-tests', '--bogus'])).code).toBe(2);
  expect((await cli(['run', 'examples/healwright-tests', '--workers', 'zero'])).code).toBe(2);
  expect((await cli(['run', 'examples/healwright-tests', '--ai-healing', 'yolo'])).code).toBe(2);
  expect((await cli(['run', 'examples/healwright-tests', '--base-url', 'file:///etc'])).code).toBe(2);
  expect((await cli(['run', 'no/such/folder'])).code).toBe(2);
  const none = await cli(['run', 'examples/healwright-tests', '--grep', 'nothing-matches-this']);
  expect(none.code).toBe(2);
  expect((await cli(['run', 'examples/healwright-tests', '--grep', 'nothing-matches-this', '--allow-no-tests'])).code).toBe(0);
  const list = await cli(['run', 'examples/healwright-tests', '--list', '--project', 'demo']);
  expect(list.code).toBe(0);
  expect(list.out).toContain('2 test(s)');
  expect((await cli(['--help'])).out).toContain('Exit codes');
});

test('export writes portable JSON that the runner can run', async () => {
  const dataDir = path.join(DIR, 'export-src');
  const s = new JsonFileStore(dataDir, { keys: null });
  const t = tc('exp', [nav(`${ctx.base}/index.html`), titleIs('healwright demo')], { name: 'Home page / smoke' });
  (t.actions[0].metadata as { screenshot?: string }).screenshot = 'rec-1.jpg';
  s.saveTest(t);
  s.saveTest(tc('exp2', [], { name: 'Home page / smoke' }));
  s.flushNow();
  const out = path.join(DIR, 'exported');
  const r = await cli(['export', '--data-dir', dataDir, '--out', out]);
  expect(r.code, r.err).toBe(0);
  const files = ['home-page-smoke.json', 'home-page-smoke-2.json'].map((f) => path.join(out, f));
  for (const f of files) expect(existsSync(f)).toBe(true);
  expect(readFileSync(files[0], 'utf8') + readFileSync(files[1], 'utf8')).not.toContain('rec-1.jpg');
  expect((await cli(['export', '--data-dir', dataDir])).code).toBe(2);
});

test('AI healing in CI: suggest reports the fix; auto + --update-tests writes only safe fixes back', async () => {
  // Record a real sign-in on v=1, then point it at v=3 where the button was renamed.
  const s = await record(ctx.dataDir, async (page, s) => {
    await s.navigate(`${ctx.base}/dynamic.html?v=1`);
    await page.getByLabel('Work email').click(); await page.keyboard.type('ai@example.com');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await settle(s);
    await pickAssert(s, page.locator('#msg'), { kind: 'hasText', expected: 'Hello ai@example.com' });
  });
  const t = toTest('ci-heal', s.actions);
  t.actions[2].target!.selectors = [
    { strategy: 'role', value: 'button', options: { name: 'Sign in' }, score: 90 },
    { strategy: 'text', value: 'Sign in', options: { exact: true }, score: 70 },
  ];
  (t.actions[0] as Extract<Action, { type: 'navigate' }>).url = `${ctx.base}/dynamic.html?v=3`;
  const pickButton = (confidence: number) => new FakeAi((req) => {
    const btn = req.elements.find((e) => e.tag === 'button' && e.visible);
    return { elementIndex: btn ? btn.index : -1, confidence, reasoning: 'Same submit button; label changed.' };
  });

  // Without AI the run fails.
  const file = writeJson(path.join(DIR, 'heal/signin.json'), t);
  expect((await cli(['run', file, '--step-timeout', '2', '--report-dir', path.join(DIR, 'report-heal0')])).code).toBe(1);

  // suggest: the run is healed and passes, the fix is reported, the file is untouched.
  const before = readFileSync(file, 'utf8');
  const a = await cli(['run', file, '--step-timeout', '2', '--ai-healing', 'suggest', '--report-dir', path.join(DIR, 'report-heal1')], {}, pickButton(0.95));
  expect(a.code, a.out + a.err).toBe(0);
  const r1 = JSON.parse(readFileSync(path.join(DIR, 'report-heal1/results.json'), 'utf8')) as RunReport;
  expect(r1.totals.healedSteps).toBe(1);
  expect(r1.tests[0].healProposals[0]).toMatchObject({ source: 'ai', status: 'pending', stepIndex: 2 });
  expect(readFileSync(file, 'utf8')).toBe(before);

  // auto but low confidence: passes, held for review, file untouched.
  const b = await cli(['run', file, '--step-timeout', '2', '--ai-healing', 'auto', '--update-tests', '--report-dir', path.join(DIR, 'report-heal2')], {}, pickButton(0.75));
  expect(b.code).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(before);
  const r2 = JSON.parse(readFileSync(path.join(DIR, 'report-heal2/results.json'), 'utf8')) as RunReport;
  expect(r2.tests[0].healProposals[0].heldForReview).toMatch(/confidence/);

  // auto with a confident, unflagged fix: written back; the next run passes with no AI at all.
  const c = await cli(['run', file, '--step-timeout', '2', '--ai-healing', 'auto', '--update-tests', '--report-dir', path.join(DIR, 'report-heal3')], {}, pickButton(0.95));
  expect(c.code).toBe(0);
  const updated = JSON.parse(readFileSync(file, 'utf8')) as TestCase;
  expect(updated.actions[2].target!.selectors[0]).not.toMatchObject({ strategy: 'role', options: { name: 'Sign in' } });
  expect(updated.actions[0]).toMatchObject({ url: `${ctx.base}/dynamic.html?v=3` });
  const d = await cli(['run', file, '--step-timeout', '2', '--report-dir', path.join(DIR, 'report-heal4')]);
  expect(d.code, d.out).toBe(0);
});

test('reports escape hostile test names; CI providers are detected', () => {
  const evil = '<script>alert(1)</script> & "quotes" | \u0001';
  const report: RunReport = {
    tool: 'healwright', version: 1, tenant: 't<1>', startedAt: 0, finishedAt: 1000, ci: { provider: 'jenkins', runUrl: 'javascript:alert(1)' },
    options: { workers: 1, retries: 0, aiHealing: 'off', failOnFlaky: false },
    totals: { total: 1, passed: 0, failed: 1, flaky: 0, skipped: 0, healedSteps: 0 },
    tests: [{ testId: 'x', name: evil, projectId: 'p|q', source: 'a.json', outcome: 'failed', durationMs: 5, stepNames: [evil], attempts: [], error: evil, healedSteps: 0, healProposals: [] }],
  };
  const html = htmlReport(report);
  expect(html).not.toContain('<script>alert');
  expect(html).not.toContain('javascript:alert');
  const xml = junitXml(report);
  expect(xml).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot; | ');
  expect(xml).not.toContain('\u0001');
  const md = markdownSummary(report);
  expect(md).toContain('0 passed, 1 failed');
  expect(md).toContain('"quotes" \\| '); // a | in a name cannot break the table
  expect(exitCodeFor(report)).toBe(1);
  const lines: string[] = [];
  publishToGitHub(report, { dir: 'd', junit: 'j', html: 'h', json: 'r' }, {}, (s) => lines.push(s));
  expect(lines).toEqual([]); // no-op outside GitHub Actions

  expect(detectCi({ JENKINS_URL: 'http://j', GIT_COMMIT: 'c1', BRANCH_NAME: 'b', BUILD_URL: 'http://j/1', CHANGE_ID: '4' })).toMatchObject({ provider: 'jenkins', commit: 'c1', branch: 'b', runUrl: 'http://j/1', pullRequest: '4' });
  expect(detectCi({ GITLAB_CI: 'true', CI_COMMIT_SHA: 'c2', CI_COMMIT_REF_NAME: 'main' })).toMatchObject({ provider: 'gitlab', commit: 'c2', branch: 'main' });
  expect(detectCi({ CI: 'true' }).provider).toBe('ci');
  expect(detectCi({}).provider).toBe('local');
});
