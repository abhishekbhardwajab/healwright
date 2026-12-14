import type { Execution, StepResult } from '../model/actions.js';
import type { HttpClient } from '../integrations/http.js';
import { CATEGORY_LABEL, type Triage } from '../triage/types.js';
import { applyDecisions, knownIssueAt, newAt, visible, type DecisionBook } from './book.js';
import { fingerprint, maskLogMessage } from './fingerprint.js';
import { LOG_LIMITS, LogSourceError, type LogConnector, type LogEntry, type LogFinding, type LogLevel, type LogTarget, type RunLogs } from './types.js';

/** A source ready to query: connector, opened secrets and settings. */
export interface ReadySource {
  id: string;
  name: string;
  kind: string;
  connector: LogConnector;
  target: LogTarget;
  query: string;
  minLevel: LogLevel;
  padBeforeMs: number;
  padAfterMs: number;
}

export interface CollectOptions {
  book: DecisionBook;
  http: HttpClient;
  /** Masks the run's own secrets (SecretVault.mask) in log lines. */
  mask?: (s: string) => string;
  /** Clock skew allowed between this machine and the app's servers. Default 2 s. */
  skewMs?: number;
  /** Wait for late log lines (ingestion delay) up to this long after the run, capped by each source's padAfter. Default 10 s. */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The step a log line was written during: the last step that had started, if the line is not long after it ended. */
export function stepAt(ts: number, steps: StepResult[], skewMs: number): number | undefined {
  const started = steps.filter((s) => s.startedAt !== undefined);
  const end = (s: StepResult) => s.startedAt! + (s.durationMs ?? 0);
  // Inside a step's own time: that step (the latest one, if steps overlap).
  const inside = [...started].reverse().find((s) => s.startedAt! <= ts && ts <= end(s));
  if (inside) return inside.index;
  // Before the first step: written before the run (padding), or by another run.
  if (!started.length || ts < started[0].startedAt!) return undefined;
  // Between steps: the step before, allowing for clock skew between this machine and the app's servers.
  let best: StepResult | undefined;
  for (const s of started) if (s.startedAt! <= ts) best = s;
  if (!best) return undefined;
  // After the last step, a line still belongs to it (servers finish work after the browser moves on).
  return ts <= end(best) + skewMs || best === started[started.length - 1] ? best.index : undefined;
}

/**
 * Reads every source for the run's time window, groups the errors by
 * fingerprint, places each next to its step and applies the team's decisions.
 * A source that fails is reported on the run; it never fails the run.
 */
export async function collectRunLogs(ex: Execution, sources: ReadySource[], o: CollectOptions): Promise<RunLogs | undefined> {
  if (!sources.length) return undefined;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const end = ex.finishedAt ?? now();
  // Log pipelines lag a few seconds: wait (briefly) for lines written at the very end of the run.
  const wait = Math.min(o.maxWaitMs ?? 10_000, Math.max(0, ...sources.map((s) => s.padAfterMs))) - (now() - end);
  if (wait > 0) await sleep(wait);
  const skew = o.skewMs ?? 2000;
  const results = await Promise.all(sources.map(async (s) => {
    const from = Math.max(ex.startedAt - s.padBeforeMs, end - LOG_LIMITS.maxWindowMs);
    const to = Math.min(end + s.padAfterMs, now());
    try {
      const entries = await withTimeout(s.connector.search({ from, to, query: s.query, minLevel: s.minLevel, limit: LOG_LIMITS.entriesPerSource }, s.target, o.http), LOG_LIMITS.timeoutMs, s.name);
      return { s, entries, from, to };
    } catch (e) {
      const detail = e instanceof LogSourceError ? e.message : `Could not read ${s.name}: ${(e as Error).message}`;
      return { s, entries: [] as LogEntry[], from, to, detail };
    }
  }));
  const byFp = new Map<string, LogFinding>();
  for (const { s, entries } of results) {
    for (const e of entries) {
      const message = maskLogMessage(o.mask ? o.mask(e.message) : e.message);
      const { fingerprint: fp } = fingerprint(e.message, e.service);
      const cur = byFp.get(fp);
      const step = stepAt(e.ts, ex.steps, skew);
      if (cur) {
        cur.count++;
        // Keep the occurrence that happened during a step (padding can pull in a line from just before the run).
        if (cur.step === undefined && step !== undefined) Object.assign(cur, { ts: e.ts, step, message, ...(e.traceId ? { traceId: e.traceId } : {}) });
        continue;
      }
      byFp.set(fp, {
        fingerprint: fp, ts: e.ts, level: e.level, message, sourceId: s.id, sourceName: s.name, count: 1, status: 'new',
        ...(e.service ? { service: e.service } : {}), ...(e.host ? { host: e.host } : {}), ...(e.traceId ? { traceId: e.traceId } : {}),
        ...(step !== undefined ? { step } : {}),
      });
    }
  }
  const all = [...byFp.values()].sort((a, b) => a.ts - b.ts);
  applyDecisions(all, o.book);
  const { shown, ignored } = visible(all);
  const logs: RunLogs = {
    checkedAt: now(),
    window: { from: Math.min(...results.map((r) => r.from)), to: Math.max(...results.map((r) => r.to)) },
    sources: results.map((r) => ({ id: r.s.id, name: r.s.name, kind: r.s.kind, ok: !r.detail, entries: r.entries.length, ...(r.detail ? { detail: r.detail } : {}) })),
    findings: shown.slice(0, LOG_LIMITS.findingsPerRun),
    ignored,
    ...(shown.length > LOG_LIMITS.findingsPerRun ? { truncated: true } : {}),
  };
  return logs;
}

/** Fingerprint pattern for a finding (what known errors are matched on). */
export const patternOf = (f: Pick<LogFinding, 'message' | 'service'>) => fingerprint(f.message, f.service).pattern;

function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new LogSourceError(`${name} took longer than ${Math.round(ms / 1000)} s; the run is reported without it`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

const short = (s: string, n = 120) => { const l = s.split('\n')[0]; return l.length > n ? l.slice(0, n) + '…' : l; };

/**
 * Lets the server logs sharpen why a run failed: a linked error at the failing
 * step makes it a known issue; a new server error turns an unclear or "behaviour
 * changed" verdict into a likely product bug. Other verdicts gain the log line
 * as evidence. Returns the new triage (or the old one unchanged).
 */
export function triageWithLogs(t: Triage | undefined, logs: RunLogs | undefined, ex: Pick<Execution, 'steps'>, stepNames: string[] = []): Triage | undefined {
  if (!t || !logs?.findings.length || t.category === 'flaky') return t;
  const failed = t.step ?? ex.steps.find((s) => s.status === 'failed' && !s.continued)?.index;
  const where = (f: LogFinding) => `${f.service ? `${f.service}: ` : ''}${short(f.message)}`;
  const stepLabel = (i?: number) => (i === undefined ? 'during the run' : `at step ${i + 1}${stepNames[i] ? ` (${stepNames[i]})` : ''}`);
  const known = failed === undefined ? undefined : knownIssueAt(logs.findings, failed) as LogFinding | undefined;
  if (known) {
    return {
      ...t, category: 'product-bug', confidence: 'high', owner: 'developers',
      headline: `Known issue ${known.issueKey}: ${short(known.message, 90)}`,
      reasons: [`Server log ${stepLabel(known.step)}: ${where(known)}`, `The team linked this error to ${known.issueKey}${known.needsReview ? ' (learned, not reviewed yet)' : ''}`, ...t.reasons].slice(0, 6),
      nextStep: `Already tracked in ${known.issueKey}: wait for the fix, or add this run to the issue. Change the decision on the Server logs page if it no longer applies.`,
      signature: `known:${known.issueKey}`,
      logs: { fingerprint: known.fingerprint, status: 'linked', issueKey: known.issueKey, ...(known.issueUrl ? { issueUrl: known.issueUrl } : {}), ...(known.service ? { service: known.service } : {}) },
    };
  }
  const fresh = newAt(logs.findings, failed) as LogFinding[];
  // The failing step, or the step just before it (the click whose request failed, then the check that noticed).
  const first = fresh.find((f) => f.step === failed) ?? fresh.find((f) => failed !== undefined && f.step === failed - 1) ?? (t.category === 'unknown' ? fresh[0] : undefined);
  if (!first) return t;
  const reason = `Server log ${stepLabel(first.step)}: ${where(first)}${first.count > 1 ? ` (×${first.count})` : ''}`;
  if (t.category === 'unknown' || t.category === 'assertion' || t.category === 'performance') {
    return {
      ...t, category: 'product-bug', confidence: first.step === failed ? 'high' : 'medium', owner: 'developers',
      headline: `Server error${first.service ? ` in ${first.service}` : ''}: ${short(first.message, 90)}`,
      reasons: [reason, `Before the logs were read this looked like: ${CATEGORY_LABEL[t.category]} (${t.headline})`, ...t.reasons].slice(0, 6),
      nextStep: 'File a bug with the log line and trace id, or decide on the Server logs page that this error is known, noise or expected.',
      signature: `log:${first.fingerprint}`,
      logs: { fingerprint: first.fingerprint, status: 'new', ...(first.service ? { service: first.service } : {}) },
    };
  }
  if (t.category === 'product-bug') {
    return { ...t, reasons: [reason, ...t.reasons].slice(0, 6), logs: { fingerprint: first.fingerprint, status: 'new', ...(first.service ? { service: first.service } : {}) } };
  }
  // Element not found, data clash, environment: the log line is extra evidence, not the verdict.
  return { ...t, reasons: [...t.reasons, reason].slice(0, 6) };
}
