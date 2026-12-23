/**
 * The same AI flows against the real Claude API. Skipped unless credentials are
 * configured (ANTHROPIC_API_KEY or the other variables aiFromEnv accepts), so the
 * default suite never spends tokens. Run with:
 *   ANTHROPIC_API_KEY=... npx playwright test tests/ai-live.spec.ts
 * Model answers vary, so these assert outcomes (the run passes, the diff is valid
 * and replays), not exact wording.
 */
import { test, expect } from '@playwright/test';
import { bootServer, record, settle, toTest, replay, types } from './helpers.js';
import { aiFromEnv } from '../src/ai/claude.js';
import { applyHealProposal, proposeEdit } from '../src/ai/edit.js';
import { writeTest } from '../src/writer/agent.js';
import type { PlanCase } from '../src/planner/types.js';
import type { Action } from '../src/model/actions.js';

const ai = aiFromEnv();
test.skip(!ai, 'No AI provider configured (set ANTHROPIC_API_KEY, OPENAI_API_KEY, or AI_PROVIDER + key; see docs/AI-PROVIDERS.md)');
test.describe.configure({ timeout: 180_000 });

let ctx: Awaited<ReturnType<typeof bootServer>>;
test.beforeAll(async () => { ctx = await bootServer('ai-live', ai!); });
test.afterAll(async () => { await ctx?.server.close(); });

async function recordSignIn() {
  const s = await record(ctx.dataDir, async (page, s) => {
    await s.navigate(`${ctx.base}/dynamic.html?v=1`);
    await page.getByLabel('Work email').click(); await page.keyboard.type('live@example.com');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await settle(s);
  });
  expect(types(s.actions)).toEqual(['navigate', 'fill', 'click']);
  return s;
}

test('live Claude heals a renamed button and the accepted locator replays without healing', async () => {
  const s = await recordSignIn();
  const t = toTest('live-heal', s.actions);
  t.actions[2].target!.selectors = [{ strategy: 'role', value: 'button', options: { name: 'Sign in' }, score: 90 }];
  (t.actions[0] as Extract<Action, { type: 'navigate' }>).url = `${ctx.base}/dynamic.html?v=3`;

  const ex = await replay(ctx.dataDir, t, s, { stepTimeoutMs: 1500 }, ai);
  expect(ex.status, JSON.stringify(ex.steps[2])).toBe('passed');
  expect(ex.steps[2].ai?.confidence).toBeGreaterThanOrEqual(0.7);
  console.log('Claude reasoning:', ex.steps[2].ai?.reasoning);
  const fixed = applyHealProposal(t, ex.healProposals![0]);
  const again = await replay(ctx.dataDir, fixed, s, { stepTimeoutMs: 1500 });
  expect(again.status).toBe('passed');
  expect(again.steps.some((x) => x.healed)).toBe(false);
});

test('live Claude turns a plain-English change into valid operations that replay', async () => {
  const s = await recordSignIn();
  const t = toTest('live-edit', s.actions);
  const p = await proposeEdit(ai!, t, 'Put the email address in a variable called email, and after clicking Sign in check that the #msg paragraph contains "Hello".');
  console.log(p.summary, '\n', p.diff);
  expect(p.operations.filter((o) => o.error)).toEqual([]);
  expect(p.after.variables.email).toBe('live@example.com');
  expect(p.after.actions.at(-1)?.type).toBe('assert');
  const ex = await replay(ctx.dataDir, { ...t, ...p.after }, s);
  expect(ex.status, JSON.stringify(ex.steps.find((x) => x.status === 'failed'))).toBe('passed');
});

test('live model writes a planned test, and reports an app that does not match the plan', async () => {
  const plan = (expected: string) => ({
    id: 'c', key: 'TC-001', type: 'functional', title: 'Search the products', objective: 'Search finds the right products', priority: 'P1', riskIds: [], requirementIds: [], preconditions: [], tags: [],
    testData: 'search for: hat', automation: 'automate', status: 'approved', origin: 'ai', steps: [{ action: 'Search for "hat"', expected }],
  }) as unknown as PlanCase;
  const write = (c: PlanCase) => writeTest(c, {
    ai: ai!, appUrl: `${ctx.base}/search.html`, artifactsDir: `${ctx.dataDir}/artifacts`, uploadsDir: `${ctx.dataDir}/uploads`,
    replay: async (actions) => { const ex = await replay(ctx.dataDir, toTest('live-writer', actions)); return { passed: ex.status === 'passed', error: ex.steps.find((x) => x.status === 'failed')?.error }; },
  });
  const right = await write(plan('2 results are shown: Green hat and Red hat'));
  console.log(right.summary, right.notes, right.moves);
  expect(right.status, JSON.stringify(right.notes)).toBe('ready');
  const wrong = await write(plan('3 results are shown'));
  console.log(wrong.summary, wrong.notes, wrong.moves);
  expect(wrong.status).toBe('mismatch');
});
