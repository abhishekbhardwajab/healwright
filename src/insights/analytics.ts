import type { BrowserName, TestQuarantine } from '../model/actions.js';
import type { HealRecord, RunBatch, RunRecord, RunSource } from './types.js';
import { a11yInsights, type A11yInsights } from './a11y.js';

/**
 * Dashboard numbers, computed from run history. Pure functions over
 * RunRecord[], so a hosted adapter can run the same code on a query result (or
 * replace it with SQL that returns the same shape).
 */

export interface InsightsOptions {
  /** Window in days, ending now. */
  days: number;
  now?: number;
  /** Minutes a person would spend diagnosing and fixing one broken locator by hand. */
  minutesPerHeal: number;
  source?: RunSource;
  /** Only runs in this browser (records without one count as chromium). */
  browser?: BrowserName;
  /** Day boundaries for the trend, as minutes east of UTC (the browser's -getTimezoneOffset()). */
  tzOffsetMinutes?: number;
}

export interface DayBucket { day: string; runs: number; passed: number; failed: number; flaky: number; passRate: number | null }

export interface FlakyTest {
  testId: string;
  testName: string;
  /** Flakiness is judged per browser; set when the history has runs in more than Chromium. */
  browser?: BrowserName;
  runs: number;
  /** Passed only on a retry. */
  retryPasses: number;
  /** Pass→fail or fail→pass changes between consecutive runs. */
  flips: number;
  /** Commits where the same test both passed and failed. */
  mixedCommits: number;
  /** 0..1: share of runs that showed flaky behaviour. */
  score: number;
  passRate: number;
  lastOutcome: RunRecord['outcome'];
  lastRunAt: number;
  /** Set by the server when the test is quarantined now. */
  quarantined?: TestQuarantine;
}

/** A quarantined test (current state, added by the server). */
export interface QuarantinedTest extends TestQuarantine { testId: string; testName: string }

export interface StepStat {
  testId: string;
  testName: string;
  actionId: string;
  stepName: string;
  runs: number;
  failures: number;
  failureRate: number;
  healed: number;
  avgMs: number;
  p95Ms: number;
  lastError?: string;
}

export interface HealEvent extends HealRecord {
  runId: string;
  testId: string;
  testName: string;
  runSource: RunSource;
  at: number;
  /** Minutes saved by this heal (0 unless accepted). */
  minutesSaved: number;
  ci?: RunRecord['ci'];
}

/** Pass rate per engine, to spot a test suite that only breaks in one browser. */
export interface BrowserStat { browser: BrowserName; runs: number; passed: number; failed: number; flaky: number; passRate: number | null; testsRun: number }

export interface Insights {
  /** Tests quarantined right now (added by the server; absent from computeInsights itself). */
  quarantined?: QuarantinedTest[];
  window: { days: number; from: number; to: number; source?: RunSource; browser?: BrowserName };
  /** One row per browser seen in the window (Chromium first). */
  browsers: BrowserStat[];
  summary: {
    runs: number; studioRuns: number; ciRuns: number;
    passed: number; failed: number; flaky: number;
    passRate: number | null;
    /** Change in pass rate (points) against the previous window of the same length. */
    passRateDelta: number | null;
    flakyTests: number;
    testsRun: number;
    heals: { total: number; accepted: number; auto: number; rejected: number; pending: number; ai: number; fallback: number; acceptanceRate: number | null };
    minutesSaved: number;
    minutesPerHeal: number;
    /** Visual snapshot steps run in the window: compared, over the limit, passed as noise by AI, approved as new baselines. */
    visual: { checks: number; changed: number; passedAsNoise: number; approved: number };
  };
  trend: DayBucket[];
  flaky: FlakyTest[];
  slowestSteps: StepStat[];
  failingSteps: StepStat[];
  heals: HealEvent[];
  recentCiRuns: RunBatch[];
  /** WCAG debt, when any run in the window scanned for it. */
  accessibility?: A11yInsights;
  /** Why runs failed, by triage category and by shared root cause (failed and flaky runs). */
  causes: { byCategory: Array<{ category: string; runs: number }>; top: FailureCause[] };
}

export interface FailureCause {
  signature: string;
  category: string;
  headline: string;
  runs: number;
  tests: number;
  lastSeen: number;
  testNames: string[];
}

/** Failed and flaky runs grouped by triage category and by root-cause signature. */
export function failureCauses(runs: RunRecord[]): Insights['causes'] {
  const cats = new Map<string, number>();
  const top = new Map<string, FailureCause & { ids: Set<string> }>();
  for (const r of runs) {
    if (r.outcome === 'passed' || !r.triage) continue;
    cats.set(r.triage.category, (cats.get(r.triage.category) ?? 0) + 1);
    const c = top.get(r.triage.signature) ?? { signature: r.triage.signature, category: r.triage.category, headline: r.triage.headline, runs: 0, tests: 0, lastSeen: 0, testNames: [], ids: new Set<string>() };
    c.runs++;
    if (!c.ids.has(r.testId)) { c.ids.add(r.testId); if (c.testNames.length < 5) c.testNames.push(r.testName); }
    c.tests = c.ids.size;
    if (r.startedAt > c.lastSeen) { c.lastSeen = r.startedAt; c.headline = r.triage.headline; }
    top.set(r.triage.signature, c);
  }
  return {
    byCategory: [...cats].map(([category, n]) => ({ category, runs: n })).sort((a, b) => b.runs - a.runs),
    top: [...top.values()].sort((a, b) => b.tests - a.tests || b.runs - a.runs).slice(0, 10).map(({ ids: _ids, ...c }) => c),
  };
}

const DAY = 86_400_000;
const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const rate = (a: number, b: number) => (b ? round(a / b) : null);

function dayKey(t: number, tz: number) {
  return new Date(t + tz * 60_000).toISOString().slice(0, 10);
}

function p95(xs: number[]) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

/** Flaky behaviour per test, worst first. Only tests with at least one sign of flakiness and 2+ runs are listed. */
export function flakyRanking(runs: RunRecord[]): FlakyTest[] {
  // Grouped per test and browser: passing in Chromium but failing in WebKit is a browser bug, not a flip.
  const byTest = new Map<string, RunRecord[]>();
  for (const r of runs) { const k = `${r.testId}\u0000${r.browser ?? 'chromium'}`; (byTest.get(k) ?? byTest.set(k, []).get(k)!).push(r); }
  const multi = new Set(runs.map((r) => r.browser ?? 'chromium')).size > 1;
  const out: FlakyTest[] = [];
  for (const rs of byTest.values()) {
    const testId = rs[0].testId;
    const browser = rs[0].browser ?? 'chromium';
    rs.sort((a, b) => a.startedAt - b.startedAt);
    if (rs.length < 2 && rs[0].outcome !== 'flaky') continue;
    const retryPasses = rs.filter((r) => r.outcome === 'flaky').length;
    let flips = 0;
    let prev: boolean | undefined;
    for (const r of rs) {
      const ok = r.outcome !== 'failed';
      if (prev !== undefined && ok !== prev) flips++;
      prev = ok;
    }
    const byCommit = new Map<string, Set<boolean>>();
    for (const r of rs) if (r.ci?.commit) (byCommit.get(r.ci.commit) ?? byCommit.set(r.ci.commit, new Set()).get(r.ci.commit)!).add(r.outcome !== 'failed');
    const mixedCommits = [...byCommit.values()].filter((s) => s.size > 1).length;
    // A test that broke once and stayed broken (one flip) is a regression, not flakiness.
    const flipSignal = flips >= 2 ? flips : 0;
    const signals = retryPasses + flipSignal + mixedCommits;
    if (!signals) continue;
    const last = rs[rs.length - 1];
    out.push({
      testId, testName: last.testName, ...(multi || browser !== 'chromium' ? { browser } : {}), runs: rs.length, retryPasses, flips, mixedCommits,
      score: round(Math.min(1, signals / rs.length)),
      passRate: round(rs.filter((r) => r.outcome !== 'failed').length / rs.length),
      lastOutcome: last.outcome, lastRunAt: last.startedAt,
    });
  }
  return out.sort((a, b) => b.score - a.score || b.runs - a.runs || a.testName.localeCompare(b.testName));
}

const BROWSER_ORDER: BrowserName[] = ['chromium', 'firefox', 'webkit'];

export function browserStats(runs: RunRecord[]): BrowserStat[] {
  const m = new Map<BrowserName, RunRecord[]>();
  for (const r of runs) { const b = r.browser ?? 'chromium'; (m.get(b) ?? m.set(b, []).get(b)!).push(r); }
  return [...m.entries()].sort((a, b) => BROWSER_ORDER.indexOf(a[0]) - BROWSER_ORDER.indexOf(b[0])).map(([browser, rs]) => {
    const n = (k: RunRecord['outcome']) => rs.filter((r) => r.outcome === k).length;
    return { browser, runs: rs.length, passed: n('passed'), failed: n('failed'), flaky: n('flaky'), passRate: rate(rs.length - n('failed'), rs.length), testsRun: new Set(rs.map((r) => r.testId)).size };
  });
}

export function stepStats(runs: RunRecord[]): StepStat[] {
  const m = new Map<string, StepStat & { durations: number[]; lastAt: number; errAt: number }>();
  for (const r of runs) {
    for (const s of r.steps) {
      if (s.status !== 'passed' && s.status !== 'failed') continue;
      const key = `${r.testId}\u0000${s.actionId}`;
      let st = m.get(key);
      if (!st) m.set(key, st = { testId: r.testId, testName: r.testName, actionId: s.actionId, stepName: s.name, runs: 0, failures: 0, failureRate: 0, healed: 0, avgMs: 0, p95Ms: 0, durations: [], lastAt: 0, errAt: 0 });
      st.runs++;
      if (s.status === 'failed') st.failures++;
      if (s.healed) st.healed++;
      if (s.durationMs !== undefined) st.durations.push(s.durationMs);
      if (r.startedAt >= st.lastAt) { st.lastAt = r.startedAt; st.stepName = s.name; st.testName = r.testName; }
      if (s.error && r.startedAt >= st.errAt) { st.errAt = r.startedAt; st.lastError = s.error; }
    }
  }
  return [...m.values()].map(({ durations, lastAt: _l, errAt: _e, ...st }) => ({
    ...st,
    failureRate: round(st.failures / st.runs),
    avgMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
    p95Ms: p95(durations),
  }));
}

export function computeInsights(all: RunRecord[], batches: RunBatch[], o: InsightsOptions): Insights {
  const now = o.now ?? Date.now();
  const days = Math.min(Math.max(Math.round(o.days), 1), 365);
  const from = now - days * DAY;
  const tz = o.tzOffsetMinutes ?? 0;
  const pick = (r: RunRecord) => (!o.source || r.source === o.source) && (!o.browser || (r.browser ?? 'chromium') === o.browser);
  const runs = all.filter((r) => pick(r) && r.startedAt >= from && r.startedAt <= now);
  const prev = all.filter((r) => pick(r) && r.startedAt >= from - days * DAY && r.startedAt < from);
  const passRate = (rs: RunRecord[]) => rate(rs.filter((r) => r.outcome !== 'failed').length, rs.length);
  const count = (k: RunRecord['outcome']) => runs.filter((r) => r.outcome === k).length;

  // Trend: one bucket per day in the window, oldest first, including empty days.
  const buckets = new Map<string, DayBucket>();
  for (let i = days - 1; i >= 0; i--) {
    const k = dayKey(now - i * DAY, tz);
    buckets.set(k, { day: k, runs: 0, passed: 0, failed: 0, flaky: 0, passRate: null });
  }
  for (const r of runs) {
    const k = dayKey(r.startedAt, tz);
    const b = buckets.get(k) ?? buckets.set(k, { day: k, runs: 0, passed: 0, failed: 0, flaky: 0, passRate: null }).get(k)!;
    b.runs++; b[r.outcome]++;
  }
  for (const b of buckets.values()) b.passRate = rate(b.passed + b.flaky, b.runs);
  const trend = [...buckets.values()].sort((a, b) => a.day.localeCompare(b.day));

  const steps = stepStats(runs);
  const heals: HealEvent[] = [];
  for (const r of runs) for (const h of r.heals) {
    heals.push({ ...h, runId: r.id, testId: r.testId, testName: r.testName, runSource: r.source, at: h.decidedAt ?? r.finishedAt, minutesSaved: h.status === 'accepted' ? o.minutesPerHeal : 0, ci: r.ci });
  }
  heals.sort((a, b) => b.at - a.at);
  const hc = (f: (h: HealEvent) => boolean) => heals.filter(f).length;
  const accepted = hc((h) => h.status === 'accepted');
  const rejected = hc((h) => h.status === 'rejected');
  const pr = passRate(runs);
  const prPrev = passRate(prev);
  const flaky = flakyRanking(runs);

  return {
    window: { days, from, to: now, source: o.source, ...(o.browser ? { browser: o.browser } : {}) },
    browsers: browserStats(runs),
    summary: {
      runs: runs.length,
      studioRuns: runs.filter((r) => r.source === 'studio').length,
      ciRuns: runs.filter((r) => r.source === 'ci').length,
      passed: count('passed'), failed: count('failed'), flaky: count('flaky'),
      passRate: pr,
      passRateDelta: pr !== null && prPrev !== null ? round(pr - prPrev) : null,
      flakyTests: flaky.length,
      testsRun: new Set(runs.map((r) => r.testId)).size,
      heals: {
        total: heals.length, accepted, rejected, auto: hc((h) => h.status === 'accepted' && !!h.auto), pending: hc((h) => h.status === 'pending'),
        ai: hc((h) => h.source === 'ai'), fallback: hc((h) => h.source === 'fallback'),
        acceptanceRate: rate(accepted, accepted + rejected),
      },
      minutesSaved: accepted * o.minutesPerHeal,
      minutesPerHeal: o.minutesPerHeal,
      visual: (() => {
        const vs = runs.flatMap((r) => r.steps.map((s) => s.visual).filter((v) => !!v));
        return { checks: vs.length, changed: vs.filter((v) => v!.status === 'changed' && !v!.passedAsNoise).length, passedAsNoise: vs.filter((v) => v!.passedAsNoise).length, approved: vs.filter((v) => v!.approved).length };
      })(),
    },
    trend,
    causes: failureCauses(runs),
    flaky: flaky.slice(0, 20),
    slowestSteps: steps.filter((s) => s.p95Ms > 0).sort((a, b) => b.p95Ms - a.p95Ms).slice(0, 10),
    failingSteps: steps.filter((s) => s.failures > 0).sort((a, b) => b.failures - a.failures || b.failureRate - a.failureRate).slice(0, 10),
    heals: heals.slice(0, 100),
    recentCiRuns: batches.filter((b) => b.startedAt >= from).slice(0, 20),
    ...(() => { const a = a11yInsights(runs, trend.map((b) => b.day), (t) => dayKey(t, tz)); return a ? { accessibility: a } : {}; })(),
  };
}
