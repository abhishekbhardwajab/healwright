/**
 * npm run parallel-load: how many tests can run at the same time, reliably?
 *
 * Three ways tests run in parallel, each measured at rising levels of
 * parallelism (--levels 1,2,4,8,...):
 *
 *   cli     `healwright run --workers N` (the runner, in this process)
 *   studio  N runs started at once through the studio API (POST /api/tests/:id/run)
 *   grid    N WebDriver clients at once on the /wd/hub grid (each a real browser)
 *
 * Each level runs `rounds` x N copies of a 5-step sign-in test on the bundled
 * demo site. A level is "reliable" when every run passed, none timed out and
 * none was refused. Reports throughput, run time percentiles, refusals, the
 * server's event-loop delay and the machine's memory.
 *
 *   npm run parallel-load -- --mode cli --levels 1,4,8,16,32
 *   npm run parallel-load -- --mode studio --levels 2,4,8 --max-executions 8
 *   npm run parallel-load -- --mode grid --levels 4,8 --json out.json
 */
import express from 'express';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { TestCase } from '../src/model/actions.js';
import { runSuite } from '../src/ci/runner.js';
import { startServer, type ServerConfig } from '../src/server/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'cli' },
    levels: { type: 'string', default: '1,2,4,8,16' },
    rounds: { type: 'string', default: '2' },
    'max-executions': { type: 'string' },
    'grid-max': { type: 'string' },
    'step-timeout': { type: 'string', default: '15000' },
    json: { type: 'string' },
    label: { type: 'string', default: '' },
    browser: { type: 'string', default: 'chrome' },
  },
});
const MODE = values.mode as 'cli' | 'studio' | 'grid';
const LEVELS = values.levels!.split(',').map(Number).filter((n) => n > 0);
const ROUNDS = Number(values.rounds);
const STEP_TIMEOUT = Number(values['step-timeout']);

const pct = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const memUsedMb = () => {
  try {
    const m = readFileSync('/proc/meminfo', 'utf8');
    const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(m)?.[1] ?? 0);
    return Math.round((kb('MemTotal') - kb('MemAvailable')) / 1024);
  } catch { return Math.round((os.totalmem() - os.freemem()) / 1048576); }
};

function step(i: number, type: string, extra: Record<string, unknown>, url: string) {
  return { id: `s${i}`, type, timestamp: i, pageAlias: 'page', metadata: { url }, ...extra };
}
const sel = (tag: string, label: string) => ({ tagName: tag, selectors: [{ strategy: 'label', value: label, score: 90 }] });
export function signInTest(id: string, base: string): TestCase {
  const url = `${base}/login.html`;
  return {
    id, name: `Sign in ${id}`, projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1280, height: 800 }, variables: { user: 'test-user' },
    actions: [
      step(0, 'navigate', { url }, url),
      step(1, 'fill', { target: sel('input', 'Username'), value: '${user}' }, url),
      step(2, 'fill', { target: sel('input', 'Password'), value: 's3cret!' }, url),
      step(3, 'click', { target: { tagName: 'BUTTON', selectors: [{ strategy: 'role', value: 'button', score: 90, options: { name: 'Login' } }] } }, url),
      step(4, 'assert', { assertion: { kind: 'url', expected: 'dashboard', regex: true } }, url),
    ],
  } as unknown as TestCase;
}

interface LevelResult {
  mode: string; level: number; runs: number; passed: number; failed: number; refused: number; timedOut: number;
  wallMs: number; runsPerMin: number; p50Ms: number; p95Ms: number; maxMs: number;
  eventLoopP99Ms: number; memPeakMb: number; memBaseMb: number; reliable: boolean; errors: string[];
}

async function measure(level: number, body: (sample: () => void) => Promise<{ durations: number[]; passed: number; failed: number; refused: number; timedOut: number; errors: string[] }>): Promise<LevelResult> {
  const h = monitorEventLoopDelay({ resolution: 10 });
  const memBase = memUsedMb();
  let memPeak = memBase;
  const sample = () => { memPeak = Math.max(memPeak, memUsedMb()); };
  const timer = setInterval(sample, 250);
  h.enable();
  const t0 = performance.now();
  const r = await body(sample);
  const wall = performance.now() - t0;
  h.disable();
  clearInterval(timer);
  const runs = r.passed + r.failed + r.refused + r.timedOut;
  const res: LevelResult = {
    mode: MODE, level, runs, passed: r.passed, failed: r.failed, refused: r.refused, timedOut: r.timedOut,
    wallMs: Math.round(wall), runsPerMin: Math.round((r.passed / wall) * 60_000), p50Ms: pct(r.durations, 50), p95Ms: pct(r.durations, 95), maxMs: pct(r.durations, 100),
    eventLoopP99Ms: Math.round(h.percentile(99) / 1e6), memPeakMb: memPeak, memBaseMb: memBase,
    reliable: r.passed === runs && runs > 0, errors: [...new Set(r.errors)].slice(0, 5),
  };
  console.log(`${MODE} x${String(level).padStart(3)}: ${res.passed}/${runs} passed, ${res.failed} failed, ${res.refused} refused, ${res.timedOut} timed out | ${res.runsPerMin} runs/min | p50 ${res.p50Ms} ms, p95 ${res.p95Ms} ms | loop p99 ${res.eventLoopP99Ms} ms | mem ${res.memBaseMb}->${res.memPeakMb} MB | ${res.reliable ? 'RELIABLE' : 'NOT reliable'}${res.errors.length ? `\n      ${res.errors.join('\n      ')}` : ''}`);
  return res;
}

async function fixtureSite() {
  const app = express();
  app.use(express.static(path.join(ROOT, 'fixtures/site')));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
}

async function cliLevel(level: number, base: string): Promise<LevelResult> {
  const dir = path.join(ROOT, '.tmp', 'parallel-load', `cli-${level}`);
  rmSync(dir, { recursive: true, force: true });
  const loaded = Array.from({ length: level * ROUNDS }, (_, i) => ({ test: signInTest(`t${i}`, base), source: `t${i}` }));
  return measure(level, async (sample) => {
    const report = await runSuite(loaded, { artifactsDir: dir, workers: level, retries: 0, stepTimeoutMs: STEP_TIMEOUT, testTimeoutMs: 120_000, screenshots: 'on-failure', onResult: () => sample() });
    const durations = report.tests.map((t) => t.durationMs ?? 0);
    const failed = report.tests.filter((t) => t.outcome !== 'passed');
    return {
      durations, passed: report.tests.length - failed.length, failed: failed.length, refused: 0, timedOut: failed.filter((t) => /timed? ?out|stopped/i.test(t.error ?? '')).length,
      errors: failed.map((t) => (t.error ?? t.outcome).split('\n')[0].slice(0, 160)),
    };
  });
}

async function studioLevel(level: number, base: string): Promise<LevelResult> {
  const dataDir = path.join(ROOT, '.tmp', 'parallel-load', `studio-${level}`);
  rmSync(dataDir, { recursive: true, force: true });
  const maxExecutions = values['max-executions'] ? Number(values['max-executions']) : undefined;
  const cfg: ServerConfig = { port: 0, dataDir, ai: null, rateLimit: false, grid: false, ...(maxExecutions ? { maxExecutions } : {}) };
  const server = await startServer(cfg);
  const api = `http://localhost:${server.port}`;
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(api + p, { method, headers: { 'content-type': 'application/json', origin: api }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) as any };
  };
  const t = (await call('POST', '/api/tests', signInTest('x', base))).json;
  try {
    return await measure(level, async (sample) => {
      const durations: number[] = [];
      let passed = 0, failed = 0, refused = 0, timedOut = 0;
      const errors: string[] = [];
      // `level` clients, each starting `ROUNDS` runs one after the other (like CI jobs hitting the studio).
      await Promise.all(Array.from({ length: level }, async () => {
        for (let r = 0; r < ROUNDS; r++) {
          const t0 = Date.now();
          const s = await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: STEP_TIMEOUT } });
          if (s.status !== 200) { refused++; errors.push(`refused: ${s.json.error}`); continue; }
          for (;;) {
            const e = (await call('GET', `/api/executions/${s.json.executionId}`)).json;
            if (e.status === 'queued' || e.status === 'running') { await new Promise((res) => setTimeout(res, 100)); continue; }
            durations.push(Date.now() - t0);
            sample();
            if (e.status === 'passed') passed++;
            else { failed++; const err = e.steps?.find((x: { error?: string }) => x.error)?.error ?? e.status; errors.push(String(err).split('\n')[0].slice(0, 160)); if (/timeout|stopped/i.test(String(err) + e.status)) timedOut++; }
            break;
          }
        }
      }));
      return { durations, passed, failed: failed - timedOut, refused, timedOut, errors };
    });
  } finally { await server.close(); }
}

async function gridLevel(level: number, base: string): Promise<LevelResult> {
  const dataDir = path.join(ROOT, '.tmp', 'parallel-load', `grid-${level}`);
  rmSync(dataDir, { recursive: true, force: true });
  const max = values['grid-max'] ? Number(values['grid-max']) : undefined;
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: { ...(max ? { maxSessions: max, maxSessionsPerUser: max } : {}), queueTimeoutMs: 120_000, video: false, screenshots: 'errors' } });
  const hub = `http://localhost:${server.port}/wd/hub`;
  const wd = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(hub + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, value: ((await r.json().catch(() => ({}))) as { value: any }).value };
  };
  const E = 'element-6066-11e4-a52e-4f735466cecf';
  try {
    return await measure(level, async (sample) => {
      const durations: number[] = [];
      let passed = 0, failed = 0, refused = 0;
      const errors: string[] = [];
      await Promise.all(Array.from({ length: level }, async () => {
        for (let r = 0; r < ROUNDS; r++) {
          const t0 = Date.now();
          const s = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: values.browser, 'goog:chromeOptions': { args: ['--headless=new'] } } } });
          if (s.status !== 200) { refused++; errors.push(`session: ${s.value?.message ?? s.status}`); continue; }
          const id = s.value.sessionId;
          try {
            const c = (m: string, p: string, b?: unknown) => wd(m, `/session/${id}${p}`, b);
            await c('POST', '/timeouts', { implicit: 5000 });
            await c('POST', '/url', { url: `${base}/login.html` });
            const u = (await c('POST', '/element', { using: 'css selector', value: '#u' })).value[E];
            await c('POST', `/element/${u}/value`, { text: 'test-user' });
            const p = (await c('POST', '/element', { using: 'css selector', value: '#p' })).value[E];
            await c('POST', `/element/${p}/value`, { text: 's3cret!' });
            const b = (await c('POST', '/element', { using: 'css selector', value: 'button[type=submit]' })).value[E];
            await c('POST', `/element/${b}/click`, {});
            let ok = false;
            for (let i = 0; i < 50 && !ok; i++) { ok = /dashboard/.test(String((await c('GET', '/url')).value)); if (!ok) await new Promise((res) => setTimeout(res, 100)); }
            if (ok) passed++; else { failed++; errors.push('did not reach the dashboard'); }
          } catch (e) { failed++; errors.push((e as Error).message.slice(0, 160)); }
          finally { await wd('DELETE', `/session/${id}`); }
          durations.push(Date.now() - t0);
          sample();
        }
      }));
      return { durations, passed, failed, refused, timedOut: 0, errors };
    });
  } finally { await server.close(); }
}

const site = await fixtureSite();
const results: LevelResult[] = [];
console.log(`${MODE}: levels ${LEVELS.join(', ')}, ${ROUNDS} round(s) each; ${os.cpus().length} CPUs, ${Math.round(os.totalmem() / 1073741824)} GB RAM${values.label ? `; ${values.label}` : ''}`);
for (const level of LEVELS) {
  const r = MODE === 'cli' ? await cliLevel(level, site.base) : MODE === 'studio' ? await studioLevel(level, site.base) : await gridLevel(level, site.base);
  results.push(r);
}
await site.close();
const best = results.filter((r) => r.reliable).sort((a, b) => b.level - a.level)[0];
console.log(`Highest reliable level: ${best ? best.level : 'none'}`);
if (values.json) writeFileSync(values.json, JSON.stringify({ at: new Date().toISOString(), label: values.label, mode: MODE, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 1073741824), results }, null, 2));
process.exit(0);
