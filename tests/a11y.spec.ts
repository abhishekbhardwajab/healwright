/**
 * Accessibility scanning during replay: axe-core WCAG 2.2 AA checks per page,
 * healwright's keyboard check on elements the test operates, the fail gate,
 * secret masking, and the WCAG knowledge base.
 */
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { bootServer, replay, TMP } from './helpers.js';
import type { Action, TestCase } from '../src/model/actions.js';
import { WCAG22_AA, criteriaFromTags, criterion, manualChecklist } from '../src/a11y/standards.js';
import { SecretVault } from '../src/recorder/secrets.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';

let ctx: Awaited<ReturnType<typeof bootServer>>;
test.beforeAll(async () => { ctx = await bootServer('a11y'); });
test.afterAll(async () => { await ctx.server.close(); });

const css = (value: string) => ({ tagName: 'DIV', selectors: [{ strategy: 'css' as const, value, score: 50 }] });
const nav = (url: string, id = 'n1'): Action => ({ id, type: 'navigate', url, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } } as Action);
const click = (sel: string, id: string): Action => ({ id, type: 'click', target: css(sel), timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
const tc = (actions: Action[]): TestCase => ({ id: 't-a11y', name: 'a11y', projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {}, actions });

const flow = () => tc([nav(`${ctx.base}/a11y.html`), click('#buy', 'c1'), click('a[href="a11y-clean.html"]', 'c2')]);

test('knowledge base covers all 55 WCAG 2.2 A/AA criteria and maps axe tags', () => {
  expect(WCAG22_AA).toHaveLength(55);
  expect(new Set(WCAG22_AA.map((c) => c.id)).size).toBe(55);
  expect(WCAG22_AA.filter((c) => c.new22).map((c) => c.id).sort()).toEqual(['2.4.11', '2.5.7', '2.5.8', '3.2.6', '3.3.7', '3.3.8']);
  expect(criterion('4.1.1')).toBeUndefined(); // obsolete in 2.2
  expect(criteriaFromTags(['wcag2aa', 'wcag143', 'wcag1412', 'cat.color'])).toEqual(['1.4.3', '1.4.12']);
  expect(manualChecklist().length).toBeGreaterThan(20);
  for (const c of WCAG22_AA) expect(c.summary && c.fix && c.affects).toBeTruthy();
});

test('replay scans each page once and groups WCAG 2.2 AA violations by rule', async () => {
  const e = await replay(ctx.dataDir, flow(), undefined, { accessibility: { mode: 'pages' } });
  expect(e.status).toBe('passed'); // report-only by default
  const r = e.accessibility!;
  expect(r.standardLabel).toBe('WCAG 2.2 AA');
  expect(r.engine).toMatch(/^axe-core 4\./);
  expect(r.scans.map((s) => path.basename(new URL(s.url).pathname))).toEqual(['a11y.html', 'a11y-clean.html']);
  expect(r.scans.every((s) => !s.error)).toBe(true);
  const ids = r.violations.map((v) => v.id);
  for (const id of ['image-alt', 'button-name', 'color-contrast', 'label', 'html-has-lang', 'hw-keyboard-operable']) expect(ids).toContain(id);
  // the clean page adds nothing
  expect(r.violations.flatMap((v) => v.nodes).every((n) => n.url.endsWith('a11y.html'))).toBe(true);
  const kb = r.violations.find((v) => v.id === 'hw-keyboard-operable')!;
  expect(kb.wcag).toEqual(['2.1.1']);
  expect(kb.engine).toBe('healwright');
  expect(kb.nodes[0].target).toContain('#buy');
  expect(r.violations.find((v) => v.id === 'color-contrast')!.wcag).toEqual(['1.4.3']);
  // sorted by impact, totals add up
  expect(r.totals.nodes).toBe(r.violations.reduce((n, v) => n + v.nodeCount, 0));
  expect(r.totals.critical + r.totals.serious + r.totals.moderate + r.totals.minor).toBe(r.totals.nodes);
  // findings attributed to steps
  expect(e.steps[0].a11yFindings).toBeGreaterThan(0);
  expect(e.steps[1].a11yFindings).toBe(1); // the div button
  expect(e.steps[2].a11yFindings ?? 0).toBe(0);
  expect(e.logs.some((l) => /Accessibility \(WCAG 2.2 AA\): \d+ rules/.test(l.message))).toBe(true);
});

test('no scanning unless asked, and ignored rules stay out', async () => {
  const off = await replay(ctx.dataDir, flow());
  expect(off.accessibility).toBeUndefined();
  const e = await replay(ctx.dataDir, flow(), undefined, { accessibility: { ignoreRules: ['color-contrast', 'hw-keyboard-operable'] } });
  const ids = e.accessibility!.violations.map((v) => v.id);
  expect(ids).not.toContain('color-contrast');
  expect(ids).not.toContain('hw-keyboard-operable');
  expect(ids).toContain('image-alt');
});

test('failOn turns a passing run red only for violations at or above the impact', async () => {
  const strict = await replay(ctx.dataDir, flow(), undefined, { accessibility: { failOn: 'serious' } });
  expect(strict.status).toBe('failed');
  expect(strict.accessibility!.failed).toBe(true);
  expect(strict.logs.some((l) => l.level === 'error' && /Accessibility gate failed/.test(l.message))).toBe(true);
  // triage calls it an app defect, not a broken environment
  expect(strict.triage).toMatchObject({ category: 'product-bug', confidence: 'high', owner: 'developers' });
  expect(strict.triage!.headline).toMatch(/^Accessibility \(WCAG 2\.2 AA\): /);
  expect(strict.triage!.signature).toMatch(/^product-bug:a11y:/);
  const clean = await replay(ctx.dataDir, tc([nav(`${ctx.base}/a11y-clean.html`)]), undefined, { accessibility: { failOn: 'minor' } });
  expect(clean.accessibility!.totals.nodes).toBe(0);
  expect(clean.status).toBe('passed');
});

test('every-step mode rescans the same URL so in-page states are covered', async () => {
  const e = await replay(ctx.dataDir, tc([nav(`${ctx.base}/a11y.html`), click('#buy', 'c1')]), undefined, { accessibility: { mode: 'every-step' } });
  expect(e.accessibility!.scans).toHaveLength(2);
  // same elements seen twice are still one finding each
  const img = e.accessibility!.violations.find((v) => v.id === 'image-alt')!;
  expect(img.nodeCount).toBe(1);
});

test('dragging flows are flagged for a manual 2.5.7 check', async () => {
  const drag = { id: 'd1', type: 'dragTo', target: css('#t1'), destination: css('#done'), timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as unknown as Action;
  const e = await replay(ctx.dataDir, tc([nav(`${ctx.base}/dnd.html`), drag]), undefined, { accessibility: {}, continueOnFailure: true });
  expect(e.accessibility!.needsReview.find((x) => x.id === 'hw-dragging-alternative')?.wcag).toEqual(['2.5.7']);
});

test('recorded secrets never appear in accessibility snippets', async () => {
  const vault = new SecretVault();
  vault.set('COUPON', 'Free delivery');
  const engine = new ReplayEngine(flow(), { stepTimeoutMs: 5000, stepRetries: 0, accessibility: {} }, { artifactsDir: path.join(TMP, 'a11y-art'), vault });
  const e = await engine.run();
  const json = JSON.stringify(e.accessibility);
  expect(json).not.toContain('Free delivery');
  expect(json).toContain('••••');
});

// --- CI runner, reports, history, dashboard -------------------------------------------------
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { main } from '../src/cli/main.js';
import { ROOT } from './helpers.js';
import type { RunReport } from '../src/ci/types.js';
import { a11yRecord, runsFromReport, runFromExecution } from '../src/insights/history.js';
import { computeInsights } from '../src/insights/analytics.js';
import { startServer } from '../src/server/index.js';
import { FakeAi } from './fake-ai.js';
import { adviseReport, adviceRequest } from '../src/a11y/advice.js';
import type { RunRecord } from '../src/insights/types.js';

const CI_DIR = path.join(TMP, 'a11y-ci');
async function cli(args: string[], env: NodeJS.ProcessEnv = {}, ai?: FakeAi | null) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env }, ai });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
function writeTests() {
  rmSync(CI_DIR, { recursive: true, force: true });
  mkdirSync(path.join(CI_DIR, 'tests'), { recursive: true });
  writeFileSync(path.join(CI_DIR, 'tests', 'checkout.json'), JSON.stringify({ ...flow(), id: 'checkout', name: 'Checkout' }));
  writeFileSync(path.join(CI_DIR, 'tests', 'clean.json'), JSON.stringify({ ...tc([nav(`${ctx.base}/a11y-clean.html`)]), id: 'clean', name: 'Clean page' }));
  return path.join(CI_DIR, 'tests');
}

test('CLI --a11y: report-only by default, results.json + HTML + JUnit + summary carry the findings', async () => {
  const dir = writeTests();
  const reportDir = path.join(CI_DIR, 'report');
  const r = await cli(['run', dir, '--a11y', '--report-dir', reportDir, '--retries', '2']);
  expect(r.code, r.out + r.err).toBe(0);
  expect(r.out).toMatch(/Accessibility \(WCAG 2\.2 AA\): \d+ rules, \d+ elements .* on 2 page\(s\)/);
  expect(r.out).toMatch(/PASS Checkout .*a11y: /);
  const rep = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8')) as RunReport;
  expect(rep.options.accessibility).toEqual({ mode: 'pages', standard: 'wcag22aa' });
  expect(rep.accessibility).toMatchObject({ standardLabel: 'WCAG 2.2 AA', testsScanned: 2, testsWithViolations: 1, pagesScanned: 2 });
  expect(rep.accessibility!.rules.map((x) => x.id)).toContain('hw-keyboard-operable');
  const checkout = rep.tests.find((t) => t.testId === 'checkout')!;
  expect(checkout.accessibility!.violations.length).toBeGreaterThan(3);
  expect(rep.tests.find((t) => t.testId === 'clean')!.accessibility!.totals.nodes).toBe(0);
  const html = readFileSync(path.join(reportDir, 'index.html'), 'utf8');
  expect(html).toContain('Accessibility: WCAG 2.2 AA');
  expect(html).toContain('WCAG 1.4.3 Contrast (Minimum) (AA)');
  expect(html).not.toContain('<img src="data:image/gif'); // failing HTML is escaped, not rendered
  const junit = readFileSync(path.join(reportDir, 'junit.xml'), 'utf8');
  expect(junit).toMatch(/<property name="a11yViolations" value="[1-9]\d*"\/>/);
});

test('CLI --a11y-fail-on fails the test without retrying it, and bad flags are configuration errors', async () => {
  const dir = writeTests();
  const env = { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: path.join(CI_DIR, 'gh-out'), GITHUB_STEP_SUMMARY: path.join(CI_DIR, 'gh-sum') };
  const r = await cli(['run', dir, '--a11y', '--a11y-fail-on', 'serious', '--retries', '2', '--report-dir', path.join(CI_DIR, 'r2')], env);
  expect(r.code).toBe(1);
  const rep = JSON.parse(readFileSync(path.join(CI_DIR, 'r2', 'results.json'), 'utf8')) as RunReport;
  const checkout = rep.tests.find((t) => t.testId === 'checkout')!;
  expect(checkout.outcome).toBe('failed');
  expect(checkout.attempts).toHaveLength(1); // deterministic: no retry
  expect(checkout.error).toMatch(/^Accessibility: \d+ rule\(s\) at or above "serious" impact/);
  expect(rep.tests.find((t) => t.testId === 'clean')!.outcome).toBe('passed');
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toMatch(/a11y-violations=[1-9]/);
  expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain('**Accessibility (WCAG 2.2 AA)**');
  // ignoring the rules that are serious or worse makes it pass again
  const ign = await cli(['run', dir, '--a11y', '--a11y-fail-on', 'critical', '--a11y-ignore', 'image-alt,button-name', '--a11y-ignore', 'label', '--report-dir', path.join(CI_DIR, 'r3')]);
  const rep3 = JSON.parse(readFileSync(path.join(CI_DIR, 'r3', 'results.json'), 'utf8')) as RunReport;
  expect(rep3.accessibility!.rules.filter((x) => x.impact === 'critical')).toEqual([]);
  expect(ign.code, ign.out).toBe(0);

  expect((await cli(['run', dir, '--a11y-fail-on', 'serious'])).err).toMatch(/needs --a11y/);
  expect((await cli(['run', dir, '--a11y', '--a11y-fail-on', 'bad'])).code).toBe(2);
  expect((await cli(['run', dir, '--a11y-mode', 'sometimes'])).code).toBe(2);
  expect((await cli(['run', dir, '--a11y', '--a11y-standard', 'wcag3'])).code).toBe(2);
  expect((await cli(['run', dir, '--a11y-explain', '2'])).err).toMatch(/needs --a11y/);
});

test('CLI --a11y-explain asks the model about the top violations only', async () => {
  const dir = writeTests();
  const ai = new FakeAi();
  const r = await cli(['run', path.join(dir, 'checkout.json'), '--a11y', '--a11y-explain', '2', '--report-dir', path.join(CI_DIR, 'r4')], {}, ai);
  expect(r.code, r.err).toBe(0);
  expect(ai.a11yRequests).toHaveLength(2);
  const rep = JSON.parse(readFileSync(path.join(CI_DIR, 'r4', 'results.json'), 'utf8')) as RunReport;
  const advised = rep.tests[0].accessibility!.violations.filter((v) => v.ai);
  expect(advised).toHaveLength(2);
  expect(advised[0].ai).toMatchObject({ model: 'fake-model', fixSteps: ['Add an accessible name'] });
  expect(readFileSync(path.join(CI_DIR, 'r4', 'index.html'), 'utf8')).toContain('AI (fake-model)');
  // without a model it warns and carries on
  const none = await cli(['run', path.join(dir, 'clean.json'), '--a11y', '--a11y-explain', '1', '--report-dir', path.join(CI_DIR, 'r5')], {}, null);
  expect(none.code).toBe(0);
  expect(none.err).toMatch(/--a11y-explain needs ANTHROPIC_API_KEY/);
});

test('AI advice request is bounded and carries WCAG context; model errors do not break the report', async () => {
  const e = await replay(ctx.dataDir, flow(), undefined, { accessibility: {} });
  const v = e.accessibility!.violations.find((x) => x.id === 'color-contrast')!;
  const req = adviceRequest(v);
  expect(req.elements.length).toBeLessThanOrEqual(3);
  expect(req.wcag[0]).toMatchObject({ id: '1.4.3', name: 'Contrast (Minimum)', level: 'AA' });
  // a model that throws does not break the run report
  const ai = new FakeAi();
  ai.onA11y = () => { throw new Error('rate limited'); };
  const out = await adviseReport(ai, e.accessibility!, 2);
  expect(out).toMatchObject({ advised: 0 });
  expect(out.errors[0]).toMatch(/rate limited/);
});

test('history keeps a compact, validated a11y summary; insights roll it up per test', async () => {
  const e = await replay(ctx.dataDir, flow(), undefined, { accessibility: {} });
  const rec = runFromExecution(e, { id: 't-a11y', name: 'a11y', projectId: 'default', actions: flow().actions })!;
  expect(rec.a11y!.standard).toBe('WCAG 2.2 AA');
  expect(rec.a11y!.totals.nodes).toBe(e.accessibility!.totals.nodes);
  expect(JSON.stringify(rec.a11y)).not.toMatch(/data:image|<img|<button/); // no HTML snippets in history

  // hostile upload values are clamped or dropped
  const bad = a11yRecord({ standardLabel: 'x'.repeat(500), scans: [], failed: 'yes', violations: [
    { id: 'r1', impact: 'apocalyptic', help: 'h', wcag: ['1.4.3', '<script>', 7], nodeCount: 1e12 },
    { id: 42 }, null,
  ] })!;
  expect(bad.rules).toHaveLength(1);
  expect(bad.rules[0]).toMatchObject({ impact: 'moderate', wcag: ['1.4.3'], nodes: 100_000 });
  expect(bad.failed).toBeUndefined();
  expect(bad.standard.length).toBeLessThanOrEqual(60);
  expect(a11yRecord({ nope: 1 })).toBeUndefined();

  const DAY = 86_400_000, now = Date.now();
  const mk = (testId: string, at: number, nodes: number, impact: 'serious' | 'minor' = 'serious'): RunRecord => ({
    id: `${testId}-${at}`, workspaceId: 'w', testId, testName: testId, source: 'ci', outcome: 'passed', startedAt: at, finishedAt: at + 1, durationMs: 1, attempts: 1, steps: [], heals: [],
    a11y: { standard: 'WCAG 2.2 AA', pages: 1, totals: { rules: 1, nodes, critical: 0, serious: impact === 'serious' ? nodes : 0, moderate: 0, minor: impact === 'minor' ? nodes : 0 }, rules: [{ id: 'color-contrast', impact, help: 'Contrast', wcag: ['1.4.3'], nodes }] },
  });
  const runs = [mk('a', now - 5 * DAY, 10), mk('a', now - 2 * DAY, 4), mk('a', now - DAY, 4), mk('b', now - DAY, 3, 'minor'), { ...mk('c', now - DAY, 0), a11y: undefined }];
  const i = computeInsights(runs, [], { days: 7, now, minutesPerHeal: 15 }).accessibility!;
  expect(i).toMatchObject({ scannedRuns: 4, testsScanned: 2, current: { nodes: 7, serious: 4, minor: 3, rules: 1 }, delta: -6 });
  expect(i.topRules[0]).toMatchObject({ id: 'color-contrast', impact: 'serious', nodes: 7, tests: 2 });
  expect(i.byCriterion[0]).toMatchObject({ id: '1.4.3', name: 'Contrast (Minimum)', principle: 'Perceivable', nodes: 7 });
  expect(i.tests[0]).toMatchObject({ testId: 'a', delta: -6 });
  expect(i.trend.at(-1)!.issues).toBe(7);
  expect(i.trend[0].issues).toBeNull();
  expect(computeInsights([{ ...mk('c', now, 0), a11y: undefined }], [], { days: 7, now, minutesPerHeal: 15 }).accessibility).toBeUndefined();

  // uploaded results.json → history
  const rep = JSON.parse(readFileSync(path.join(CI_DIR, 'r4', 'results.json'), 'utf8')) as RunReport;
  const { runs: up } = runsFromReport(rep, 'default', 'u', 'default');
  expect(up[0].a11y!.rules.length).toBeGreaterThan(3);
});

test('studio: run with accessibility, see it in history and insights, ask the AI to explain a violation', async () => {
  const ai = new FakeAi();
  const dataDir = path.join(TMP, 'a11y-studio');
  rmSync(dataDir, { recursive: true, force: true });
  const srv = await startServer({ port: 0, dataDir, ai, rateLimit: false });
  try {
    const base = `http://localhost:${srv.port}`;
    const json = async (m: string, u: string, b?: unknown) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
    const t = (await json('POST', '/api/tests', { ...flow(), id: undefined, projectId: 'default', actions: flow().actions.map((a) => ({ ...a, url: (a as { url?: string }).url?.replace(new URL(ctx.base).origin, base) })) })).json;
    const { executionId } = (await json('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 5000, stepRetries: 0, accessibility: { mode: 'pages', failOn: 'nonsense', ignoreRules: 'not-a-list' } } })).json;
    let e: any;
    for (let i = 0; i < 100; i++) {
      if ((await json('GET', `/api/tests/${t.id}/runs`)).json.length) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    e = (await json('GET', `/api/executions/${executionId}`)).json;
    expect(e.status).toBe('passed'); // unknown failOn is ignored, not treated as "minor"
    expect(e.accessibility.violations.length).toBeGreaterThan(3);
    const ins = (await json('GET', '/api/workspaces/default/insights')).json;
    expect(ins.accessibility.testsScanned).toBe(1);
    expect(ins.accessibility.current.nodes).toBe(e.accessibility.totals.nodes);

    const v = await json('POST', `/api/executions/${executionId}/a11y/image-alt/explain`);
    expect(v.status).toBe(200);
    expect(v.json.ai).toMatchObject({ model: 'fake-model', codeExample: '<img src="x.gif" alt="Order summary">' });
    expect(ai.a11yRequests[0].rule.id).toBe('image-alt');
    // cached on the execution: a second ask does not call the model again
    await json('POST', `/api/executions/${executionId}/a11y/image-alt/explain`);
    expect(ai.a11yRequests).toHaveLength(1);
    expect((await json('GET', `/api/executions/${executionId}`)).json.accessibility.violations.find((x: any) => x.id === 'image-alt').ai).toBeTruthy();
    expect((await json('POST', `/api/executions/${executionId}/a11y/no-such-rule/explain`)).status).toBe(404);
  } finally {
    await srv.close();
  }
});
