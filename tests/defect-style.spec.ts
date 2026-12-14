/**
 * Team defect style: learning how a team writes defects (from a fake Jira and
 * from pasted examples), drafting new ones in that style (template and fake
 * AI), the review-and-file step, learning from the reviewer's corrections,
 * styled automatic Jira alerts, and the studio pages.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import type { BugReport } from '../src/bugs/report.js';
import { computeStyle, fingerprint, headingOf, samplesFromText, type DefectSample } from '../src/defects/learn.js';
import { buildTitle, correctionOf, failureKindOf, templateDraft } from '../src/defects/draft.js';
import { adfToText } from '../src/defects/jira.js';
import { jiraProvider } from '../src/integrations/providers/jira.js';
import { createHttpClient } from '../src/integrations/http.js';
import type { Alert } from '../src/integrations/types.js';
import type { Action, ElementTarget, Execution, TestCase } from '../src/model/actions.js';
import { FakeAi } from './fake-ai.js';
import { ROOT, TMP, type Server } from './helpers.js';

// --- the team's defects ---------------------------------------------------------------
const wikiBug = (key: string, comp: string, problem: string, o: Partial<{ priority: string; severity: string; labels: string[]; attach: boolean; area: string; extra: string }> = {}) => ({
  key,
  fields: {
    summary: `[${comp}] ${o.area ?? 'Checkout'} - ${problem}`,
    description: `h3. Environment\n* Browser: Chrome 131\n* Build: 4.2.1\n\nh3. Steps to Reproduce\n# Sign in as a customer\n# Open the cart\n# Click Pay\n\nh3. Expected Result\n${problem} should not happen\n\nh3. Actual Result\n${problem}\n${o.extra ?? ''}`,
    issuetype: { name: 'Bug' },
    priority: { name: o.priority ?? 'Medium' },
    labels: o.labels ?? ['regression', 'web'],
    components: [{ name: comp }],
    customfield_10050: o.severity ? { value: o.severity } : null,
    environment: null,
    attachment: o.attach === false ? [] : [{ filename: 'screen.png', mimeType: 'image/png' }],
    created: '2026-12-01T10:00:00.000+0000',
  },
});
const TEAM_ISSUES = [
  wikiBug('SHOP-101', 'Checkout', 'Pay button is missing on the review step', { priority: 'High', severity: 'S2', extra: 'Element could not be found on the page' }),
  wikiBug('SHOP-102', 'Checkout', 'total shows 0.00 after applying a discount', { priority: 'Medium', severity: 'S3' }),
  wikiBug('SHOP-103', 'Search', 'results page shows a 500 server error', { priority: 'Highest', severity: 'S1', area: 'Search' }),
  wikiBug('SHOP-104', 'Login', 'error message is not displayed for a wrong password', { priority: 'High', severity: 'S2', area: 'Login' }),
  wikiBug('SHOP-105', 'Checkout', 'address form is missing the postcode field', { priority: 'High', severity: 'S2' }),
  wikiBug('SHOP-106', 'Search', 'filters reset after going back', { priority: 'Medium', severity: 'S3', area: 'Search', attach: false }),
  wikiBug('SHOP-107', 'Login', 'login page shows the wrong title', { priority: 'Low', severity: 'S4', area: 'Login', labels: ['regression', 'web', 'copy'] }),
];
const samples = (): DefectSample[] => TEAM_ISSUES.map((i) => ({
  key: i.key, summary: i.fields.summary, description: i.fields.description, issueType: 'Bug', priority: i.fields.priority.name,
  severity: i.fields.customfield_10050?.value, labels: i.fields.labels, components: i.fields.components.map((c) => c.name), attachments: i.fields.attachment,
}));

const report = (o: Partial<BugReport> = {}): BugReport => ({
  title: 'Login: h1 does not read “Dashboard”', testId: 't1', testName: 'Login', summary: 'Login fails at step 4: It was "Sign in".',
  environment: [{ label: 'Page', value: 'https://shop.example.com/login' }, { label: 'Browser', value: 'chromium' }, { label: 'Window', value: '1280×800' }],
  steps: ['Open https://shop.example.com/login', 'Type "test-user" into Username', 'Click button "Login"', 'Assert hasText "Dashboard" on h1'], failedStep: 4,
  expected: 'h1 should read “Dashboard”', actual: 'It was "Sign in".', error: 'Expected string: "Dashboard"\nReceived string: "Sign in"',
  evidence: { screenshot: 'exec-1/4.png', consoleErrors: [], pageErrors: [], failedRequests: [] },
  history: ['Last passed 2026-12-06 04:00 UTC (ci).'], runId: 'exec-1', source: 'studio', createdAt: 0, ...o,
});

test.describe('learning and drafting (pure)', () => {
  test('reads headings, title pattern, fields and per-kind priority from the team\'s defects', () => {
    expect(headingOf('h3. Steps to Reproduce')).toEqual({ text: 'Steps to Reproduce', format: 'h3. {h}' });
    expect(headingOf('**Actual result:**')).toEqual({ text: 'Actual result', format: '**{h}:**' });
    expect(headingOf('*Expected*')).toEqual({ text: 'Expected', format: '*{h}*' });
    expect(headingOf('Just a sentence that ends with a colon and is long:')).toBeUndefined();

    const fps = samples().map((s) => fingerprint(s));
    expect(fps[0]).toMatchObject({ markup: 'wiki', headingFormat: 'h3. {h}', stepList: 'numbered', stepCount: 3, attachments: ['screenshot'] });
    expect(fps[0].sections.map((s) => s.kind)).toEqual(['environment', 'steps', 'expected', 'actual']);

    const st = computeStyle(fps, {}, [], 'Severity');
    expect(st.title.pattern).toBe('[{component}] {area} - {problem}');
    expect(st.sections.map((s) => s.heading)).toEqual(['Environment', 'Steps to Reproduce', 'Expected Result', 'Actual Result']);
    expect(st.headingFormat).toBe('h3. {h}');
    expect(st.labels.always).toEqual(['regression', 'web']);
    expect(st.priority.default).toBe('High');
    expect(st.priority.byFailure['missing-element']).toBe('High');
    expect(st.severity?.values.map((v) => v.name)).toContain('S2');
    expect(st.attachments.screenshot).toBeGreaterThan(0.8);
    expect(st.components.required).toBe(true);
  });

  test('a draft follows the style: title pattern, headings, list style, fields; corrections teach it', () => {
    const fps = samples().map((s) => fingerprint(s));
    const style = computeStyle(fps);
    const r = report({ testName: 'Login', title: 'Login: h1 does not read “Dashboard”' });
    expect(buildTitle(style, r, 'Login')).toBe('[Login] Login - h1 does not read “Dashboard”');
    const d = templateDraft({ report: r, style, styleVersion: 1, id: 'd1', workspaceId: 'w', link: 'https://studio.example.com/run' });
    expect(d.failureKind).toBe('assertion');
    expect(d.summary).toBe('[Login] Login - h1 does not read “Dashboard”');
    expect(d.description).toContain('h3. Steps to Reproduce\n# Open https://shop.example.com/login');
    expect(d.description).toContain('# Assert hasText "Dashboard" on h1 (fails here)');
    expect(d.description).toContain('h3. Expected Result\nh1 should read “Dashboard”');
    expect(d.description).toContain('_Found by healwright: https://studio.example.com/run_');
    expect(d.fields).toMatchObject({ issueType: 'Bug', labels: ['regression', 'web'], components: ['Login'] });
    expect(d.attachScreenshot).toBe(true); // the team attaches screenshots to most defects

    // The reviewer raises priority and adds a label: learned at once (a correction counts three times).
    const c = correctionOf(d, { summary: d.summary, description: d.description, fields: { ...d.fields, priority: 'Highest', labels: [...d.fields.labels, 'automation'] } });
    expect(c.changes).toEqual([`Priority ${d.fields.priority} → Highest for a assertion problem`, 'Labels +automation']);
    const after = computeStyle([...fps, c.fingerprint]);
    expect(after.priority.byFailure.assertion).toBe('Highest');
    // Untouched drafts confirm the style with a small weight.
    expect(correctionOf(d, { summary: d.summary, description: d.description, fields: d.fields }).fingerprint.weight).toBe(1);

    // Kinds of failure
    expect(failureKindOf({ actual: 'The button “Pay” could not be found on the page.', evidence: { consoleErrors: [], pageErrors: [], failedRequests: [] } })).toBe('missing-element');
    expect(failureKindOf({ actual: 'x', evidence: { consoleErrors: [], pageErrors: [], failedRequests: ['GET https://api/x 503'] } })).toBe('server-error');
  });

  test('pasted Markdown examples, team settings on top, ADF descriptions', () => {
    const text = `## Checkout: total ignores discount
**Steps:**
1. Add an item
2. Apply code SAVE10

**Expected:** total drops by 10%
**Actual:** total unchanged
Priority: P2
Labels: ui, checkout
---
## Search: no results for "shoes"
**Steps:**
1. Search for shoes

**Expected:** results
**Actual:** empty page
Priority: P1`;
    const ex = samplesFromText(text);
    expect(ex).toHaveLength(2);
    expect(ex[0]).toMatchObject({ summary: 'Checkout: total ignores discount', priority: 'P2', labels: ['ui', 'checkout'] });
    const st = computeStyle(ex.map((s) => fingerprint(s, 'example')), { titlePrefix: 'QA', alwaysLabels: ['automation'], conventions: ['Mention the user role'] });
    expect(st.markup).toBe('markdown');
    expect(st.title.pattern).toBe('{prefix} {area}: {problem}');
    expect(st.title.prefix).toBe('QA');
    expect(st.labels.always).toContain('automation');
    expect(st.conventions.map((c) => c.text)).toContain('Mention the user role');
    const d = templateDraft({ report: report(), style: st, styleVersion: 1, id: 'd2', workspaceId: 'w' });
    expect(d.summary).toBe('QA Login: h1 does not read “Dashboard”');
    expect(d.description).toMatch(/\*\*Steps:\*\*\n1\. Open https:\/\/shop.example.com\/login/);
    expect(d.description).toContain('**Expected:** h1 should read “Dashboard”');

    expect(adfToText({ type: 'doc', content: [{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Steps' }] }, { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Open' }] }] }] }] })).toBe('h3. Steps\n# Open\n');
  });
});

// --- the studio, a fake Jira, a fake AI ----------------------------------------------------
let server: Server;
let base: string;
let jira: HttpServer;
let jiraPort = 0;
const ai = new FakeAi();
const hits: Array<{ method: string; path: string; body: string; headers: Record<string, unknown> }> = [];
let nextKey = 200;

test.describe.serial('studio', () => {
  test.beforeAll(async () => {
    jira = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('latin1');
        hits.push({ method: req.method!, path: req.url!, body, headers: req.headers });
        const send = (s: number, j: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
        const u = new URL(req.url!, 'http://x');
        if (u.pathname === '/jira/rest/api/2/field') return send(200, [{ id: 'summary', name: 'Summary' }, { id: 'customfield_10050', name: 'Severity', custom: true }]);
        if (u.pathname === '/jira/rest/api/2/search/jql') {
          const q = JSON.parse(body);
          // two pages, so paging is exercised
          if (!q.nextPageToken) return send(200, { issues: TEAM_ISSUES.slice(0, 4), nextPageToken: 'p2' });
          return send(200, { issues: TEAM_ISSUES.slice(4), isLast: true });
        }
        if (u.pathname === '/dc/rest/api/2/search') {
          const start = Number(u.searchParams.get('startAt'));
          return send(200, { total: TEAM_ISSUES.length, issues: TEAM_ISSUES.slice(start, start + 5) });
        }
        if (/\/rest\/api\/2\/issue$/.test(u.pathname)) return send(201, { key: `SHOP-${nextKey++}` });
        if (/\/attachments$/.test(u.pathname)) return send(200, [{ id: '1' }]);
        if (/\/rest\/api\/2\/project\//.test(u.pathname)) return send(200, { key: 'SHOP' });
        send(404, { errorMessages: ['nope'] });
      });
    });
    await new Promise<void>((r) => jira.listen(0, '127.0.0.1', r));
    jiraPort = (jira.address() as { port: number }).port;
    const dataDir = path.join(TMP, 'defect-style');
    rmSync(dataDir, { recursive: true, force: true });
    server = await startServer({ port: 0, dataDir, ai, rateLimit: false, integrations: { allowedHosts: [`127.0.0.1:${jiraPort}`], publicUrl: 'https://studio.example.com' } });
    base = `http://localhost:${server.port}`;
  });
  test.afterAll(async () => { await server.close(); await new Promise((r) => jira.close(r)); });

  const api = async <T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => undefined) as T };
  };
  const css = (sel: string, tag = 'input', name?: string): ElementTarget => ({ tagName: tag, accessibleName: name, selectors: [{ strategy: 'css', value: sel, score: 50 }] });
  const step = (a: Record<string, unknown>): Action => ({ id: 'a' + Math.random().toString(36).slice(2, 8), timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/fixtures/login.html` }, ...a } as Action);
  const failingLogin = () => [
    step({ type: 'navigate', url: `${base}/fixtures/login.html` }),
    step({ type: 'fill', target: css('#u'), value: 'test-user' }),
    step({ type: 'click', target: css('button[type=submit]', 'button', 'Login') }),
    step({ type: 'assert', target: css('h1', 'h1'), assertion: { kind: 'hasText', expected: 'Dashboard' } }),
  ];
  const failedRun = async (name: string): Promise<Execution> => {
    const t = (await api<TestCase>('POST', '/api/tests', { name, actions: failingLogin() })).json;
    const r = await api('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1500, stepRetries: 0, screenshots: 'on-failure' } });
    for (let i = 0; i < 200; i++) {
      const e = (await api<Execution>('GET', `/api/executions/${r.json.executionId}`)).json;
      if (e.status !== 'running' && e.status !== 'queued') return e;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('run did not finish');
  };
  let integrationId = '';

  test('learn from Jira Cloud (paged JQL search, severity field), with AI conventions', async () => {
    const none = (await api('GET', '/api/workspaces/default/defect-style')).json;
    expect(none.learned).toBe(false);
    expect((await api('POST', '/api/workspaces/default/defect-style/learn', {})).status).toBe(400);

    const integ = await api('POST', '/api/workspaces/default/integrations', { kind: 'jira', name: 'Shop board', config: { baseUrl: `http://127.0.0.1:${jiraPort}/jira`, projectKey: 'SHOP', email: 'bot@acme.com' }, secrets: { apiToken: 'tok-SECRET-9' } });
    expect(integ.status, JSON.stringify(integ.json)).toBe(200);
    integrationId = integ.json.id;

    ai.learnDefectStyle = async (r) => {
      expect(r.samples).toHaveLength(7);
      expect(r.found.titlePattern).toBe('[{component}] {area} - {problem}');
      return { conventions: ['Steps start with the user role, e.g. "Sign in as a customer"', 'Actual result repeats the symptom from the title'], exemplars: ['SHOP-101', 'SHOP-104', 'NOT-A-KEY'] };
    };
    const r = await api('POST', '/api/workspaces/default/defect-style/learn', { integrationId });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.source).toMatchObject({ projectKey: 'SHOP', issues: 7, severityField: { id: 'customfield_10050', name: 'Severity' } });
    expect(r.json.style.title.pattern).toBe('[{component}] {area} - {problem}');
    expect(r.json.style.conventions.map((c: { text: string }) => c.text)).toContain('Steps start with the user role, e.g. "Sign in as a customer"');
    expect(r.json.exemplars.map((e: { ref: string }) => e.ref)).toEqual(['SHOP-101', 'SHOP-104']);
    const searches = hits.filter((h) => h.path === '/jira/rest/api/2/search/jql');
    expect(searches).toHaveLength(2);
    expect(JSON.parse(searches[0].body)).toMatchObject({ jql: 'project = "SHOP" AND issuetype in (Bug, Defect) ORDER BY created DESC', fields: expect.arrayContaining(['customfield_10050', 'attachment']) });
    expect(searches[0].headers.authorization).toBe('Basic ' + Buffer.from('bot@acme.com:tok-SECRET-9').toString('base64'));
    // the profile keeps shapes, not the team's issue text (apart from the few exemplars)
    const stored = JSON.stringify(server.store.getDefectStyle('default')!.fingerprints);
    expect(stored).not.toContain('Sign in as a customer');
  });

  test('draft from a failed run (fake AI), review, edit, file with fields and screenshot; the edits are learned', async () => {
    const e = await failedRun('Login');
    let seen: any;
    ai.draftDefect = async (r) => {
      seen = r;
      return {
        summary: '[Login] Login - Dashboard heading still says "Sign in" after signing in',
        sections: [
          { heading: 'Environment', lines: r.report.environment.map((x) => `${x.label}: ${x.value}`) },
          { heading: 'Steps to Reproduce', lines: ['Open the login page', 'Type test-user as the username', 'Click Login'] },
          { heading: 'Expected Result', lines: ['The Dashboard heading is shown'] },
          { heading: 'Actual Result', lines: ['The heading still reads "Sign in"'] },
        ],
        priority: 'High', severity: 'S2', labels: ['regression', 'web', 'made-up-label'], components: ['Login'], notes: ['High: sign-in blocks every journey.'],
      };
    };
    const d = await api('POST', `/api/runs/${e.id}/defect-draft`, {});
    expect(d.status, JSON.stringify(d.json)).toBe(200);
    expect(seen.allowed.priorities).toEqual(expect.arrayContaining(['High', 'Medium', 'Highest', 'Low']));
    expect(seen.style.exemplars).toHaveLength(2);
    const draft = d.json.draft;
    expect(draft).toMatchObject({ writer: 'ai', summary: '[Login] Login - Dashboard heading still says "Sign in" after signing in', fields: { priority: 'High', severity: 'S2', labels: ['regression', 'web'], components: ['Login'] }, attachScreenshot: true });
    expect(draft.notes).toContain('Left out values the team has never used: made-up-label.');
    expect(draft.description).toContain('h3. Steps to Reproduce\n# Open the login page');
    expect(d.json.jira).toEqual([{ id: integrationId, name: 'Shop board' }]);

    // AI down: the template writer still produces a styled draft
    ai.draftDefect = async () => { throw new Error('rate limited'); };
    const fallback = (await api('POST', `/api/runs/${e.id}/defect-draft`, {})).json.draft;
    expect(fallback.writer).toBe('template');
    expect(fallback.notes[0]).toContain('rate limited');
    expect(fallback.summary).toMatch(/^\[Login\] Login - /);

    // The reviewer raises the priority, adds a label and files it.
    const before = hits.length;
    const f = await api('POST', `/api/defect-drafts/${draft.id}/file`, { integrationId, summary: draft.summary, description: draft.description, fields: { ...draft.fields, priority: 'Highest', labels: ['regression', 'web', 'automation'] } });
    expect(f.status, JSON.stringify(f.json)).toBe(200);
    expect(f.json.key).toMatch(/^SHOP-\d+$/);
    expect(f.json.notes).toEqual(['Screenshot attached.']);
    expect(f.json.learned).toEqual(['Priority High → Highest for a assertion problem', 'Labels +automation']);
    const created = hits.slice(before).find((h) => h.path === '/jira/rest/api/2/issue')!;
    expect(JSON.parse(created.body).fields).toMatchObject({ project: { key: 'SHOP' }, issuetype: { name: 'Bug' }, priority: { name: 'Highest' }, components: [{ name: 'Login' }], labels: ['regression', 'web', 'automation'], customfield_10050: { value: 'S2' } });
    const upload = hits.slice(before).find((h) => h.path.endsWith('/attachments'))!;
    expect(upload.headers['x-atlassian-token']).toBe('no-check');
    expect(upload.body).toContain('Content-Type: image/png');
    expect(upload.body).toContain('\x89PNG');
    expect((await api('POST', `/api/defect-drafts/${draft.id}/file`, { integrationId })).status).toBe(409);
    expect(server.store.getAlertState(integrationId, `issue:${draft.testId}`)?.issueKey).toBe(f.json.key);

    // Next time, the same kind of failure gets the corrected priority and the label, without AI.
    const next = (await api('POST', `/api/runs/${e.id}/defect-draft`, { useAi: false })).json.draft;
    expect(next.fields.priority).toBe('Highest');
    expect(next.notes[0]).toContain('usually files assertion problems as Highest');
    const view = (await api('GET', '/api/workspaces/default/defect-style')).json;
    expect(view.corrections[0].changes).toContain('Labels +automation');
    expect(view.counts.corrections).toBe(1);
    expect(view.exemplars[0].ref).toBe(`draft-${draft.id}`);
    const act = JSON.stringify((await api('GET', '/api/workspaces/default/activity')).json);
    expect(act).toContain('defects.style_learned');
  });

  test('team settings win; validation; Data Center search; reset', async () => {
    expect((await api('PUT', '/api/workspaces/default/defect-style/overrides', { titlePattern: '{component} bug' })).status).toBe(400);
    expect((await api('PUT', '/api/workspaces/default/defect-style/overrides', { titlePattern: '{who} {problem}' })).status).toBe(400);
    const o = await api('PUT', '/api/workspaces/default/defect-style/overrides', { titlePattern: '{prefix} {area}: {problem}', titlePrefix: '[E2E]', alwaysLabels: ['found by automation'], defaultPriority: 'Medium', conventions: ['Name the user role'] });
    expect(o.status, JSON.stringify(o.json)).toBe(200);
    expect(o.json.style.title.pattern).toBe('{prefix} {area}: {problem}');
    expect(o.json.style.labels.always).toContain('found-by-automation');
    const e = await failedRun('Login again');
    const d = (await api('POST', `/api/runs/${e.id}/defect-draft`, { useAi: false })).json.draft;
    expect(d.summary).toBe('[E2E] Login again: h1 does not read “Dashboard”');
    expect(d.fields.labels).toContain('found-by-automation');
    expect((await api('POST', `/api/defect-drafts/${d.id}/file`, { integrationId: 'nope' })).status).toBe(400);
    expect((await api('POST', `/api/defect-drafts/${d.id}/file`, { integrationId, summary: '' })).status).toBe(400);
    expect((await api('GET', '/api/defect-drafts/nope')).status).toBe(404);

    // Jira Data Center: offset paging on /rest/api/2/search and a bearer token
    const dc = await api('POST', '/api/workspaces/default/integrations', { kind: 'jira', name: 'DC', config: { baseUrl: `http://127.0.0.1:${jiraPort}/dc`, projectKey: 'SHOP', authType: 'datacenter' }, secrets: { apiToken: 'pat-1' } });
    const r = await api('POST', '/api/workspaces/default/defect-style/learn', { integrationId: dc.json.id, jql: 'project = SHOP AND labels = web', limit: 7, useAi: false });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const dcHits = hits.filter((h) => h.path.startsWith('/dc/rest/api/2/search'));
    expect(dcHits.map((h) => new URL(h.path, 'http://x').searchParams.get('startAt'))).toEqual(['0', '5']);
    expect(dcHits[0].headers.authorization).toBe('Bearer pat-1');
    expect(r.json.counts).toMatchObject({ issues: 7, corrections: 1 }); // corrections survive a re-learn

    expect((await api('DELETE', '/api/workspaces/default/defect-style')).status).toBe(200);
    expect((await api('GET', '/api/workspaces/default/defect-style')).json.learned).toBe(false);
  });
});

test('automatic Jira alerts use the team style for real failures, and fall back to plain fields when Jira rejects one', async () => {
  const calls: Array<{ path: string; body: any }> = [];
  let reject = false;
  const fake = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : undefined;
      calls.push({ path: req.url!, body });
      if (reject && body?.fields?.priority) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ errors: { priority: 'not valid' } })); return; }
      res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ key: 'SHOP-9' }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const port = (fake.address() as { port: number }).port;
  try {
    const http = createHttpClient({ allowedHosts: [`127.0.0.1:${port}`] });
    const state = new Map<string, any>();
    const alert = { id: 'a1', kind: 'test.failed', workspace: { id: 'w', name: 'Shop' }, title: 'x', tests: [{ testId: 't1', testName: 'Login', outcome: 'failed', runId: 'r1', source: 'ci', attempts: 1, durationMs: 1 }], heals: [], links: {}, source: 'ci' } as unknown as Alert;
    const target = { integration: { id: 'i' } as any, config: { baseUrl: `http://127.0.0.1:${port}/j`, projectKey: 'SHOP', email: 'a@b.c', labels: 'nightly' }, secrets: { apiToken: 't' } };
    const styled = { summary: '[Login] Login - heading is wrong', description: 'h3. Steps to Reproduce\n# Open', fields: { issueType: 'Bug', priority: 'High', severity: 'S2', labels: ['regression'], components: ['Login'] }, severityField: 'customfield_10050' };
    const ctx = { http, state: { get: (k: string) => state.get(k), set: (k: string, v: any) => state.set(k, v) }, styledIssue: () => styled };
    const r = await jiraProvider.send(alert, target, ctx);
    expect(r.ok, r.detail).toBe(true);
    expect(calls[0].body.fields).toMatchObject({ summary: '[Login] Login - heading is wrong', priority: { name: 'High' }, components: [{ name: 'Login' }], labels: ['healwright', 'regression', 'nightly'], customfield_10050: { value: 'S2' } });

    reject = true; state.clear(); calls.length = 0;
    const r2 = await jiraProvider.send(alert, target, ctx);
    expect(r2.ok, r2.detail).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].body.fields.priority).toBeUndefined();
    expect(calls[1].body.fields.summary).toBe('[Login] Login - heading is wrong');
  } finally { await new Promise((r) => fake.close(r)); }
});

test('studio pages: learn from pasted examples, draft in team style, edit and copy', async ({ page, context }) => {
  test.setTimeout(90_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'defect-style-ui');
  rmSync(dataDir, { recursive: true, force: true });
  const s = await startServer({ port: 0, dataDir, ai: null, rateLimit: false });
  const b = `http://localhost:${s.port}`;
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: b });
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.goto(b + '/#/defects');
    await expect(page.getByTestId('defects-page')).toBeVisible();
    await expect(page.getByTestId('defects-empty')).toBeVisible();
    await page.getByTestId('defects-examples').fill(TEAM_ISSUES.map((i) => `${i.fields.summary}\n${i.fields.description}\nPriority: ${i.fields.priority.name}\nLabels: ${i.fields.labels.join(', ')}\nComponents: ${i.fields.components[0].name}`).join('\n---\n'));
    await page.getByTestId('defects-learn-examples').click();
    await expect(page.getByTestId('defects-notice')).toContainText('Learned from 7 pasted defects');
    await expect(page.getByTestId('defects-title-pattern')).toHaveText('[{component}] {area} - {problem}');
    await expect(page.getByTestId('defects-sections').locator('li')).toHaveCount(4);
    await expect(page.getByTestId('defects-labels')).toContainText('regression, web');
    await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/defect-style.png') });

    // a failing run, then the draft in team style on the Bug reports page
    const css = (sel: string, tag = 'input', name?: string): ElementTarget => ({ tagName: tag, accessibleName: name, selectors: [{ strategy: 'css', value: sel, score: 50 }] });
    const st = (a: Record<string, unknown>) => ({ id: 'a' + Math.random().toString(36).slice(2, 8), timestamp: 0, pageAlias: 'page', metadata: { url: `${b}/fixtures/login.html` }, ...a });
    const t = await (await fetch(`${b}/api/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Login', actions: [
      st({ type: 'navigate', url: `${b}/fixtures/login.html` }), st({ type: 'fill', target: css('#u'), value: 'test-user' }),
      st({ type: 'click', target: css('button[type=submit]', 'button', 'Login') }), st({ type: 'assert', target: css('h1', 'h1'), assertion: { kind: 'hasText', expected: 'Dashboard' } }),
    ] }) })).json() as TestCase;
    const run = await (await fetch(`${b}/api/tests/${t.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ options: { stepTimeoutMs: 1500, stepRetries: 0 } }) })).json() as { executionId: string };
    await expect.poll(async () => ((await (await fetch(`${b}/api/executions/${run.executionId}`)).json()) as Execution).status, { timeout: 30_000 }).toBe('failed');
    await page.goto(`${b}/?page=bugs&run=${run.executionId}`);
    await page.getByTestId('bug-team-style').click();
    await expect(page.getByTestId('draft-review')).toBeVisible();
    await expect(page.getByTestId('draft-summary')).toHaveValue('[Login] Login - h1 does not read “Dashboard”');
    await expect(page.getByTestId('draft-description')).toHaveValue(/h3\. Steps to Reproduce\n# Open /);
    await expect(page.getByTestId('draft-components')).toHaveValue('Login');
    await page.getByTestId('draft-priority').fill('Highest');
    await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/defect-draft.png') });
    await page.getByTestId('draft-copy').click();
    await expect(page.getByTestId('draft-done')).toContainText('Learned from your edits: Priority');
    expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toMatch(/^\[Login\] Login - h1 does not read/);
    await page.goto(b + '/#/defects');
    await expect(page.getByTestId('defects-corrections')).toContainText('Highest');
  } finally { await s.close(); }
});
