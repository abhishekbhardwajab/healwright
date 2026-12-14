/**
 * Visual snapshot steps: pixel comparison, the pluggable baseline store, the
 * replay engine (new baseline, match, change, masks, missing baselines), the AI
 * noise check, studio approval over the API, codegen, the CLI (export with
 * baselines, --update-snapshots), run history, alerts and the results UI.
 */
import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { bootServer, ROOT, TMP } from './helpers.js';
import { FakeAi } from './fake-ai.js';
import { comparePng, changedRegions } from '../src/visual/compare.js';
import { FileSnapshotStore, pngSize } from '../src/visual/store.js';
import { ReplayEngine, type SnapshotDeps } from '../src/replay/ReplayEngine.js';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { runFromExecution } from '../src/insights/history.js';
import { computeInsights } from '../src/insights/analytics.js';
import { AlertService } from '../src/integrations/alerts.js';
import { bodyLines, testLine } from '../src/integrations/format.js';
import { main } from '../src/cli/main.js';
import type { Action, ElementTarget, Execution, TestCase } from '../src/model/actions.js';
import type { VisualReviewRequest } from '../src/ai/types.js';

const DIR = path.join(TMP, 'visual');
let ctx: Awaited<ReturnType<typeof bootServer>>;
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  ctx = await bootServer('visual');
});
test.afterAll(async () => { await ctx.server.close(); });

const png = (w: number, h: number, paint: (x: number, y: number) => [number, number, number] = () => [255, 255, 255]) => {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; const [r, g, b] = paint(x, y); p.data[i] = r; p.data[i + 1] = g; p.data[i + 2] = b; p.data[i + 3] = 255; }
  return PNG.sync.write(p);
};
const css = (value: string): ElementTarget => ({ tagName: 'input', selectors: [{ strategy: 'css', value, score: 50 }] });
const meta = { url: '' };

/** Registration form, optionally with a name typed in, then a visual snapshot. Same ids every time, so runs share baselines. */
function formTest(base: string, o: { typed?: string; page?: string; snapshot?: Partial<Extract<Action, { type: 'snapshot' }>> } = {}): TestCase {
  return {
    id: 'visual-form', name: 'Visual form', projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {},
    actions: [
      { id: 'n', type: 'navigate', url: `${base}/${o.page ?? 'form.html'}`, timestamp: 0, pageAlias: 'page', metadata: meta },
      { id: 'f', type: 'fill', target: css('#name'), value: o.typed ?? '', disabled: !o.typed, timestamp: 0, pageAlias: 'page', metadata: meta },
      { id: 'snap', type: 'snapshot', timestamp: 0, pageAlias: 'page', metadata: meta, ...o.snapshot },
    ] as Action[],
  };
}

async function replay(t: TestCase, snapshots: SnapshotDeps | undefined, opts: { ai?: FakeAi; aiHealing?: 'off' | 'suggest' | 'auto' } = {}) {
  return new ReplayEngine(t, { stepRetries: 0, screenshots: 'off', aiHealing: opts.aiHealing }, { artifactsDir: path.join(DIR, 'artifacts'), snapshots, ai: opts.ai }).run();
}

test('pixel comparison: identical, changed and resized images, and changed regions', () => {
  const white = png(100, 50);
  const dot = png(100, 50, (x, y) => (x >= 10 && x < 20 && y >= 10 && y < 20 ? [255, 0, 0] : [255, 255, 255]));
  expect(comparePng(white, white).diffPixels).toBe(0);
  const r = comparePng(white, dot);
  expect(r.diffPixels).toBe(100);
  expect(r.ratio).toBeCloseTo(100 / 5000, 5);
  expect(pngSize(r.diffPng)).toEqual({ width: 100, height: 50 });
  const regions = changedRegions(r.diffPng, 16);
  expect(regions.length).toBe(1);
  expect(regions[0].x).toBeLessThanOrEqual(10);
  expect(regions[0].x + regions[0].width).toBeGreaterThanOrEqual(20);
  const resized = comparePng(white, png(100, 60));
  expect(resized).toMatchObject({ sizeChanged: true, ratio: 1 });
});

test('baseline store: per tenant, test, step and browser; copy, delete and safe paths', async () => {
  const store = new FileSnapshotStore(path.join(DIR, 'store'));
  const k = { tenant: 'acme', testId: 't1', actionId: 's1', browser: 'chromium' };
  expect(await store.get(k)).toBeUndefined();
  const img = png(4, 4);
  const m = await store.put(k, img, { by: 'u1', fromExecution: 'e1' });
  expect(m).toMatchObject({ width: 4, height: 4, updatedBy: 'u1', fromExecution: 'e1' });
  expect((await store.get(k))!.equals(img)).toBe(true);
  expect(await store.get({ ...k, browser: 'webkit' })).toBeUndefined();
  expect(await store.get({ ...k, tenant: 'other' })).toBeUndefined();
  expect(await store.copyTest('acme', 't1', 't2')).toBe(1);
  expect(await store.get({ ...k, testId: 't2' })).toBeDefined();
  // Ids cannot climb out of the store's folder.
  await store.put({ ...k, testId: '../../escape' }, img);
  expect(existsSync(path.join(DIR, 'escape'))).toBe(false);
  await store.deleteTest('acme', 't1');
  expect(await store.get(k)).toBeUndefined();
  await expect(store.put(k, Buffer.from('not a png'))).rejects.toThrow(/Not a PNG/);
});

test('replay: the first run saves the baseline, then matches, then reports a change with images', async () => {
  const snapshots: SnapshotDeps = { store: new FileSnapshotStore(path.join(DIR, 'engine')), tenant: 'default', missing: 'save' };
  const first = await replay(formTest(ctx.base), snapshots);
  expect(first.status).toBe('passed');
  expect(first.steps[2].visual).toMatchObject({ status: 'new', browser: 'chromium' });
  const again = await replay(formTest(ctx.base), snapshots);
  expect(again.status).toBe('passed');
  expect(again.steps[2].visual).toMatchObject({ status: 'match', diffPixels: 0 });

  const changed = await replay(formTest(ctx.base, { page: 'login.html' }), snapshots);
  expect(changed.status).toBe('failed');
  const v = changed.steps[2].visual!;
  expect(v.status).toBe('changed');
  expect(v.diffRatio).toBeGreaterThan(0.001);
  expect(changed.steps[2].error).toMatch(/Visual change: .*% of pixels differ \(limit 0\.10%\)/);
  for (const f of [v.actual, v.baseline, v.diff]) expect(existsSync(path.join(DIR, 'artifacts', f!))).toBe(true);
  expect(v.regions!.length).toBeGreaterThan(0);

  // Without a store the step explains what is missing; with "fail" a missing baseline fails.
  expect((await replay(formTest(ctx.base), undefined)).steps[2].error).toMatch(/not set up/);
  const strict: SnapshotDeps = { store: new FileSnapshotStore(path.join(DIR, 'strict')), tenant: 'default', missing: 'fail' };
  const missing = await replay(formTest(ctx.base), strict);
  expect(missing.steps[2].visual?.status).toBe('missing');
  expect(missing.steps[2].error).toMatch(/No chromium baseline.*--update-snapshots/);
});

test('replay: masks hide dynamic areas, and element snapshots compare just the element', async () => {
  const snapshots: SnapshotDeps = { store: new FileSnapshotStore(path.join(DIR, 'masks')), tenant: 'default', missing: 'save' };
  const masked = { masks: [css('#name')] };
  expect((await replay(formTest(ctx.base, { snapshot: masked }), snapshots)).steps[2].visual?.status).toBe('new');
  // Typing into the masked field changes nothing that is compared.
  const typed = await replay(formTest(ctx.base, { typed: 'Ada Lovelace', snapshot: masked }), snapshots);
  expect(typed.steps[2].visual, `changed regions ${JSON.stringify(typed.steps[2].visual?.regions)}`).toMatchObject({ status: 'match', diffPixels: 0 });

  const el = { id: 'visual-el', snapshot: { target: { tagName: 'h1', selectors: [{ strategy: 'css' as const, value: 'h1', score: 50 }] } } };
  const t = { ...formTest(ctx.base, { snapshot: el.snapshot }), id: el.id };
  const one = await replay(t, snapshots);
  expect(one.steps[2].visual?.status).toBe('new');
  const shot = readFileSync(path.join(DIR, 'artifacts', one.steps[2].visual!.actual!));
  expect(pngSize(shot).height).toBeLessThan(100); // the heading, not the page
  // Typing elsewhere on the page does not touch the heading.
  expect((await replay({ ...formTest(ctx.base, { typed: 'x', snapshot: el.snapshot }), id: el.id }, snapshots)).steps[2].visual?.status).toBe('match');
});

test('AI review: suggest explains the change; auto passes confident small noise but never a big change', async () => {
  const snapshots: SnapshotDeps = { store: new FileSnapshotStore(path.join(DIR, 'ai')), tenant: 'default', missing: 'save' };
  const ai = new FakeAi();
  const seen: VisualReviewRequest[] = [];
  let answer = { verdict: 'noise' as 'noise' | 'change', confidence: 0.95, reasoning: 'Only the text cursor area differs', changes: [] as string[] };
  ai.reviewVisual = async (r) => { seen.push(r); return answer; };
  const strictSnap = { maxDiffRatio: 0 };
  await replay(formTest(ctx.base, { snapshot: strictSnap }), snapshots);
  // A few typed characters: a small difference over a zero limit.
  const suggest = await replay(formTest(ctx.base, { typed: 'ab', snapshot: strictSnap }), snapshots, { ai, aiHealing: 'suggest' });
  expect(suggest.status).toBe('failed');
  expect(suggest.steps[2].visual?.ai).toMatchObject({ verdict: 'noise', model: 'fake-model' });
  expect(suggest.steps[2].error).toMatch(/AI review: probably noise \(95%\)/);
  expect(seen[0].images.baseline.length).toBeGreaterThan(100);
  expect(seen[0].regions.length).toBeGreaterThan(0);

  const auto = await replay(formTest(ctx.base, { typed: 'ab', snapshot: strictSnap }), snapshots, { ai, aiHealing: 'auto' });
  expect(auto.status, `${auto.steps[2].error} regions ${JSON.stringify(auto.steps[2].visual?.regions)}`).toBe('passed');
  expect(auto.steps[2].visual).toMatchObject({ status: 'changed', passedAsNoise: true });

  // A different page is far over the noise cap: auto mode still fails, whatever the model says.
  const big = await replay(formTest(ctx.base, { page: 'login.html', snapshot: strictSnap }), snapshots, { ai, aiHealing: 'auto' });
  expect(big.status, `ratio ${big.steps[2].visual?.diffRatio}`).toBe('failed');
  expect(big.steps[2].visual?.passedAsNoise).toBeUndefined();

  answer = { verdict: 'change', confidence: 0.9, reasoning: 'The name field now has text', changes: ['Name filled in'] };
  const real = await replay(formTest(ctx.base, { typed: 'ab', snapshot: strictSnap }), snapshots, { ai, aiHealing: 'auto' });
  expect(real.status).toBe('failed');
  expect(real.steps[2].visual?.ai?.changes).toEqual(['Name filled in']);
  // AI off: no review at all.
  const n = seen.length;
  await replay(formTest(ctx.base, { typed: 'ab', snapshot: strictSnap }), snapshots, { ai, aiHealing: 'off' });
  expect(seen.length).toBe(n);
});

test('studio API: first run makes the baseline; a change is approved from the run; clone copies baselines', async ({ request }) => {
  const api = `http://localhost:${ctx.server.port}/api`;
  const t: TestCase = await (await request.post(`${api}/tests`, { data: { ...formTest(ctx.base), id: undefined, name: 'Visual via API' } })).json();
  const run = async (patch: Partial<TestCase> = {}) => {
    if (Object.keys(patch).length) await request.put(`${api}/tests/${t.id}`, { data: { ...t, ...patch } });
    const { executionId } = await (await request.post(`${api}/tests/${t.id}/run`, { data: { options: { stepRetries: 0, screenshots: 'off' } } })).json();
    await expect.poll(async () => (await (await request.get(`${api}/executions/${executionId}`)).json()).status, { timeout: 30_000 }).not.toMatch(/queued|running/);
    return (await (await request.get(`${api}/executions/${executionId}`)).json()) as Execution;
  };
  const first = await run();
  expect(first.steps[2].visual?.status).toBe('new');
  const base1 = await request.get(`${api}/tests/${t.id}/snapshots/snap`);
  expect(base1.status()).toBe(200);
  expect(base1.headers()['content-type']).toContain('image/png');
  expect((await request.get(`${api}/tests/${t.id}/snapshots/snap?browser=webkit`)).status()).toBe(404);
  expect((await request.get(`${api}/tests/${t.id}/snapshots/n`)).status()).toBe(404); // not a snapshot step

  const login = formTest(ctx.base, { page: 'login.html' }).actions;
  const changed = await run({ actions: login });
  expect(changed.status).toBe('failed');
  const approve = await request.post(`${api}/executions/${changed.id}/steps/2/approve-snapshot`);
  expect(approve.status()).toBe(200);
  const base2 = await (await request.get(`${api}/tests/${t.id}/snapshots/snap`)).body();
  expect(base2.equals(readFileSync(path.join(ctx.dataDir, 'artifacts', changed.steps[2].visual!.actual!)))).toBe(true);
  expect(((await (await request.get(`${api}/executions/${changed.id}`)).json()) as Execution).steps[2].visual?.approved?.by).toBeTruthy();
  expect((await run({ actions: login })).status).toBe('passed');
  expect((await request.post(`${api}/executions/${changed.id}/steps/0/approve-snapshot`)).status()).toBe(400);

  // History keeps the visual outcome, the dashboard counts checks.
  const runs = await (await request.get(`${api}/tests/${t.id}/runs`)).json();
  expect(runs.some((r: { steps: { visual?: { status: string; approved?: boolean } }[] }) => r.steps[2].visual?.status === 'changed')).toBe(true);
  // The execution reports done a moment before its history record is saved, so wait for the third record.
  await expect.poll(async () => (await (await request.get(`${api}/workspaces/default/insights`)).json()).summary.visual.checks, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);

  const clone: TestCase = await (await request.post(`${api}/tests/${t.id}/clone`)).json();
  expect((await request.get(`${api}/tests/${clone.id}/snapshots/snap`)).status()).toBe(200);
  expect((await request.delete(`${api}/tests/${clone.id}/snapshots/snap`)).status()).toBe(200);
  expect((await request.get(`${api}/tests/${clone.id}/snapshots/snap`)).status()).toBe(404);
  await request.delete(`${api}/tests/${clone.id}`);
});

test('codegen emits toHaveScreenshot with the limit, full page and masks', () => {
  const t = formTest('http://x', { snapshot: { fullPage: true, maxDiffRatio: 0.01, masks: [css('#name')], name: 'Whole form' } });
  const code = generatePlaywrightTest(t);
  expect(code).toContain(`await expect(page).toHaveScreenshot('whole-form-snap.png', { maxDiffPixelRatio: 0.01, fullPage: true, mask: [page.locator('#name')] });`);
});

test('CLI: missing baselines fail, --update-snapshots writes them, export copies the studio baselines', async () => {
  test.setTimeout(90_000);
  const out: string[] = [];
  const io = (env: NodeJS.ProcessEnv = {}) => ({ out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
  const dir = path.join(DIR, 'cli-tests');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'form.json'), JSON.stringify(formTest(ctx.base)));
  const rep = path.join(DIR, 'cli-report');
  expect(await main(['run', dir, '--report-dir', rep], io())).toBe(1);
  expect(out.join('\n')).toMatch(/No chromium baseline/);
  expect(await main(['run', dir, '--report-dir', rep, '--update-snapshots'], io())).toBe(0);
  expect(existsSync(path.join(dir, '__snapshots__', 'visual-form', 'snap.chromium.png'))).toBe(true);
  expect(await main(['run', dir, '--report-dir', rep], io()), out.join('\n')).toBe(0);
  writeFileSync(path.join(dir, 'form.json'), JSON.stringify(formTest(ctx.base, { page: 'login.html' })));
  expect(await main(['run', dir, '--report-dir', rep], io())).toBe(1);
  const html = readFileSync(path.join(rep, 'index.html'), 'utf8');
  expect(html).toContain('Visual change');
  expect(html).toContain('3.diff.png');

  // Export from the studio's data folder brings the approved baselines along.
  const exp = path.join(DIR, 'exported');
  expect(await main(['export', '--data-dir', ctx.dataDir, '--out', exp, '--grep', 'Visual via API'], io())).toBe(0);
  expect(out.join('\n')).toMatch(/Copied 1 visual baseline image/);
});

test('alerts: visual changes get their own event and failure lines say what changed', () => {
  const ex: Execution = {
    id: 'e1', testId: 't', status: 'failed', startedAt: 1, finishedAt: 2, options: {}, logs: [],
    steps: [{ actionId: 'snap', index: 0, status: 'failed', error: 'Visual change', visual: { status: 'changed', browser: 'chromium', diffRatio: 0.023, maxDiffRatio: 0.001, ai: { verdict: 'change', confidence: 0.92, reasoning: 'r', changes: [], model: 'm' }, actual: 'x' } }],
  };
  const t = { id: 't', name: 'Checkout', projectId: 'default', actions: [{ id: 'snap', type: 'snapshot', timestamp: 0, pageAlias: 'page', metadata: meta } as Action] };
  const rec = runFromExecution(ex, t)!;
  expect(rec.steps[0].visual).toEqual({ status: 'changed', browser: 'chromium', diffRatio: 0.023, maxDiffRatio: 0.001, ai: { verdict: 'change', confidence: 0.92 } });
  const svc = new AlertService({ store: { listRuns: () => [], listIntegrations: () => [] } as never, providers: [], tenant: 'default', keys: undefined as never, http: undefined as never });
  const c = svc.classify('default', [rec]);
  expect(c.visual.length).toBe(1);
  expect(testLine(c.failed[0], 'test.failed')).toBe('Checkout: failed at step 1 (Visual snapshot of the page) · visual change, 2.3% of pixels (AI: real change, 92%)');
  const lines = bodyLines({ kind: 'visual.changed', visuals: c.visual, tests: [], heals: [] } as never);
  expect(lines).toEqual(['Checkout › Visual snapshot of the page: visual change, 2.3% of pixels (AI: real change, 92%)']);
  const ins = computeInsights([rec], [], { days: 30, now: 10, minutesPerHeal: 15 });
  expect(ins.summary.visual).toEqual({ checks: 1, changed: 1, passedAsNoise: 0, approved: 0 });
});

test('studio UI: add a snapshot step, see the change side by side, approve it', async ({ page, request }) => {
  test.setTimeout(60_000);
  const api = `http://localhost:${ctx.server.port}/api`;
  const noSnap = formTest(ctx.base, { page: 'index.html' });
  noSnap.actions = noSnap.actions.slice(0, 1);
  const t: TestCase = await (await request.post(`${api}/tests`, { data: { ...noSnap, id: undefined, name: 'Visual in the UI' } })).json();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`http://localhost:${ctx.server.port}/?test=${t.id}`);
  await expect(page.getByTestId('test-name')).toHaveValue('Visual in the UI');
  await page.getByTestId('add-step').click();
  await page.getByTestId('add-snapshot').click();
  await expect(page.getByTestId('step')).toHaveCount(2);
  await page.getByTestId('run').click();
  await expect(page.getByTestId('visual-review')).toContainText('this screenshot became the baseline');

  // The page changes: the run fails and shows baseline, new screenshot and diff.
  const saved: TestCase = await (await request.get(`${api}/tests/${t.id}`)).json();
  (saved.actions[0] as Extract<Action, { type: 'navigate' }>).url = `${ctx.base}/login.html`;
  await request.put(`${api}/tests/${t.id}`, { data: saved });
  await page.goto(`http://localhost:${ctx.server.port}/?test=${t.id}`);
  await expect(page.getByTestId('test-name')).toHaveValue('Visual in the UI');
  await expect(page.getByTestId('step')).toHaveCount(2);
  await page.getByTestId('run').click();
  const review = page.getByTestId('visual-review');
  await expect(review).toContainText('of pixels differ');
  await expect(review.getByRole('img')).toHaveCount(3);
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/visual-review.png') });
  await review.getByTestId('approve-snapshot').click();
  await expect(review.getByTestId('visual-approved')).toBeVisible();
  await page.getByTestId('run').click();
  await expect(page.getByTestId('visual-chip')).toHaveText('visual match');
});
