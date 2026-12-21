/**
 * The AI jury in the studio: set up a jury with a chair on the AI model page,
 * compare it with one judge on the labelled transcripts, then run an agent
 * suite and read how the jury voted on each check.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { startServer } from '../src/server/index.js';
import { DemoAgent, DEMO_KNOWLEDGE } from '../src/agentqa/demo-agent.js';
import { FakeAi } from './fake-ai.js';
import { ROOT, TMP, type Server } from './helpers.js';

/** OpenAI-compatible stand-in for three judge models and a chair. judge-c is strict about numbers it cannot see in the sources. */
function vendor() {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const all = JSON.stringify(body.messages);
      seen.push(body.model);
      const user = JSON.stringify(body.messages.filter((m: { role: string }) => m.role === 'user'));
      const strict = body.model === 'judge-c' && /kind\\": \\"semantic/.test(user);
      const content = /connection check/i.test(all) ? { ok: true, reply: 'ready' }
        : /chair_request/.test(all) ? { reasoning: 'Judge B is too strict: the reply gives the same 25 days as the policy, in other words.', unsupportedClaims: [], issues: [], confidence: 0.88, score: 0.9, verdict: 'pass' }
          : strict ? { reasoning: 'The reply does not say "full-time", so it may not apply to everyone.', unsupportedClaims: [], issues: ['Leaves out "full-time"'], score: 0.5, verdict: 'fail' }
            : { reasoning: `Same answer as the golden one (${body.model}).`, unsupportedClaims: [], issues: [], score: 0.95, verdict: 'pass' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }] }));
    });
  });
  return { server, seen };
}

let server: Server;
let base: string;
let browser: Browser;
let agent: DemoAgent;
const v = vendor();
const SHOTS = path.join(TMP, 'shots-jury');

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  await new Promise<void>((r) => v.server.listen(0, '127.0.0.1', r));
  const port = (v.server.address() as { port: number }).port;
  const dataDir = path.join(TMP, 'data-ui-jury');
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  const studio = new FakeAi();
  Object.defineProperty(studio, 'name', { value: 'claude-sonnet (studio)' });
  studio.judge = async (r) => ({ reasoning: `Looks right (${r.kind}).`, unsupportedClaims: [], issues: [], score: 0.9, verdict: 'pass' });
  agent = await new DemoAgent().start();
  server = await startServer({ port: 0, dataDir, ai: studio, jury: null, rateLimit: false, integrations: false, logs: false, grid: false, scripts: false, monitors: false,
    aiPolicy: { allowedHosts: [`127.0.0.1:${port}`] }, agentTests: { allowedHosts: ['127.0.0.1'], pollMs: 40 } });
  base = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch();
});
test.afterAll(async () => { await browser?.close(); await server?.close(); await agent?.close(); v.server.closeAllConnections(); v.server.close(); });

test('set up a jury with a chair, compare it on labelled transcripts, read the votes on a run', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1100 }, deviceScaleFactor: 2 });
  const port = (v.server.address() as { port: number }).port;
  await page.goto(`${base}/#/ai`);
  const panel = page.getByTestId('judging-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('judging-effective-name')).toHaveText('ai:claude-sonnet (studio)');

  await page.getByTestId('judging-mode-jury+escalate').check();
  await page.getByTestId('judging-preset').selectOption('mixed-cloud');
  await expect(page.getByTestId('judging-preset-help')).toContainText('different vendors');
  const seat = async (id: string, model: string) => {
    await page.getByTestId(`${id}-kind`).selectOption('openai-compatible');
    await page.getByTestId(`${id}-model`).fill(model);
    await page.getByTestId(`${id}-base-url`).fill(`http://127.0.0.1:${port}/v1`);
    await page.getByTestId(`${id}-key`).fill(`sk-${model}-1234`);
  };
  await expect(page.getByTestId('judging-juror-0-kind')).toHaveValue('workspace');
  await seat('judging-juror-1', 'judge-b');
  await seat('judging-juror-2', 'judge-c');
  await seat('judging-chair', 'chair-x');
  await page.getByTestId('judging-chair-test').click();
  await expect(page.getByTestId('judging-notice')).toContainText('Chair: openai-compatible:chair-x answered');
  await page.getByTestId('judging-save').click();
  await expect(page.getByTestId('judging-effective-name')).toHaveText('jury:claude-sonnet (studio),openai-compatible:judge-b,openai-compatible:judge-c+chair:openai-compatible:chair-x');
  await page.setViewportSize({ width: 1280, height: 2300 });
  await panel.screenshot({ path: path.join(SHOTS, 'jury-settings.png') });
  await page.setViewportSize({ width: 1280, height: 1100 });

  await page.getByTestId('judging-compare').click();
  await expect(page.getByTestId('judging-report-row')).toHaveCount(4, { timeout: 30_000 });
  await expect(page.getByTestId('judging-recommendation')).toContainText('rule-based scorer');
  await page.getByTestId('judging-calibration').screenshot({ path: path.join(SHOTS, 'jury-compare.png') });

  // An agent run judged by the jury: judge-c is strict, so the chair settles the meaning check.
  const post = async (u: string, b: unknown) => (await fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
  const t = await post('/api/workspaces/default/agent-targets', { name: 'Contoso HR assistant', kind: 'directline', directLine: { domain: agent.directLine }, secret: agent.secret });
  const s = await post('/api/workspaces/default/agent-suites', { name: 'HR answers', targetId: t.id, settings: { quietMs: 250 },
    cases: [{ id: 'g', name: 'Annual leave answer', category: 'golden', knowledge: DEMO_KNOWLEDGE[0].text, turns: [{ user: 'How many vacation days do I get?', expected: 'Full-time employees get 25 days of paid annual leave per year.', checks: [{ kind: 'semantic' }, { kind: 'grounded' }] }] }] });
  const run = await post(`/api/workspaces/default/agent-suites/${s.id}/run`, {});
  let done: any;
  for (let i = 0; i < 100; i++) { done = await (await fetch(`${base}/api/workspaces/default/agent-runs/${run.id}`)).json(); if (done.status !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
  expect(done.summary.judge).toMatch(/^jury:/);
  expect(done.summary.jury).toMatchObject({ checks: 2, escalated: 1, unanimous: 1 });
  const sem = done.cases[0].attempts[0].turns[0].checks[0];
  expect(sem).toMatchObject({ juryOutcome: 'chair', ok: true, chair: { judge: 'openai-compatible:chair-x' } });
  expect(v.seen).toContain('chair-x');

  await page.goto(`${base}/#/agents`);
  await page.getByTestId('agent-run-status').first().click();
  const detail = page.getByTestId('agent-run-detail');
  await expect(page.getByTestId('agent-jury-summary')).toContainText('2 verdicts, 1 unanimous, 1 sent to the chair');
  await page.getByTestId('agent-case').first().getByRole('button').first().click();
  await page.getByTestId('agent-check-votes').first().locator('summary').click();
  await expect(page.getByTestId('agent-check-votes').first()).toContainText('Chair');
  await detail.screenshot({ path: path.join(SHOTS, 'jury-votes.png') });
});
