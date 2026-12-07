/**
 * Accessibility checks through the studio UI: turn them on in Run settings,
 * run, read the violations with their WCAG criteria, ask the (scripted) AI to
 * explain one, and see the accessibility card on the dashboard.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { bootServer, ROOT } from './helpers.js';
import { FakeAi } from './fake-ai.js';
import type { Action, TestCase } from '../src/model/actions.js';

let ctx: Awaited<ReturnType<typeof bootServer>>;
const fake = new FakeAi();
test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  ctx = await bootServer('ui-a11y', fake);
});
test.afterAll(async () => { await ctx.server.close(); });

test('studio UI: run with WCAG checks, review violations, get an AI fix, see the dashboard card', async ({ page: studio, request }) => {
  test.setTimeout(120_000);
  const css = (value: string) => ({ tagName: 'DIV', selectors: [{ strategy: 'css', value, score: 50 }] });
  const actions = [
    { id: 's1', type: 'navigate', url: `${ctx.base}/a11y.html`, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } },
    { id: 's2', type: 'click', target: css('#buy'), timestamp: 0, pageAlias: 'page', metadata: { url: `${ctx.base}/a11y.html` } },
  ] as Action[];
  const api = `http://localhost:${ctx.server.port}/api`;
  const created: TestCase = await (await request.post(`${api}/tests`, { data: { name: 'Checkout accessibility', actions } })).json();

  await studio.setViewportSize({ width: 1600, height: 1000 });
  await studio.goto(`http://localhost:${ctx.server.port}/`);
  await studio.getByTestId('test-select').selectOption(created.id);
  await studio.getByText('Run settings').click();
  await studio.getByTestId('a11y-mode').selectOption('pages');
  await studio.getByTestId('a11y-fail-on').selectOption('critical');
  await studio.getByTestId('run').click();

  const panel = studio.getByTestId('a11y-panel');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel).toContainText('WCAG 2.2 AA');
  await expect(studio.getByTestId('a11y-gate')).toContainText('critical');
  await expect(studio.getByTestId('results').getByText('failed').first()).toBeVisible();
  const contrast = studio.locator('[data-testid="a11y-violation"][data-rule="color-contrast"]');
  await expect(contrast).toContainText('WCAG 1.4.3 Contrast (Minimum) (AA)');
  await expect(contrast).toContainText('Who it blocks');
  await expect(studio.locator('[data-rule="hw-keyboard-operable"]')).toContainText('healwright interaction check');
  await expect(studio.getByTestId('step-a11y').first()).toBeVisible();

  // filter to critical only
  await studio.getByTestId('a11y-filter').selectOption('critical');
  await expect(contrast).toHaveCount(0);
  await studio.getByTestId('a11y-filter').selectOption('minor');

  // AI explanation
  const img = studio.locator('[data-rule="image-alt"]');
  await img.getByTestId('a11y-explain').click();
  await expect(img.getByTestId('a11y-ai')).toContainText('alt="Order summary"');
  expect(fake.a11yRequests.at(-1)!.rule.id).toBe('image-alt');

  await studio.getByTestId('a11y-manual-toggle').click();
  await expect(studio.getByTestId('a11y-manual')).toContainText('2.4.11 Focus Not Obscured (Minimum)');
  if (process.env.SCREENSHOTS) await panel.screenshot({ path: path.join(ROOT, 'docs/screenshots/a11y-results.png') });

  // dashboard
  await studio.goto(`http://localhost:${ctx.server.port}/?dashboard=default`);
  const card = studio.getByTestId('a11y-card');
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(studio.getByTestId('a11y-kpi-tests-value')).toHaveText('1');
  await expect(studio.getByTestId('a11y-rules')).toContainText('Images must have alternative text');
  await expect(studio.getByTestId('a11y-criteria')).toContainText('1.4.3 Contrast (Minimum)');
  await expect(studio.getByTestId('a11y-tests')).toContainText('gate failed');
  if (process.env.SCREENSHOTS) await card.screenshot({ path: path.join(ROOT, 'docs/screenshots/a11y-dashboard.png') });
});
