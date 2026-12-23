/**
 * healwright mcp-server: the real command started by the official MCP SDK
 * client, the way Claude Code, Cursor and VS Code start it.
 */
import { test, expect } from '@playwright/test';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bootServer, ROOT, TMP } from './helpers.js';
import { main } from '../src/cli/main.js';
import { FileSource } from '../src/ci/sources.js';
import { runSuite, exitCodeFor } from '../src/ci/runner.js';
import { DRAFT_REASON, draftTest, type DraftStep } from '../src/mcpserver/draft.js';
import type { TestCase } from '../src/model/actions.js';

const DIR = path.join(TMP, 'mcp-server');
const LOGIN = 'sign-in-and-see-the-dashboard.json';
let ctx: Awaited<ReturnType<typeof bootServer>>;
let origin: string;

// Real browser runs, some failing on purpose after their waits.
test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  ctx = await bootServer('mcp-server');
  origin = new URL(ctx.base).origin;
});
test.afterAll(async () => { await ctx?.server.close(); });

function project(name: string) {
  const cwd = path.join(DIR, name);
  mkdirSync(cwd, { recursive: true });
  cpSync(path.join(ROOT, 'examples/healwright-tests'), path.join(cwd, 'healwright-tests'), { recursive: true });
  return cwd;
}

async function connect(cwd: string, args: string[] = [], env: Record<string, string> = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin/healwright.mjs'), 'mcp-server', ...args], cwd, stderr: 'pipe', env: { PATH: process.env.PATH!, ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}), HOME: process.env.HOME ?? '', ...env } });
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(transport);
  const call = async (name: string, a: Record<string, unknown> = {}, onprogress?: (p: { message?: string }) => void) => {
    const r = await client.callTool({ name, arguments: a }, undefined, { timeout: 60_000, ...(onprogress ? { onprogress } : {}) });
    const content = r.content as Array<{ type: string; text?: string; data?: string }>;
    return { text: content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), images: content.filter((c) => c.type === 'image'), isError: !!r.isError };
  };
  return { client, call, close: () => client.close() };
}

test('an agent lists, reads and runs tests, and sees why one failed', async () => {
  const cwd = project('run');
  // A copy of the sign-in test whose check no longer fits the app.
  const file = path.join(cwd, 'healwright-tests', LOGIN);
  const good = JSON.parse(readFileSync(file, 'utf8')) as TestCase;
  const bad = structuredClone(good);
  bad.id = 'bad-title'; bad.name = 'Dashboard has the old title';
  bad.actions.push({ id: 'x', type: 'assert', assertion: { kind: 'title', expected: 'Old title' }, timestamp: 0, pageAlias: 'page', metadata: { url: '' }, timeoutMs: 1000 } as TestCase['actions'][number]);
  writeFileSync(path.join(cwd, 'healwright-tests', 'bad.json'), JSON.stringify(bad));
  const secrets = Object.fromEntries(good.actions.flatMap((a) => (a.type === 'fill' && a.secretVariable ? [[a.secretVariable, 's3cret!']] : [])));

  const a = await connect(cwd, ['--base-url', origin], secrets);
  try {
    expect(a.client.getServerVersion()?.name).toBe('healwright');
    expect(a.client.getInstructions()).toContain('run_tests');
    const { tools } = await a.client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['list_tests', 'get_test', 'run_tests', 'get_failure', 'draft_test']);
    expect(tools.find((t) => t.name === 'list_tests')!.annotations?.readOnlyHint).toBe(true);

    expect((await a.call('list_tests')).text).toContain('3 test(s)');
    expect((await a.call('list_tests', { search: 'cart' })).text).toMatch(/^1 test\(s\)/);
    expect((await a.call('get_test', { test: good.id })).text).toMatch(/1\. .*\n2\. /);
    expect((await a.call('get_test', { test: good.name, format: 'code' })).text).toContain("from '@playwright/test'");
    expect(await a.call('get_test', { test: 'nope' })).toMatchObject({ isError: true, text: expect.stringContaining('list_tests') });

    const seen: string[] = [];
    const r = await a.call('run_tests', { tests: [good.id, 'bad-title'] }, (p) => seen.push(p.message ?? ''));
    expect(r.isError).toBe(false);
    expect(r.text).toContain('run-1: 2 test(s), 1 passed, 1 failed');
    expect(r.text).toContain('Old title');
    expect(r.text).toContain('Likely cause:');
    expect(r.images).toHaveLength(1);
    expect(seen.length).toBeGreaterThan(0);
    const f = await a.call('get_failure', { run: 'run-1', test: 'bad-title' });
    expect(f.text).toContain('[failed]');
    expect(f.images).toHaveLength(1);
    expect(r.text + f.text).not.toContain('s3cret!');

    expect(await a.call('run_tests', { tests: [good.id], base_url: 'https://evil.example' })).toMatchObject({ isError: true, text: expect.stringContaining('--allow-site https://evil.example') });
    expect((await a.call('run_tests', { tests: [] })).isError).toBe(true);
  } finally { await a.close(); }
});

test('an agent drafts a test: it runs, waits in quarantine, and never replaces an approved one', async () => {
  const cwd = project('draft');
  const a = await connect(cwd, ['--base-url', origin]);
  const steps = [
    { do: 'open', url: `${ctx.base}/login.html` },
    { do: 'expect', expect: 'visible', on: { role: 'button', name: 'Login' } },
  ];
  const file = path.join(cwd, 'healwright-tests/drafts/draft-login-page-has-a-button.json');
  try {
    const r = await a.call('draft_test', { name: 'Login page has a button', steps });
    expect(r.text).toContain('Saved draft draft-login-page-has-a-button');
    expect(r.text).toContain('1 passed');
    expect(JSON.parse(readFileSync(file, 'utf8')).quarantine.reason).toBe(DRAFT_REASON);

    // A broken draft is reported, and cannot fail a build.
    const broken = await a.call('draft_test', { name: 'Login page has a button', steps: [steps[0], { do: 'expect', expect: 'title', expected: 'Nope' }] });
    expect(broken.text).toContain('Replaced draft');
    expect(broken.text).toContain('1 failed');
    const report = await runSuite(await new FileSource([file], cwd).load(), { artifactsDir: path.join(cwd, 'art'), stepTimeoutMs: 500 });
    expect(report.totals.failed).toBe(1);
    expect(exitCodeFor(report)).toBe(0);

    // Approved by a person: no longer the agent's to change.
    expect(await main(['quarantine', 'remove', file], { out: () => {}, err: () => {}, cwd, env: {} })).toBe(0);
    const before = readFileSync(file, 'utf8');
    expect(await a.call('draft_test', { name: 'Login page has a button', steps })).toMatchObject({ isError: true, text: expect.stringContaining('approved by a person') });
    expect(readFileSync(file, 'utf8')).toBe(before);
  } finally { await a.close(); }
});

test('read-only and no-drafts take the tools away', async () => {
  const cwd = project('limits');
  for (const [flag, names] of [['--read-only', ['list_tests', 'get_test']], ['--no-drafts', ['list_tests', 'get_test', 'run_tests', 'get_failure']]] as const) {
    const a = await connect(cwd, [flag]);
    try {
      expect((await a.client.listTools()).tools.map((t) => t.name)).toEqual(names);
      await expect(a.client.callTool({ name: 'draft_test', arguments: {} })).rejects.toThrow(/Unknown tool/);
    } finally { await a.close(); }
  }
  expect(existsSync(path.join(cwd, 'healwright-tests/drafts'))).toBe(false);
});

test('draft rules: known sites and secrets only, a check is required, errors name the step', () => {
  const rules = { allowed: (o: string) => o === 'https://app.example', secrets: new Set(['TEST_PASSWORD']) };
  const open: DraftStep = { do: 'open', url: 'https://app.example/login' };
  const check: DraftStep = { do: 'expect', expect: 'url', expected: '/home' };
  const draft = (...steps: DraftStep[]) => draftTest('x', steps, 'draft-x', rules);

  const t = draft(open, { do: 'fill', on: { label: 'Password', css: '#pw' }, secret: 'TEST_PASSWORD' }, { do: 'click', on: { role: 'button', name: 'Sign in' } }, check);
  expect(t.actions.map((a) => a.type)).toEqual(['navigate', 'fill', 'click', 'assert']);
  expect(t.actions[1]).toMatchObject({ secretVariable: 'TEST_PASSWORD', target: { selectors: [{ strategy: 'label' }, { strategy: 'css' }] } });
  expect(t.actions[3]).toMatchObject({ assertion: { kind: 'url', expected: 'https://app.example/home' } });

  expect(() => draft(check)).toThrow(/Step 1 must open a page/);
  expect(() => draft(open)).toThrow(/checks nothing/);
  expect(() => draft({ do: 'open', url: 'https://evil.example' }, check)).toThrow(/--allow-site https:\/\/evil.example/);
  expect(() => draft({ do: 'open', url: 'file:///etc/passwd' }, check)).toThrow(/not a site/);
  expect(() => draft({ do: 'open', url: 'https://app.example/${secret.X}' }, check)).toThrow(/secret|variables/);
  expect(() => draft(open, { do: 'open', url: '//evil.example/x' }, check)).toThrow(/not a site/);
  expect(() => draft(open, { do: 'fill', on: { label: 'Name' }, secret: 'AWS_SECRET_ACCESS_KEY' }, check)).toThrow(/not used by any existing test/);
  expect(() => draft(open, { do: 'fill', on: { label: 'Name' }, value: '${secret.AWS_SECRET_ACCESS_KEY}' }, check)).toThrow(/Step 2 \(fill\)/);
  expect(() => draft(open, { do: 'click' }, check)).toThrow(/Step 2 \(click\): "on" is missing/);
  expect(() => draft(open, { do: 'click', on: {} }, check)).toThrow(/how to find the element/);
});

test('wrong options are configuration errors', async () => {
  const run = async (...args: string[]) => { const err: string[] = []; return { code: await main(['mcp-server', ...args], { out: () => {}, err: (s) => err.push(s), cwd: DIR, env: {} }), err: err.join('\n') }; };
  expect(await run('missing-folder')).toMatchObject({ code: 2, err: expect.stringContaining('not found') });
  expect(await run('--allow-site', 'ftp://x')).toMatchObject({ code: 2 });
  expect(await run('--data-dir', 'a', '--server', 'http://x')).toMatchObject({ code: 2 });
});
