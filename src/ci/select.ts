import { readFileSync } from 'node:fs';
import { ConfigError } from './sources.js';
import type { LoadedTest, RunReport, TestRunResult } from './types.js';

/**
 * Faster feedback for big suites: split a run across CI machines (--shard),
 * re-run only what failed last time (--last-failed), and merge the shards'
 * results.json files back into one report (healwright merge).
 */

export interface Shard { index: number; total: number }

/** "2/4" -> { index: 2, total: 4 } (1-based, like Playwright). */
export function parseShard(s: string): Shard {
  const m = /^(\d+)\/(\d+)$/.exec(s.trim());
  const index = Number(m?.[1]); const total = Number(m?.[2]);
  if (!m || total < 1 || index < 1 || index > total) throw new ConfigError(`--shard must look like 1/3 (shard number / number of shards), got "${s}"`);
  return { index, total };
}

/**
 * The tests for one shard. Every shard sees the same list, so the split is
 * deterministic: with durations from an earlier run, tests are dealt longest
 * first to the least-loaded shard (balanced wall time); without, round-robin
 * by test id.
 */
export function shardTests(tests: LoadedTest[], shard: Shard, durations?: Map<string, number>): LoadedTest[] {
  if (shard.total === 1) return tests;
  const sorted = [...tests].sort((a, b) => a.test.id.localeCompare(b.test.id));
  if (!durations?.size) return sorted.filter((_t, i) => i % shard.total === shard.index - 1);
  const avg = [...durations.values()].reduce((n, d) => n + d, 0) / durations.size;
  const cost = (t: LoadedTest) => durations.get(t.test.id) ?? avg;
  const byCost = [...sorted].sort((a, b) => cost(b) - cost(a) || a.test.id.localeCompare(b.test.id));
  const load = Array.from({ length: shard.total }, () => 0);
  const mine = new Set<LoadedTest>();
  for (const t of byCost) {
    let k = 0;
    for (let j = 1; j < load.length; j++) if (load[j] < load[k]) k = j;
    load[k] += cost(t);
    if (k === shard.index - 1) mine.add(t);
  }
  return sorted.filter((t) => mine.has(t));
}

export function readReport(file: string): RunReport {
  let r: RunReport;
  try { r = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`Cannot read ${file}: ${(e as Error).message}`); }
  if (r?.tool !== 'healwright' || !Array.isArray(r.tests)) throw new ConfigError(`${file} is not a healwright results.json`);
  return r;
}

/** A saved test's id from a result id: data-row results are `<id>#<n>`. */
const baseId = (testId: string) => testId.replace(/#\d+$/, '');

/** Test ids that failed or were flaky in a report (a data-driven test counts once). */
export function failedIds(r: RunReport): Set<string> {
  return new Set(r.tests.filter((t) => t.outcome === 'failed' || t.outcome === 'flaky').map((t) => baseId(t.testId)));
}

/**
 * Last known duration per test id, for shard balancing. A test's data rows
 * and browsers all run on the same shard, so their times add up.
 */
export function durationsFrom(reports: RunReport[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of reports) {
    const sum = new Map<string, number>();
    for (const t of r.tests) if (t.durationMs > 0) sum.set(baseId(t.testId), (sum.get(baseId(t.testId)) ?? 0) + t.durationMs);
    for (const [id, ms] of sum) m.set(id, ms);
  }
  return m;
}

/**
 * One report from several shards' reports (or several runs). A test that
 * appears more than once keeps its last result. Must all be the same tenant.
 */
export function mergeReports(reports: RunReport[]): RunReport {
  if (!reports.length) throw new ConfigError('merge needs at least one results.json');
  const tenant = reports[0].tenant;
  if (reports.some((r) => r.tenant !== tenant)) throw new ConfigError('Cannot merge reports from different tenants');
  const ordered = [...reports].sort((a, b) => a.startedAt - b.startedAt);
  const byId = new Map<string, TestRunResult>();
  for (const r of ordered) for (const t of r.tests) byId.set(`${t.testId}\u0000${t.browser ?? 'chromium'}\u0000${t.source}`, t);
  const tests = [...byId.values()];
  const count = (k: TestRunResult['outcome']) => tests.filter((t) => t.outcome === k).length;
  const first = ordered[0];
  return {
    ...first,
    startedAt: Math.min(...reports.map((r) => r.startedAt)),
    finishedAt: Math.max(...reports.map((r) => r.finishedAt)),
    options: { ...first.options, failOnFlaky: reports.some((r) => r.options.failOnFlaky), ...(reports.some((r) => r.options.browsers?.length) ? { browsers: [...new Set(reports.flatMap((r) => r.options.browsers ?? ['chromium' as const]))] } : {}) },
    totals: {
      total: tests.length, passed: count('passed'), failed: count('failed'), flaky: count('flaky'), skipped: count('skipped'),
      healedSteps: tests.reduce((n, t) => n + t.healedSteps, 0),
      ...(tests.some((t) => t.quarantined) ? { quarantined: tests.filter((t) => t.quarantined).length } : {}),
    },
    tests,
    ...(reports.some((r) => r.proof) ? { proof: { runs: Math.max(...reports.map((r) => r.proof?.runs ?? 0)), tests: ordered.flatMap((r) => r.proof?.tests ?? []), notProven: ordered.flatMap((r) => r.proof?.notProven ?? []) } } : {}),
  };
}
