/**
 * Branded browsers: Chromium replays in installed Google Chrome or Microsoft
 * Edge (stable, beta, dev, canary) instead of Playwright's Chromium, in the
 * studio and in CI, with the browser and its version kept on every run.
 * Real runs use whichever channels are installed (GitHub's Ubuntu runners
 * have Chrome and Edge); the rest is checked with fake install paths.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bootServer, TMP } from './helpers.js';
import { main } from '../src/cli/main.js';
import { channelInfo, channelPaths, playwrightVersion } from '../src/recorder/browser.js';
import { runFromExecution } from '../src/insights/history.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import type { Action, BrowserChannel, Execution, TestCase } from '../src/model/actions.js';

const DIR = path.join(TMP, 'channels');
const installed = channelInfo().filter((c) => c.installed).map((c) => c.channel);

let ctx: Awaited<ReturnType<typeof bootServer>>;
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  ctx = await bootServer('channels');
});
test.afterAll(async () => { await ctx.server.close(); });

async function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: DIR, env: { PATH: process.env.PATH, ...env } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const titleTest = (base: string): TestCase => ({
  id: 'ch-title', name: 'Title check', projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {},
  actions: [
    { id: 'n', type: 'navigate', url: `${base}/search.html`, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } },
    { id: 't', type: 'assert', assertion: { kind: 'title', expected: 'Search' }, timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/search.html` } },
  ] as Action[],
});

test('install locations per OS, and detection', () => {
  expect(channelPaths('chrome', 'linux')).toEqual(['/opt/google/chrome/chrome']);
  expect(channelPaths('msedge-beta', 'linux')).toEqual(['/opt/microsoft/msedge-beta/msedge']);
  expect(channelPaths('chrome-canary', 'darwin')).toEqual(['/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary']);
  expect(channelPaths('msedge', 'win32', { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }))
    .toEqual(['C:\\Users\\a\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']);
  expect(channelPaths('chrome-canary', 'win32', { LOCALAPPDATA: 'L:' })).toEqual(['L:\\Google\\Chrome SxS\\Application\\chrome.exe']);
  const fake = channelInfo((p) => p === '/opt/microsoft/msedge-dev/msedge', 'linux');
  expect(fake.filter((c) => c.installed).map((c) => c.channel)).toEqual(['msedge-dev']);
  expect(fake.find((c) => c.channel === 'msedge-dev')!.label).toBe('Microsoft Edge Dev');
  expect(playwrightVersion()).toMatch(/^\d+\.\d+\.\d+/);
});

test('studio API: lists channels and the Playwright version, and rejects bad channel runs', async () => {
  const api = `http://localhost:${ctx.server.port}/api`;
  const status = await (await fetch(`${api}/status`)).json() as { channels: Array<{ channel: string; installed: boolean }>; playwright: string };
  expect(status.channels.map((c) => c.channel)).toContain('msedge');
  expect(status.playwright).toBe(playwrightVersion());
  const t = await (await fetch(`${api}/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(titleTest(ctx.base)) })).json() as TestCase;
  const run = (options: object) => fetch(`${api}/tests/${t.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ options }) });
  let r = await run({ channel: 'opera' });
  expect(r.status).toBe(400);
  expect((await r.json()).error).toMatch(/channel must be one of chrome/);
  r = await run({ browser: 'firefox', channel: 'chrome' });
  expect(r.status).toBe(400);
  const missing = channelInfo().find((c) => !c.installed);
  if (missing) {
    r = await run({ channel: missing.channel });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain(`${missing.label} is not installed`);
  }
});

test('CLI: --channel is checked before anything runs', async () => {
  let r = await cli(['run', 'x.json', '--channel', 'netscape']);
  expect(r.code).toBe(2);
  expect(r.err).toContain('Unknown --channel "netscape"');
  r = await cli(['run', 'x.json', '--browser', 'firefox', '--channel', 'chrome']);
  expect(r.code).toBe(2);
  expect(r.err).toContain('needs chromium in --browser');
  r = await cli(['browsers']);
  expect(r.code).toBe(0);
  expect(r.out).toContain(`Playwright ${playwrightVersion()}`);
  expect(r.out).toMatch(/msedge-canary +Microsoft Edge Canary/);
});

for (const channel of ['chrome', 'msedge'] as BrowserChannel[]) {
  test(`a real replay in ${channel}: studio and CI keep the channel and its version`, async () => {
    test.skip(!installed.includes(channel), `${channel} is not installed here`);
    // Engine directly
    const ex = await new ReplayEngine(titleTest(ctx.base), { channel, stepTimeoutMs: 10_000 }, { artifactsDir: path.join(DIR, 'artifacts') }).run();
    expect(ex.status, JSON.stringify(ex.steps)).toBe('passed');
    expect(ex.channel).toBe(channel);
    expect(ex.browserVersion).toMatch(/^\d+\./);
    expect(ex.logs.map((l) => l.message).join('\n')).toMatch(channel === 'chrome' ? /Replaying in Google Chrome \d+/ : /Replaying in Microsoft Edge \d+/);
    const rec = runFromExecution({ ...ex, workspaceId: 'w' } as Execution, titleTest(ctx.base));
    expect(rec).toMatchObject({ channel, browserVersion: ex.browserVersion });

    // CLI
    writeFileSync(path.join(DIR, 'title.json'), JSON.stringify(titleTest(ctx.base)));
    const r = await cli(['run', 'title.json', '--channel', channel, '--report-dir', 'report']);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toMatch(channel === 'chrome' ? /chromium: Google Chrome/ : /chromium: Microsoft Edge/);
    const report = JSON.parse(readFileSync(path.join(DIR, 'report/results.json'), 'utf8'));
    expect(report.options.channel).toBe(channel);
    expect(report.tests[0].channel).toBe(channel);
    expect(report.tests[0].attempts[0].browserVersion).toMatch(/^\d+\./);
  });
}
