import type { MonitorIteration, MonitorStats, MonitorThresholds, Percentiles } from './types.js';

/** Nearest-rank percentile of sorted numbers (p in 0-100). */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

const round = (n: number) => Math.round(n * 10) / 10;

export function percentiles(values: number[]): Percentiles | undefined {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return undefined;
  const sum = v.reduce((a, b) => a + b, 0);
  return { min: round(v[0]), avg: round(sum / v.length), p50: round(percentile(v, 50)), p95: round(percentile(v, 95)), p99: round(percentile(v, 99)), max: round(v[v.length - 1]) };
}

/** Stats over a set of iterations (one location, or all of them together). */
export function summarize(its: MonitorIteration[], stepNames?: string[]): MonitorStats {
  const passed = its.filter((x) => x.ok);
  const errors = new Map<string, number>();
  for (const x of its) if (!x.ok) { const m = (x.error ?? 'Failed').split('\n')[0].slice(0, 200); errors.set(m, (errors.get(m) ?? 0) + 1); }
  const starts = its.map((x) => x.startedAt).filter(Number.isFinite);
  const ends = its.map((x) => x.startedAt + (x.finishMs ?? 0)).filter(Number.isFinite);
  const span = starts.length ? (Math.max(...ends) - Math.min(...starts)) / 1000 : 0;
  const out: MonitorStats = {
    count: its.length, passed: passed.length, failed: its.length - passed.length,
    successPct: its.length ? round((passed.length / its.length) * 100) : 0,
  };
  const load = percentiles(passed.map((x) => x.loadMs ?? NaN));
  const finish = percentiles(passed.map((x) => x.finishMs ?? NaN));
  if (load) out.load = load;
  if (finish) out.finish = finish;
  if (span > 0) out.throughput = round(its.length / span);
  if (errors.size) out.errors = [...errors].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([message, count]) => ({ message, count }));
  const byStep = new Map<number, number[]>();
  for (const x of passed) for (const s of x.steps ?? []) if (s.durationMs !== undefined) byStep.set(s.index, [...(byStep.get(s.index) ?? []), s.durationMs]);
  if (byStep.size) {
    out.steps = [...byStep].sort((a, b) => a[0] - b[0]).map(([index, v]) => ({ index, ...(stepNames?.[index] ? { name: stepNames[index] } : {}), ...percentiles(v)! }));
  }
  return out;
}

/** Thresholds a location's stats broke, in words. Empty = all good. */
export function breaches(s: MonitorStats, t: MonitorThresholds): string[] {
  const out: string[] = [];
  if (!s.count) return ['No iterations ran'];
  const failPct = 100 - s.successPct;
  const allowed = t.maxFailurePct ?? 0;
  if (failPct > allowed) out.push(allowed ? `${failPct}% of iterations failed (allowed ${allowed}%)` : `${s.failed} of ${s.count} iterations failed`);
  if (t.loadP95Ms !== undefined && s.load && s.load.p95 > t.loadP95Ms) out.push(`Load p95 ${ms(s.load.p95)} is over the ${ms(t.loadP95Ms)} budget`);
  if (t.finishP95Ms !== undefined && s.finish && s.finish.p95 > t.finishP95Ms) out.push(`Finish p95 ${ms(s.finish.p95)} is over the ${ms(t.finishP95Ms)} budget`);
  return out;
}

export function ms(n: number): string {
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s`;
  return `${Math.floor(n / 60_000)} min ${Math.round((n % 60_000) / 1000)} s`;
}
