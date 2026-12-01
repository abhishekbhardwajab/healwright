/**
 * Starts a studio with 30 days of made-up run history, to show the dashboard
 * (demos, screenshots). Uses its own throwaway data folder; never touches data/.
 *
 *   npm run demo:dashboard            → http://localhost:3100/?dashboard=default
 */
import path from 'node:path';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server/index.js';
import type { HealRecord, RunBatch, RunRecord } from '../src/insights/types.js';
import type { Store } from '../src/store/Store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Deterministic pseudo-random numbers, so the demo looks the same every time. */
function rng(seed: number) {
  return () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
}

const TESTS = [
  { id: 'demo-login', name: 'Sign in with email', steps: ['Open /login', 'Type email', 'Type password', 'Click button "Sign in"', 'Assert URL /dashboard'], fail: 0.02, flaky: 0.01, slow: [400, 120, 110, 900, 300] },
  { id: 'demo-checkout', name: 'Checkout with saved card', steps: ['Open /cart', 'Click button "Checkout"', 'Select shipping "Express"', 'Click button "Pay now"', 'Assert text "Order confirmed"'], fail: 0.04, flaky: 0.18, slow: [500, 700, 300, 4200, 1800] },
  { id: 'demo-search', name: 'Search and filter products', steps: ['Open /', 'Type "boots" into searchbox', 'Press Enter', 'Check checkbox "In stock"', 'Assert visible "Results"'], fail: 0.1, flaky: 0.06, slow: [450, 160, 1300, 600, 250] },
  { id: 'demo-signup', name: 'Create an account', steps: ['Open /signup', 'Type name', 'Type email', 'Type password', 'Click button "Create account"', 'Assert text "Welcome"'], fail: 0.03, flaky: 0.02, slow: [420, 100, 100, 120, 1500, 300] },
  { id: 'demo-profile', name: 'Update profile photo', steps: ['Open /settings', 'Upload avatar.png', 'Click button "Save"', 'Assert visible img "Avatar"'], fail: 0.06, flaky: 0.03, slow: [380, 2100, 800, 200] },
  { id: 'demo-cart', name: 'Add item to cart', steps: ['Open /p/boots', 'Select size "42"', 'Click button "Add to cart"', 'Assert text "1 item"'], fail: 0.02, flaky: 0.04, slow: [400, 150, 500, 220] },
];
const HEALS = [
  { test: 'demo-checkout', step: 3, source: 'ai' as const, locator: 'getByRole(\'button\', { name: \'Pay now\' })', confidence: 0.94 },
  { test: 'demo-search', step: 1, source: 'fallback' as const, locator: 'getByPlaceholder(\'Search products\')' },
  { test: 'demo-signup', step: 4, source: 'ai' as const, locator: 'getByRole(\'button\', { name: \'Create my account\' })', confidence: 0.91 },
  { test: 'demo-profile', step: 2, source: 'ai' as const, locator: 'getByTestId(\'save-profile\')', confidence: 0.88 },
  { test: 'demo-cart', step: 2, source: 'fallback' as const, locator: 'getByText(\'Add to bag\')' },
  { test: 'demo-login', step: 3, source: 'ai' as const, locator: 'getByRole(\'button\', { name: \'Log in\' })', confidence: 0.97 },
  { test: 'demo-checkout', step: 2, source: 'ai' as const, locator: 'getByLabel(\'Shipping speed\')', confidence: 0.72 },
];

export function seedDemoHistory(store: Store, workspaceId: string, now = Date.now()) {
  const rand = rng(7);
  const DAY = 86_400_000;
  for (let d = 29; d >= 0; d--) {
    const day = now - d * DAY;
    // Pass rate improves over the month as heals are accepted.
    const health = 1.6 - (29 - d) / 29 * 0.8;
    const ciRuns = 2 + Math.floor(rand() * 3);
    for (let c = 0; c < ciRuns; c++) {
      const startedAt = day - Math.floor(rand() * 8) * 3_600_000 - 600_000;
      const commit = Math.floor(rand() * 0xfffffff).toString(16).padStart(7, '0') + 'a1b2c3d4';
      const batchId = `demo-batch-${d}-${c}`;
      const batchRuns: RunRecord[] = [];
      for (const t of TESTS) {
        const r = rand();
        const outcome = r < t.fail * health ? 'failed' : r < (t.fail + t.flaky) * health ? 'flaky' : 'passed';
        const failAt = outcome === 'failed' ? 1 + Math.floor(rand() * (t.steps.length - 1)) : -1;
        const steps = t.steps.map((name, i) => ({
          actionId: `${t.id}-s${i}`, index: i, name,
          status: (failAt === -1 || i < failAt ? 'passed' : i === failAt ? 'failed' : 'skipped') as 'passed' | 'failed' | 'skipped',
          durationMs: Math.round(t.slow[i] * (0.7 + rand() * 0.9)),
          error: i === failAt ? (t.id === 'demo-search' ? 'Timeout 10000ms exceeded waiting for getByRole(\'checkbox\', { name: \'In stock\' })' : `locator resolved to 0 elements: ${name}`) : undefined,
        }));
        const heals: HealRecord[] = [];
        // One heal every few days, on the day's first CI run; the newest two still wait for review.
        const hi = HEALS.findIndex((h, i) => h.test === t.id && (27 - i * 4 === d || 25 - i * 4 === d));
        if (c === 0 && hi >= 0) {
          const h = HEALS[hi];
          const status = hi === HEALS.length - 1 ? 'rejected' : d < 10 ? 'pending' : 'accepted';
          heals.push({
            id: `demo-heal-${hi}-${d}`, actionId: `${t.id}-s${h.step}`, stepIndex: h.step, stepName: t.steps[h.step], source: h.source, status,
            auto: status === 'accepted' && h.source === 'fallback' ? true : undefined, confidence: h.confidence, model: h.source === 'ai' ? 'claude' : undefined, locator: h.locator,
            decidedAt: status === 'pending' ? undefined : startedAt + 3_600_000, decidedBy: status === 'pending' ? undefined : 'local',
            riskFlags: status === 'rejected' ? ['low confidence (72%)'] : undefined,
          });
          steps[h.step].status = 'passed';
          (steps[h.step] as { healed?: boolean }).healed = true;
        }
        const durationMs = steps.reduce((n, s) => n + s.durationMs, 0) * (outcome === 'flaky' ? 2 : 1);
        batchRuns.push({
          id: `${batchId}:${t.id}`, workspaceId, testId: t.id, testName: t.name, source: 'ci', outcome, startedAt, finishedAt: startedAt + durationMs, durationMs,
          attempts: outcome === 'flaky' ? 2 : 1, batchId, actorId: 'local', ci: { provider: 'github-actions', branch: c === 0 ? 'main' : `feature/${['search', 'checkout', 'profile'][c % 3]}`, commit, runId: String(9000 + d * 10 + c) },
          error: steps.find((s) => s.status === 'failed')?.error, failedStep: failAt >= 0 ? failAt : undefined, steps, heals,
        });
      }
      for (const r of batchRuns) store.saveRun(r);
      const count = (k: string) => batchRuns.filter((r) => r.outcome === k).length;
      const batch: RunBatch = { id: batchId, workspaceId, uploadedAt: startedAt + 600_000, uploadedBy: 'local', startedAt, finishedAt: startedAt + 300_000, ci: batchRuns[0].ci!, totals: { total: batchRuns.length, passed: count('passed'), failed: count('failed'), flaky: count('flaky'), healedSteps: batchRuns.reduce((n, r) => n + r.steps.filter((s) => s.healed).length, 0) } };
      store.saveBatch(batch);
    }
    // A couple of studio runs most days.
    if (rand() < 0.7) {
      const t = TESTS[Math.floor(rand() * TESTS.length)];
      const startedAt = day - 2 * 3_600_000;
      const ok = rand() > t.fail * 2;
      store.saveRun({
        id: `demo-studio-${d}`, workspaceId, testId: t.id, testName: t.name, source: 'studio', outcome: ok ? 'passed' : 'failed', startedAt, finishedAt: startedAt + 5000, durationMs: 5000, attempts: 1, actorId: 'local',
        steps: t.steps.map((name, i) => ({ actionId: `${t.id}-s${i}`, index: i, name, status: ok || i < t.steps.length - 1 ? 'passed' : 'failed', durationMs: t.slow[i] })), heals: [],
      });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = path.join(ROOT, '.tmp', 'demo-dashboard');
  rmSync(dataDir, { recursive: true, force: true });
  const port = Number(process.env.PORT ?? 3100);
  const s = await startServer({ port, dataDir, encryptAtRest: false, ai: null });
  seedDemoHistory(s.store, 'default');
  console.log(`Demo dashboard: http://localhost:${s.port}/?dashboard=default  (data in ${dataDir}, deleted on next start)`);
}
