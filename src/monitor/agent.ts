import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProbe } from './probe.js';
import { browserInfo } from '../recorder/browser.js';
import type { BrowserNetworkPolicy } from '../net/browserGuard.js';
import type { MonitorIteration, MonitorJob } from './types.js';

/**
 * The regional runner: `healwright agent --server https://studio --token hwa_…`.
 *
 * It only connects out (HTTPS long polls), so it runs behind NAT and
 * firewalls: a VM in another cloud region, a container in a customer's data
 * centre, a laptop in an office. It takes jobs for its location, waits for
 * the run's shared start time, runs the iterations with the same probe the
 * studio uses, and streams them back.
 */
export interface AgentOptions {
  server: string;
  token: string;
  /** Monitor jobs at once. Default 2. */
  maxJobs?: number;
  /** Iterations this machine runs at once, per job (the studio clamps jobs to it). Default 20. */
  maxConcurrency?: number;
  /** What probes may reach. Default: anything but cloud metadata (the agent is on your own network on purpose). */
  network?: BrowserNetworkPolicy;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  /** Longest poll (ms). Default 25 s. */
  pollMs?: number;
  /** For tests: wait between failed polls. */
  retryDelaysMs?: number[];
  fetch?: typeof fetch;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VERSION = (() => { try { return String(JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version); } catch { return 'dev'; } })();

export class AgentAuthError extends Error {}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => {
  if (signal?.aborted) return r();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); r(); }
  signal?.addEventListener('abort', done, { once: true });
});

/** Runs until the signal aborts. Rejects with AgentAuthError when the token is refused. */
export async function runAgent(o: AgentOptions): Promise<void> {
  const base = o.server.replace(/\/+$/, '');
  const log = o.log ?? ((m: string) => console.log(`[${new Date().toISOString()}] ${m}`));
  const f = o.fetch ?? fetch;
  const browser = (() => { try { return browserInfo().some((b) => b.name === 'chromium' && b.installed); } catch { return false; } })();
  const headers = { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' };
  const info = { version: VERSION, hostname: os.hostname(), platform: `${process.platform}-${process.arch}`, browser, maxConcurrency: o.maxConcurrency ?? 20 };
  const delays = o.retryDelaysMs ?? [1000, 2000, 5000, 10_000, 30_000];
  let announced = false;

  const post = async (p: string, body: unknown, signal?: AbortSignal) => {
    const res = await f(`${base}${p}`, { method: 'POST', headers, body: JSON.stringify(body), signal });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    if (res.status === 401) throw new AgentAuthError(String(json.error ?? 'The studio refused the agent token'));
    return { status: res.status, json };
  };

  const runJob = async (incoming: MonitorJob, received: number) => {
    let job = incoming;
    // Our clock minus the studio's: the job's start time is on the studio's clock.
    const clockSkewMs = Math.round(received - job.serverNow);
    if (o.maxConcurrency && job.load.concurrency > o.maxConcurrency) job = { ...job, load: { ...job.load, concurrency: o.maxConcurrency } };
    const abort = new AbortController();
    const stop = () => abort.abort();
    o.signal?.addEventListener('abort', stop, { once: true });
    let buf: MonitorIteration[] = [];
    let flushing = Promise.resolve();
    const flush = () => {
      if (!buf.length) return flushing;
      const send = buf; buf = [];
      flushing = flushing.then(async () => {
        try {
          const r = await post(`/api/monitor-agent/jobs/${encodeURIComponent(job.jobId)}/progress`, { iterations: send, clockSkewMs });
          if (r.status === 410) { log(`${job.monitorName}: the studio ended this run (${String(r.json.error ?? 'gone')})`); abort.abort(); }
        } catch (e) { if (e instanceof AgentAuthError) abort.abort(); /* progress is best-effort: the result carries everything */ }
      });
      return flushing;
    };
    const timer = setInterval(() => void flush(), 1000);
    const work = mkdtempSync(path.join(os.tmpdir(), 'hw-agent-'));
    log(`${job.monitorName}: ${job.load.iterations} iterations, ${job.load.concurrency} at a time, starting in ${Math.max(0, Math.round((job.startAt + clockSkewMs - Date.now()) / 1000))} s`);
    let iterations: MonitorIteration[] = [];
    let error: string | undefined;
    try {
      iterations = await runProbe(job, {
        network: o.network, signal: abort.signal, clockSkewMs, workDir: work,
        onIteration: (it) => { buf.push(it); if (buf.length >= 25) void flush(); },
      });
    } catch (e) { error = `The agent could not run it: ${(e as Error).message}`; }
    finally { clearInterval(timer); rmSync(work, { recursive: true, force: true }); o.signal?.removeEventListener('abort', stop); }
    await flush();
    if (abort.signal.aborted && !o.signal?.aborted) return;
    if (o.signal?.aborted) error ??= 'The agent was stopped';
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const r = await post(`/api/monitor-agent/jobs/${encodeURIComponent(job.jobId)}/result`, { iterations, clockSkewMs, ...(error ? { error } : {}) });
        const ok = iterations.filter((x) => x.ok).length;
        if (r.status < 300) log(`${job.monitorName}: done, ${ok}/${iterations.length} passed`);
        else log(`${job.monitorName}: the studio did not take the result (${r.status}: ${String(r.json.error ?? '')})`);
        return;
      } catch (e) {
        if (e instanceof AgentAuthError) throw e;
        await sleep(delays[Math.min(attempt, delays.length - 1)], o.signal);
      }
    }
  };

  const poller = async (n: number) => {
    let fails = 0;
    while (!o.signal?.aborted) {
      let res: { status: number; json: Record<string, unknown> };
      const ctl = new AbortController();
      const stop = () => ctl.abort();
      o.signal?.addEventListener('abort', stop, { once: true });
      try {
        res = await post('/api/monitor-agent/poll', { ...info, waitMs: o.pollMs ?? 25_000 }, ctl.signal);
      } catch (e) {
        if (e instanceof AgentAuthError) throw e;
        if (o.signal?.aborted) return;
        const wait = delays[Math.min(fails++, delays.length - 1)];
        if (n === 0) log(`Cannot reach ${base} (${(e as Error).message}); trying again in ${Math.round(wait / 1000)} s`);
        await sleep(wait, o.signal);
        continue;
      } finally { o.signal?.removeEventListener('abort', stop); }
      const received = Date.now();
      if (res.status >= 400) {
        const wait = delays[Math.min(fails++, delays.length - 1)];
        if (n === 0) log(`The studio answered ${res.status}: ${String(res.json.error ?? '')}`);
        await sleep(wait, o.signal);
        continue;
      }
      fails = 0;
      if (!announced && n === 0) {
        const loc = res.json.location as { name?: string; region?: string } | undefined;
        log(`Connected to ${base} as location "${loc?.name ?? '?'}"${loc?.region ? ` (${loc.region})` : ''}. Waiting for monitor runs.${browser ? '' : ' No Chromium here: page and test monitors will fail (run "npx playwright install chromium").'}`);
        announced = true;
      }
      if (res.json.paused) { await sleep(10_000, o.signal); continue; }
      const job = res.json.job as MonitorJob | null;
      if (job) await runJob(job, received);
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, o.maxJobs ?? 2) }, (_, i) => poller(i)));
}
