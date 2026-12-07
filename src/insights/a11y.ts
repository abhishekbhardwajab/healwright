import type { RunA11yRecord, RunRecord } from './types.js';
import { criterion } from '../a11y/standards.js';
import { IMPACT_ORDER, type A11yImpact, type A11yTotals } from '../a11y/types.js';

/**
 * Accessibility debt over time, from run history. "Current" numbers use each
 * test's latest scanned run, so re-running one test ten times does not count
 * its issues ten times.
 */

export interface A11yTestStat {
  testId: string;
  testName: string;
  lastScanAt: number;
  standard: string;
  totals: A11yTotals;
  /** Change in failing elements since the test's first scan in the window (negative = better). */
  delta: number;
  failedGate: boolean;
}

export interface A11yInsights {
  scannedRuns: number;
  testsScanned: number;
  current: A11yTotals;
  /** Change in current failing elements against the start of the window. */
  delta: number;
  trend: Array<{ day: string; issues: number | null; tests: number }>;
  topRules: Array<{ id: string; impact: A11yImpact; help: string; wcag: string[]; nodes: number; tests: number }>;
  byCriterion: Array<{ id: string; name: string; level: string; principle: string; nodes: number; rules: string[] }>;
  tests: A11yTestStat[];
}

const empty = (): A11yTotals => ({ rules: 0, nodes: 0, critical: 0, serious: 0, moderate: 0, minor: 0 });
const add = (t: A11yTotals, a: RunA11yRecord) => { t.nodes += a.totals.nodes; for (const k of IMPACT_ORDER) t[k] += a.totals[k]; };

export function a11yInsights(runs: RunRecord[], days: string[], dayOf: (t: number) => string): A11yInsights | undefined {
  const scanned = runs.filter((r) => r.a11y).sort((a, b) => a.startedAt - b.startedAt);
  if (!scanned.length) return undefined;
  const first = new Map<string, RunRecord>();
  const last = new Map<string, RunRecord>();
  for (const r of scanned) { if (!first.has(r.testId)) first.set(r.testId, r); last.set(r.testId, r); }

  const current = empty();
  const rules = new Map<string, A11yInsights['topRules'][number]>();
  for (const r of last.values()) {
    add(current, r.a11y!);
    for (const x of r.a11y!.rules) {
      const cur = rules.get(x.id) ?? { id: x.id, impact: x.impact, help: x.help, wcag: x.wcag, nodes: 0, tests: 0 };
      cur.nodes += x.nodes; cur.tests++;
      if (IMPACT_ORDER.indexOf(x.impact) > IMPACT_ORDER.indexOf(cur.impact)) cur.impact = x.impact;
      rules.set(x.id, cur);
    }
  }
  current.rules = rules.size;
  const startTotal = [...first.values()].reduce((n, r) => n + r.a11y!.totals.nodes, 0);

  // Trend: per day, the sum of each test's latest scan up to that day.
  const running = new Map<string, number>();
  const byDay = new Map<string, RunRecord[]>();
  for (const r of scanned) { const k = dayOf(r.startedAt); (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(r); }
  const trend = days.map((day) => {
    const rs = byDay.get(day) ?? [];
    for (const r of rs) running.set(r.testId, r.a11y!.totals.nodes);
    return { day, issues: running.size ? [...running.values()].reduce((a, b) => a + b, 0) : null, tests: rs.length };
  });

  const crit = new Map<string, A11yInsights['byCriterion'][number]>();
  for (const x of rules.values()) for (const id of x.wcag) {
    const c = criterion(id);
    if (!c) continue;
    const cur = crit.get(id) ?? { id, name: c.name, level: c.level, principle: c.principle, nodes: 0, rules: [] };
    cur.nodes += x.nodes; if (!cur.rules.includes(x.id)) cur.rules.push(x.id);
    crit.set(id, cur);
  }

  const order = (i: A11yImpact) => IMPACT_ORDER.indexOf(i);
  return {
    scannedRuns: scanned.length,
    testsScanned: last.size,
    current,
    delta: current.nodes - startTotal,
    trend,
    topRules: [...rules.values()].sort((a, b) => order(b.impact) - order(a.impact) || b.nodes - a.nodes).slice(0, 15),
    byCriterion: [...crit.values()].sort((a, b) => b.nodes - a.nodes),
    tests: [...last.values()].map((r) => ({
      testId: r.testId, testName: r.testName, lastScanAt: r.startedAt, standard: r.a11y!.standard,
      totals: r.a11y!.totals, delta: r.a11y!.totals.nodes - first.get(r.testId)!.a11y!.totals.nodes, failedGate: !!r.a11y!.failed,
    })).sort((a, b) => b.totals.critical - a.totals.critical || b.totals.serious - a.totals.serious || b.totals.nodes - a.totals.nodes).slice(0, 20),
  };
}
