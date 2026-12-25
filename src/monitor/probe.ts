import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBrowser } from '../recorder/browser.js';
import { blockedReason, guardContext, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { isPrivateAddress } from '../net/address.js';
import { createEngine } from '../replay/engines.js';
import { SecretVault } from '../recorder/secrets.js';
import { describeAction, type TestCase } from '../model/actions.js';
import type { MonitorIteration, MonitorJob, MonitorLoad } from './types.js';

/**
 * Runs one location's share of a monitor run: `load.iterations` iterations,
 * `load.concurrency` at a time, each one timed. The same code runs in the
 * studio (location "local"), in a regional agent, and in
 * `healwright monitor <url>` on someone's laptop, so the numbers mean the
 * same thing everywhere.
 */
export interface ProbeOptions {
  /** What the probe may reach. Default: anything but cloud metadata. */
  network?: BrowserNetworkPolicy;
  signal?: AbortSignal;
  /** Called after each iteration (progress to the studio). */
  onIteration?: (it: MonitorIteration) => void;
  /** This machine's clock minus the studio's (ms): iteration times are reported on the studio's clock. */
  clockSkewMs?: number;
  /** Folder for test run artifacts (screenshots are off, but engines want one). */
  workDir?: string;
  now?: () => number;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/** Waits for the shared start time, then runs every iteration. Returns them in order. */
export async function runProbe(job: Pick<MonitorJob, 'target' | 'load' | 'startAt' | 'variables'>, o: ProbeOptions = {}): Promise<MonitorIteration[]> {
  const now = o.now ?? Date.now;
  const skew = o.clockSkewMs ?? 0;
  // startAt is on the studio's clock; ours is `skew` ahead.
  await sleep(job.startAt + skew - now(), o.signal);
  const load = job.load;
  const one = iterationRunner(job, o);
  const out: MonitorIteration[] = [];
  let next = 0;
  const worker = async (w: number) => {
    let first = true;
    while (!o.signal?.aborted) {
      const i = next++;
      if (i >= load.iterations) return;
      if (!first || (w > 0 && load.intervalMs > 0)) await sleep(first ? Math.round((load.intervalMs * w) / load.concurrency) : load.intervalMs, o.signal);
      first = false;
      if (o.signal?.aborted) return;
      const started = now();
      let it: MonitorIteration;
      try { it = await withTimeout(one(i), load.timeoutMs, o.signal); } catch (e) { it = { i, ok: false, startedAt: started, error: (e as Error).message }; }
      it.i = i;
      it.startedAt = started - skew;
      if (!it.ok && it.finishMs === undefined) it.finishMs = now() - started;
      out.push(it);
      o.onIteration?.(it);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(load.concurrency, load.iterations)) }, (_, w) => worker(w)));
  } finally { await one.close?.(); }
  return out.sort((a, b) => a.i - b.i);
}

class TimeoutError extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new TimeoutError(`Timed out after ${ms} ms`)), ms);
    const abort = () => { clearTimeout(t); reject(new Error('Cancelled')); };
    signal?.addEventListener('abort', abort, { once: true });
    p.then((v) => { clearTimeout(t); signal?.removeEventListener('abort', abort); resolve(v); },
      (e) => { clearTimeout(t); signal?.removeEventListener('abort', abort); reject(e); });
  });
}

type Runner = ((i: number) => Promise<MonitorIteration>) & { close?: () => Promise<void> };

function iterationRunner(job: Pick<MonitorJob, 'target' | 'load' | 'variables'>, o: ProbeOptions): Runner {
  const t = job.target;
  const network = o.network ?? { mode: 'default' };
  if (t.kind === 'http') return (i) => httpIteration(i, t, job.load.timeoutMs, network);
  if (t.kind === 'page') return pageRunner(t, job.load.timeoutMs, network);
  return testRunner(t, job.load.timeoutMs, network, o.workDir);
}

// --- HTTP -------------------------------------------------------------------------------------

/** DNS lookup that refuses private addresses when the policy says so (checked on the address actually used). */
function guardedLookup(policy: BrowserNetworkPolicy, host: string): LookupFunction {
  const allowed = (policy.allowedHosts ?? []).map((h) => h.toLowerCase()).includes(host.toLowerCase());
  return ((hostname: string, options: object, cb: (err: Error | null, address: string | object[], family?: number) => void) => {
    dnsLookup(hostname, options as never, (err, address, family) => {
      if (err) return cb(err, address as string, family);
      const list = Array.isArray(address) ? address as Array<{ address: string }> : [{ address: address as string }];
      if (policy.mode === 'public' && !allowed && list.some((a) => isPrivateAddress(a.address))) {
        return cb(new Error(`${hostname} resolves to a private address, which this location may not reach`), address as string, family);
      }
      cb(null, address as string, family);
    });
  }) as LookupFunction;
}

export async function httpIteration(i: number, t: Extract<MonitorJob['target'], { kind: 'http' }>, timeoutMs: number, policy: BrowserNetworkPolicy): Promise<MonitorIteration> {
  const startedAt = Date.now();
  const why = blockedReason(t.url, policy);
  if (why) return { i, ok: false, startedAt, error: `Blocked: ${why}` };
  let url = new URL(t.url);
  if (policy.mode === 'public' && isIP(url.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(url.hostname.replace(/^\[|\]$/g, ''))
    && !(policy.allowedHosts ?? []).includes(url.hostname)) return { i, ok: false, startedAt, error: `Blocked: ${url.hostname} is a private address` };
  const t0 = performance.now();
  const timings: NonNullable<MonitorIteration['timings']> = {};
  let redirects = 0;
  for (;;) {
    const res = await new Promise<{ status: number; body: string; bytes: number; ttfb: number; total: number; location?: string }>((resolve, reject) => {
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, {
        method: t.method ?? 'GET', headers: { 'user-agent': 'healwright-monitor/1', ...(t.headers ?? {}) }, agent: false, timeout: timeoutMs,
        lookup: guardedLookup(policy, url.hostname),
      }, (r) => {
        const ttfb = performance.now() - t0;
        const chunks: Buffer[] = [];
        let bytes = 0;
        r.on('data', (c: Buffer) => { bytes += c.length; if (bytes <= 2 * 1024 * 1024) chunks.push(c); });
        r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), bytes, ttfb, total: performance.now() - t0, location: r.headers.location }));
        r.on('error', reject);
      });
      req.on('socket', (s) => {
        s.once('lookup', () => { timings.dnsMs ??= round(performance.now() - t0); });
        s.once('connect', () => { timings.connectMs ??= round(performance.now() - t0); });
        s.once('secureConnect', () => { timings.tlsMs ??= round(performance.now() - t0); });
      });
      req.on('timeout', () => req.destroy(new Error(`No answer within ${timeoutMs} ms`)));
      req.on('error', reject);
      if (t.body !== undefined && t.method !== 'GET' && t.method !== 'HEAD') req.write(t.body);
      req.end();
    }).catch((e: Error) => e);
    if (res instanceof Error) return { i, ok: false, startedAt, finishMs: round(performance.now() - t0), timings, error: res.message };
    if (t.followRedirects !== false && res.location && res.status >= 300 && res.status < 400 && redirects < 5) {
      redirects++;
      const nextUrl = new URL(res.location, url);
      const blocked = blockedReason(nextUrl.href, policy);
      if (blocked || (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:')) return { i, ok: false, startedAt, status: res.status, error: `Redirect blocked: ${blocked ?? nextUrl.protocol}` };
      url = nextUrl;
      continue;
    }
    timings.ttfbMs = round(res.ttfb);
    timings.bytes = res.bytes;
    const expected = t.expectStatus?.length ? t.expectStatus.includes(res.status) : res.status >= 200 && res.status < 400;
    const it: MonitorIteration = { i, ok: expected, startedAt, status: res.status, loadMs: round(res.ttfb), finishMs: round(res.total), timings };
    if (!expected) it.error = `HTTP ${res.status}${t.expectStatus?.length ? ` (expected ${t.expectStatus.join(' or ')})` : ''}`;
    else if (t.expectText && !res.body.includes(t.expectText)) { it.ok = false; it.error = `The response does not contain "${t.expectText.slice(0, 80)}"`; }
    return it;
  }
}

const round = (n: number) => Math.round(n * 10) / 10;

// --- page load --------------------------------------------------------------------------------

function pageRunner(t: Extract<MonitorJob['target'], { kind: 'page' }>, timeoutMs: number, policy: BrowserNetworkPolicy): Runner {
  const run: Runner = async (i) => {
    const startedAt = Date.now();
    const why = blockedReason(t.url, policy);
    if (why) return { i, ok: false, startedAt, error: `Blocked: ${why}` };
    const browser = await getBrowser({ browser: 'chromium' });
    // A fresh context each time: no cache or cookies, like a first visit.
    const ctx = await browser.newContext({ ignoreHTTPSErrors: false });
    try {
      await guardContext(ctx, policy);
      const page = await ctx.newPage();
      let bytes = 0;
      page.on('response', (r) => { const l = Number(r.headers()['content-length']); if (Number.isFinite(l)) bytes += l; });
      const t0 = performance.now();
      const resp = await page.goto(t.url, { waitUntil: 'load', timeout: timeoutMs });
      const loadWall = performance.now() - t0;
      const status = resp?.status();
      const nav = await page.evaluate(() => {
        const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        const fcp = performance.getEntriesByName('first-contentful-paint')[0] as PerformanceEntry | undefined;
        return n ? { ttfb: n.responseStart - n.startTime, dcl: n.domContentLoadedEventEnd - n.startTime, load: n.loadEventEnd - n.startTime, dns: n.domainLookupEnd - n.domainLookupStart, connect: n.connectEnd - n.connectStart, fcp: fcp?.startTime } : undefined;
      }).catch(() => undefined);
      const left = Math.max(1000, timeoutMs - (performance.now() - t0));
      if (t.waitFor) await page.locator(t.waitFor).first().waitFor({ state: 'visible', timeout: left });
      else await page.waitForLoadState('networkidle', { timeout: Math.min(left, 15_000) }).catch(() => { /* a page that keeps polling never goes quiet: finish at the cut-off */ });
      const finishMs = round(performance.now() - t0);
      const loadMs = round(nav && nav.load > 0 ? nav.load : loadWall);
      const timings: NonNullable<MonitorIteration['timings']> = { bytes };
      if (nav) {
        timings.ttfbMs = round(nav.ttfb); timings.domContentLoadedMs = round(nav.dcl); timings.dnsMs = round(nav.dns); timings.connectMs = round(nav.connect);
        if (nav.fcp !== undefined) timings.firstPaintMs = round(nav.fcp);
      }
      const it: MonitorIteration = { i, ok: !!status && status < 400, startedAt, status, loadMs, finishMs, timings };
      if (!it.ok) it.error = status ? `HTTP ${status}` : 'The page did not load';
      else if (t.expectText) {
        const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '');
        if (!text.includes(t.expectText)) { it.ok = false; it.error = `The page does not show "${t.expectText.slice(0, 80)}"`; }
      }
      return it;
    } catch (e) {
      return { i, ok: false, startedAt, error: firstLine((e as Error).message) };
    } finally {
      await ctx.close().catch(() => {});
    }
  };
  return run;
}

const firstLine = (s: string) => s.split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? 'Failed';

// --- recorded test ----------------------------------------------------------------------------

function testRunner(t: Extract<MonitorJob['target'], { kind: 'test' }>, timeoutMs: number, network: BrowserNetworkPolicy, workDir?: string): Runner {
  const dir = workDir ?? mkdtempSync(path.join(os.tmpdir(), 'hw-monitor-'));
  const own = !workDir;
  const test: TestCase = t.test;
  const actionStep = t.actionStep ?? Math.max(0, test.actions.findIndex((a) => a.type === 'navigate'));
  const run: Runner = async (i) => {
    const startedAt = Date.now();
    const vault = new SecretVault();
    for (const [k, v] of Object.entries(t.secrets ?? {})) vault.set(k, v);
    for (const [k, v] of Object.entries(t.bound ?? {})) vault.setBound(k, v.value, v.origins);
    const engine = createEngine(test, {
      headless: true, screenshots: 'off', stepRetries: 0, stepTimeoutMs: Math.min(timeoutMs, 30_000), variables: t.variables ?? {},
    }, { artifactsDir: dir, vault, network, fileRoots: [] });
    const timer = setTimeout(() => engine.stop(), timeoutMs);
    try {
      const e = await engine.run();
      const finishMs = (e.finishedAt ?? Date.now()) - e.startedAt;
      const step = e.steps.find((s) => s.index === actionStep);
      const failed = e.steps.find((s) => s.status === 'failed');
      const it: MonitorIteration = {
        i, ok: e.status === 'passed', startedAt, finishMs, loadMs: step?.durationMs,
        steps: e.steps.map((s) => ({ index: s.index, durationMs: s.durationMs, status: s.status })),
      };
      if (!it.ok) it.error = failed ? `Step ${failed.index + 1} (${describeAction(test.actions[failed.index] ?? ({ type: 'step' } as never))}): ${firstLine(failed.error ?? 'failed')}` : firstLine(e.logs.filter((l) => l.level === 'error').pop()?.message ?? `Test ${e.status}`);
      return it;
    } finally { clearTimeout(timer); }
  };
  run.close = async () => { if (own) rmSync(dir, { recursive: true, force: true }); };
  return run;
}

/** Names of a test's steps, for per-step stats. */
export function stepNames(test: TestCase): string[] {
  return test.actions.map((a) => { try { return describeAction(a); } catch { return a.type; } });
}

/** A label for a target in lists and alerts. */
export function targetLabel(t: { kind: string; url?: string; method?: string; testId?: string }, testName?: string): string {
  if (t.kind === 'http') return `${t.method ?? 'GET'} ${t.url}`;
  if (t.kind === 'page') return `Open ${t.url}`;
  return `Test: ${testName ?? t.testId}`;
}

export type { MonitorLoad };
