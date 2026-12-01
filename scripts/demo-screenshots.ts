/**
 * Takes the README / sales-demo screenshots from a studio filled with made-up
 * team data: people and roles, comments, the activity feed, a CI run with its
 * HTML report, Slack and Jira alerts (sent to a local fake), and the dashboard.
 * Uses its own throwaway data folder and never touches data/ or the network.
 *
 *   npm run build              # once, the studio UI
 *   npm run demo:screenshots   # writes docs/screenshots/demo/*.png
 */
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { startServer } from '../src/server/index.js';
import { seedDemoHistory } from './demo-dashboard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs/screenshots/demo');
const TMP = path.join(ROOT, '.tmp', 'demo-screenshots');
const PW = 'demo-password-123';
const VIEW = { width: 1600, height: 1000 };
/** The studio's right-hand panel with the top bar: where team features live. */
const PANEL = { x: 768, y: 0, width: 832, height: 520 };

if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
rmSync(TMP, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// A stand-in for Slack and Jira, so alerts are really delivered without leaving the machine.
let issue = 136;
const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const json = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.method === 'POST' && req.url === '/jira/rest/api/2/issue') return json(201, { id: String(++issue), key: `QA-${issue}` });
    if (req.url?.startsWith('/jira/rest/api/2/project/')) return json(200, { key: 'QA' });
    if (req.url?.match(/^\/jira\/rest\/api\/2\/issue\/[^/]+\/comment$/)) return json(201, { id: 'c1' });
    if (req.url?.match(/^\/jira\/rest\/api\/2\/issue\/[^/?]+\?fields=status$/)) return json(200, { fields: { status: { name: 'Open', statusCategory: { key: 'indeterminate' } } } });
    res.end('ok');
  });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

const server = await startServer({
  port: Number(process.env.PORT ?? 3200), dataDir: path.join(TMP, 'data'), encryptAtRest: false, ai: null, auth: 'local', rateLimit: false,
  integrations: { allowedHosts: [new URL(fakeUrl).host], retryDelaysMs: [10], publicUrl: 'https://healwright.acme.example' },
});
const base = `http://localhost:${server.port}`;
const browser: Browser = await chromium.launch();

async function as(ctx: BrowserContext | Page, method: string, url: string, data?: unknown) {
  const r = await ctx.request.fetch(base + url, { method, data: data ?? {}, headers: { origin: base } });
  if (!r.ok()) throw new Error(`${method} ${url}: ${r.status()} ${await r.text()}`);
  return r.json();
}
async function context() { return browser.newContext({ viewport: VIEW, deviceScaleFactor: 2 }); }
async function shot(page: Page, name: string, clip?: { selector: string } | { x: number; y: number; width: number; height: number }) {
  const file = path.join(OUT, `${name}.png`);
  if (clip && 'selector' in clip) await page.locator(clip.selector).first().screenshot({ path: file });
  else await page.screenshot({ path: file, clip });
  console.log('  ' + path.relative(ROOT, file));
}

try {
  // --- People: an admin, two editors and a viewer, in one workspace -----------------
  const admin = await context();
  await as(admin, 'POST', '/api/auth/setup', { name: 'Maya Chen', email: 'maya@acme.example', password: PW });
  await as(admin, 'PATCH', '/api/workspaces/default', { name: 'Acme web shop' });
  const people = [
    { name: 'Priya Shah', email: 'priya@acme.example', role: 'editor' },
    { name: 'Leo Martins', email: 'leo@acme.example', role: 'editor' },
    { name: 'Tom Becker', email: 'tom@acme.example', role: 'viewer' },
  ];
  const ctxs: Record<string, BrowserContext> = {};
  for (const p of people) {
    const u = await as(admin, 'POST', '/api/users', { name: p.name, email: p.email });
    await as(admin, 'POST', '/api/workspaces/default/members', { email: p.email, role: p.role });
    const c = await context();
    await as(c, 'POST', '/api/auth/accept-invite', { code: new URL(base + u.invitePath).searchParams.get('invite'), password: PW });
    ctxs[p.email] = c;
  }
  const priya = ctxs['priya@acme.example'];
  const tom = ctxs['tom@acme.example'];

  // --- Tests: the two example tests, pointed at this studio's demo site ------------
  const tests: { id: string; name: string }[] = [];
  for (const f of ['sign-in-and-see-the-dashboard.json', 'search-and-add-to-cart.json']) {
    const t = JSON.parse(readFileSync(path.join(ROOT, 'examples/healwright-tests', f), 'utf8').replaceAll('http://localhost:3000', base));
    tests.push(await as(priya, 'POST', '/api/tests', { name: t.name, workspaceId: 'default', actions: t.actions, variables: t.variables, viewport: t.viewport }));
  }
  seedDemoHistory(server.store, 'default');

  // --- Priya runs "Sign in" in the studio ------------------------------------------
  process.env.TEST_PASSWORD = 's3cret!';
  const p1 = await priya.newPage();
  await p1.goto(base + '/');
  await p1.getByTestId('test-select').selectOption({ label: tests[0].name });
  await p1.getByTestId('run').click();
  await p1.getByTestId('results').locator('span', { hasText: /^passed$/ }).first().waitFor({ timeout: 30_000 });

  // --- Tom (viewer) comments on a step; Priya sees it and replies ------------------
  const step = (await as(priya, 'GET', `/api/tests/${tests[0].id}`)).actions[3];
  await as(tom, 'POST', `/api/tests/${tests[0].id}/comments`, { stepId: step.id, body: 'The "Login" button becomes "Sign in" next sprint. Can we use the test id here?' });
  await as(priya, 'POST', `/api/tests/${tests[0].id}/comments`, { stepId: step.id, body: 'Good catch. Self-healing would cover it, but I\'ll switch to getByTestId so it never needs to.' });
  await as(ctxs['leo@acme.example'], 'POST', `/api/tests/${tests[1].id}/comments`, { body: 'Added this one to the nightly run.' });
  await p1.reload();
  await p1.getByTestId('test-select').selectOption({ label: tests[0].name });
  await p1.getByTestId('step-comments').first().click();
  await p1.getByTestId('comment').first().waitFor();
  await shot(p1, 'team-comments', PANEL);
  await p1.getByTestId('tab-activity').click();
  await p1.getByTestId('activity-item').first().waitFor();
  await shot(p1, 'team-activity', PANEL);

  // --- Maya's view: members and roles ----------------------------------------------
  const m = await admin.newPage();
  await m.goto(base + '/');
  await m.getByTestId('members-btn').click();
  await m.getByTestId('members').waitFor();
  await shot(m, 'team-members');
  await m.getByRole('button', { name: 'Close' }).click();

  // --- Alerts: Slack and Jira, then a CI run that uploads its results ----------------
  await as(admin, 'POST', '/api/workspaces/default/integrations', {
    kind: 'slack', name: '#qa-alerts', secrets: { webhookUrl: `${fakeUrl}/slack/services/T000/B000/demo` },
    events: ['test.failed', 'test.flaky', 'test.recovered', 'heal.review', 'ci.summary'], filters: { branches: ['main', 'release/*'] },
  });
  await as(admin, 'POST', '/api/workspaces/default/integrations', {
    kind: 'jira', name: 'QA board', config: { baseUrl: `${fakeUrl}/jira`, projectKey: 'QA', email: 'qa-bot@acme.example', labels: 'e2e' }, secrets: { apiToken: 'demo-token' },
  });
  await as(admin, 'POST', '/api/workspaces/default/integrations', {
    kind: 'teams', name: 'Release channel', secrets: { webhookUrl: `${fakeUrl}/teams/workflows/demo` }, events: ['ci.summary'],
  });

  // CI: the example tests plus a copy whose button text no longer exists on the page.
  const ciDir = path.join(TMP, 'healwright-tests');
  mkdirSync(ciDir, { recursive: true });
  for (const t of tests) writeFileSync(path.join(ciDir, `${t.name.toLowerCase().replaceAll(' ', '-')}.json`), JSON.stringify(await as(priya, 'GET', `/api/tests/${t.id}`)));
  const broken = JSON.parse(readFileSync(path.join(ciDir, 'search-and-add-to-cart.json'), 'utf8'));
  const brokenTest = broken;
  brokenTest.id = 'quick-add'; brokenTest.name = 'Quick add from search results';
  const click = brokenTest.actions.find((a: { type: string }) => a.type === 'click');
  click.target.accessibleName = 'Quick add';
  click.target.selectors = [{ strategy: 'role', value: 'button', options: { name: 'Quick add' }, score: 90 }, { strategy: 'testid', value: 'quick-add', score: 95 }];
  writeFileSync(path.join(ciDir, 'quick-add-from-search-results.json'), JSON.stringify(broken));
  const token = (await as(priya, 'POST', '/api/auth/tokens', { name: 'GitHub Actions' })).token;
  const reportDir = path.join(TMP, 'healwright-report');
  // Async: the CLI talks to this process's server, so the event loop must keep running.
  await promisify(execFile)('node', [path.join(ROOT, 'bin/healwright.mjs'), 'run', 'healwright-tests', '--retries', '1', '--step-timeout', '3', '--report-dir', reportDir, '--upload', base, '--workspace', 'default', '--token', token], {
      cwd: TMP,
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_REF_NAME: 'main', GITHUB_SHA: '4f2a9c1e8b7d', GITHUB_RUN_ID: '9182', GITHUB_REPOSITORY: 'acme/web-shop', GITHUB_SERVER_URL: 'https://github.com', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' },
    }).catch(() => { /* exit 1: the guest checkout fails on purpose */ });
  await server.alerts?.idle();

  const a = await admin.newPage();
  await a.goto(base + '/');
  await a.getByTestId('alerts-btn').click();
  await a.getByTestId('integration-row').first().waitFor();
  await a.getByTestId('integration-row').first().getByRole('button', { name: 'Log' }).click();
  await a.getByTestId('delivery-log').waitFor();
  await shot(a, 'alerts', { selector: '[data-testid="integrations"]' });

  // --- The CI run's HTML report ----------------------------------------------------
  const r = await (await context()).newPage();
  await r.goto(pathToFileURL(path.join(reportDir, 'index.html')).href);
  await shot(r, 'ci-report');

  // --- Dashboard -------------------------------------------------------------------
  const d = await admin.newPage();
  await d.goto(base + '/?dashboard=default');
  await d.getByTestId('kpis').waitFor();
  await d.waitForTimeout(500);
  await shot(d, 'dashboard');

} finally {
  await browser.close();
  await server.close();
  fake.close();
}

// Keep-alive connections from the CLI can hold the process open.
process.exit(0);
