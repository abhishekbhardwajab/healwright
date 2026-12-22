import type { RunRecord } from '../insights/types.js';
import type { AgentRun } from '../agentqa/types.js';
import type { ScriptRun } from '../scripts/types.js';
import type { MonitorRun } from '../monitor/types.js';
import { canonicalJson, sha256 } from './audit.js';
import {
  READINESS_METRICS,
  type CriterionResult, type Evaluation, type ReadinessCriterion, type Release, type Verdict,
} from './types.js';

/**
 * Measures a release's criteria from the workspace's live data. Pure: the
 * server hands in what the store holds, so tests and other storage adapters
 * get the same answers.
 */
export interface ReadinessData {
  now: number;
  /** Test runs (studio and CI) newest first, at least as far back as the longest window. */
  runs: RunRecord[];
  quarantined: Array<{ id: string; name: string }>;
  /** Finished runs, newest first. */
  agentRuns: AgentRun[];
  scriptRuns: ScriptRun[];
  monitorRuns: MonitorRun[];
}

export const DEFAULT_DAYS = 14;
const DAY = 86_400_000;

const pct = (v: number) => `${(Math.round(v * 1000) / 10).toFixed(1).replace(/\.0$/, '')}%`;
const list = (names: string[], max = 4) => names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fmtDay = (t: number) => new Date(t).toISOString().slice(0, 10);

function format(metric: ReadinessCriterion['metric'], v: number) {
  const unit = READINESS_METRICS[metric].unit;
  return unit === 'ratio' ? pct(v) : unit === 'ms' ? `${Math.round(v)} ms` : String(v);
}

/** "≥ 95%", "≤ 0". */
export function thresholdText(c: ReadinessCriterion) {
  if (c.metric === 'manual' || c.threshold === undefined) return '';
  return `${READINESS_METRICS[c.metric].better === 'higher' ? '≥' : '≤'} ${format(c.metric, c.threshold)}`;
}

/** Latest run per key (input newest first). */
function latestBy<T>(runs: T[], key: (r: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const r of runs) if (!seen.has(key(r))) seen.set(key(r), r);
  return [...seen.values()];
}

interface Measured { value: number | null; detail: string; evidence: string }

function measure(c: ReadinessCriterion, d: ReadinessData): Measured {
  const days = c.days ?? DEFAULT_DAYS;
  const since = d.now - days * DAY;
  const window = `${fmtDay(since)} to ${fmtDay(d.now)}${c.environment ? `, ${c.environment}` : ''}`;
  const runs = () => d.runs.filter((r) => r.startedAt >= since && (!c.environment || r.environment === c.environment));
  const none = (what: string): Measured => ({ value: null, detail: `no ${what}`, evidence: `No ${what} from ${window}` });

  switch (c.metric) {
    case 'testPassRate': {
      const rs = runs().filter((r) => !r.quarantined);
      if (!rs.length) return none('test runs');
      const ok = rs.filter((r) => r.outcome !== 'failed').length;
      return { value: ok / rs.length, detail: `${ok} of ${rs.length} runs passed`, evidence: `${plural(rs.length, 'run')} of ${plural(new Set(rs.map((r) => r.testId)).size, 'test')}, ${window}` };
    }
    case 'failingTests': {
      const rs = runs();
      if (!rs.length) return none('test runs');
      const q = new Set(d.quarantined.map((t) => t.id));
      const failing = latestBy(rs, (r) => r.testId).filter((r) => r.outcome === 'failed' && !q.has(r.testId.split('#')[0]));
      return { value: failing.length, detail: failing.length ? list(failing.map((r) => r.testName)) : 'none', evidence: `Latest run of ${plural(new Set(rs.map((r) => r.testId)).size, 'test')}, ${window}` };
    }
    case 'flakyTests': {
      const rs = runs();
      if (!rs.length) return none('test runs');
      const by = new Map<string, { name: string; pass: boolean; fail: boolean; flaky: boolean }>();
      for (const r of rs) {
        const e = by.get(r.testId) ?? { name: r.testName, pass: false, fail: false, flaky: false };
        if (r.outcome === 'failed') e.fail = true; else e.pass = true;
        if (r.outcome === 'flaky') e.flaky = true;
        by.set(r.testId, e);
      }
      const flaky = [...by.values()].filter((e) => e.flaky || (e.pass && e.fail));
      return { value: flaky.length, detail: flaky.length ? list(flaky.map((e) => e.name)) : 'none', evidence: `${plural(rs.length, 'run')}, ${window}` };
    }
    case 'quarantinedTests':
      return { value: d.quarantined.length, detail: d.quarantined.length ? list(d.quarantined.map((t) => t.name)) : 'none', evidence: 'Quarantine list now' };
    case 'a11yBlocking': {
      const scanned = latestBy(runs().filter((r) => r.a11y), (r) => r.testId);
      if (!scanned.length) return none('accessibility scans');
      const bad = scanned.filter((r) => r.a11y!.totals.critical + r.a11y!.totals.serious > 0);
      const n = scanned.reduce((s, r) => s + r.a11y!.totals.critical + r.a11y!.totals.serious, 0);
      return { value: n, detail: n ? `${plural(n, 'issue')} in ${list(bad.map((r) => r.testName))}` : 'none', evidence: `Latest scan of ${plural(scanned.length, 'test')} (${scanned[0].a11y!.standard}), ${window}` };
    }
    case 'visualChanges': {
      const rs = runs();
      const checks = rs.flatMap((r) => r.steps.filter((s) => s.visual).map((s) => ({ r, v: s.visual! })));
      if (!checks.length) return none('visual checks');
      const changed = checks.filter((x) => x.v.status === 'changed' && !x.v.passedAsNoise && !x.v.approved);
      return { value: changed.length, detail: changed.length ? list([...new Set(changed.map((x) => x.r.testName))]) : 'none', evidence: `${plural(checks.length, 'screenshot check')}, ${window}` };
    }
    case 'scriptPassRate': {
      const rs = latestBy(d.scriptRuns.filter((r) => (r.finishedAt ?? 0) >= since && (!c.suiteId || r.suiteId === c.suiteId) && r.totals), (r) => r.suiteId);
      if (!rs.length) return none('script suite runs');
      const rates = rs.map((r) => ({ r, v: r.totals!.total ? (r.totals!.passed + r.totals!.flaky) / (r.totals!.total - r.totals!.skipped || 1) : r.status === 'passed' ? 1 : 0 }));
      const worst = rates.reduce((a, b) => (b.v < a.v ? b : a));
      return { value: Math.min(1, worst.v), detail: `lowest: ${worst.r.suiteName}`, evidence: `Latest run of ${plural(rs.length, 'script suite')}: ${list(rates.map((x) => `${x.r.suiteName} ${pct(Math.min(1, x.v))}`))}` };
    }
    case 'agentPassRate': case 'agentScore': case 'agentGatesMissed': case 'agentNeedsReview': {
      const rs = latestBy(d.agentRuns.filter((r) => (r.finishedAt ?? 0) >= since && (!c.suiteId || r.suiteId === c.suiteId) && ['passed', 'failed'].includes(r.status)), (r) => r.suiteId);
      if (!rs.length) return none('AI agent runs');
      if (c.metric === 'agentGatesMissed') {
        const missed = rs.filter((r) => r.summary.gates.some((g) => !g.ok));
        return { value: missed.length, detail: missed.length ? list(missed.map((r) => `${r.suiteName} (${r.summary.gates.filter((g) => !g.ok).map((g) => g.name).join(', ')})`)) : 'none', evidence: `Latest run of ${plural(rs.length, 'agent suite')}` };
      }
      if (c.metric === 'agentNeedsReview') {
        const held = rs.filter((r) => (r.summary.jury?.needsReview ?? 0) > 0);
        const total = held.reduce((a, r) => a + r.summary.jury!.needsReview, 0);
        const juried = rs.filter((r) => r.summary.jury);
        return { value: total, detail: held.length ? list(held.map((r) => `${r.suiteName} (${r.summary.jury!.needsReview})`)) : 'none', evidence: juried.length ? `Latest run of ${plural(rs.length, 'agent suite')}, ${juried.length} judged by a jury: ${list(juried.map((r) => `${r.suiteName}: ${r.summary.jury!.checks} verdicts, ${r.summary.jury!.escalated} sent to the chair, ${r.summary.jury!.needsReview} held`))}` : `Latest run of ${plural(rs.length, 'agent suite')} (one judge each, so nothing is held)` };
      }
      if (c.metric === 'agentScore') {
        const kind = c.scoreKind ?? 'grounded';
        const scored = rs.filter((r) => (r.summary.scores as Record<string, { avg: number } | undefined>)[kind]);
        if (!scored.length) return none(`"${kind}" scores in AI agent runs`);
        const vals = scored.map((r) => ({ r, v: (r.summary.scores as Record<string, { avg: number }>)[kind].avg }));
        const worst = vals.reduce((a, b) => (b.v < a.v ? b : a));
        return { value: worst.v, detail: `lowest: ${worst.r.suiteName} (judged by ${worst.r.summary.judge ?? 'rules'})`, evidence: `${kind} on the latest run of ${plural(scored.length, 'agent suite')}: ${list(vals.map((x) => `${x.r.suiteName} ${pct(x.v)}`))}` };
      }
      const worst = rs.reduce((a, b) => (b.summary.passRate < a.summary.passRate ? b : a));
      return { value: worst.summary.passRate, detail: `lowest: ${worst.suiteName} (${worst.summary.passed}/${worst.summary.cases} cases)`, evidence: `Latest run of ${plural(rs.length, 'agent suite')}: ${list(rs.map((r) => `${r.suiteName} ${pct(r.summary.passRate)}`))}` };
    }
    case 'monitorSuccess': case 'monitorP95Ms': {
      const rs = latestBy(d.monitorRuns.filter((r) => (r.finishedAt ?? 0) >= since && (!c.monitorId || r.monitorId === c.monitorId) && r.stats), (r) => r.monitorId);
      if (!rs.length) return none('monitor runs');
      if (c.metric === 'monitorSuccess') {
        const worst = rs.reduce((a, b) => (b.stats!.successPct < a.stats!.successPct ? b : a));
        return { value: worst.stats!.successPct / 100, detail: `lowest: ${worst.monitorName}`, evidence: `Latest run of ${plural(rs.length, 'monitor')}` };
      }
      const timed = rs.filter((r) => r.stats!.finish);
      if (!timed.length) return none('timed monitor runs');
      const worst = timed.reduce((a, b) => (b.stats!.finish!.p95 > a.stats!.finish!.p95 ? b : a));
      return { value: worst.stats!.finish!.p95, detail: `slowest: ${worst.monitorName}`, evidence: `Latest run of ${plural(timed.length, 'monitor')}` };
    }
    case 'manual':
      return { value: null, detail: '', evidence: '' };
  }
}

export function evaluate(release: Pick<Release, 'criteria' | 'waivers' | 'attestations'>, d: ReadinessData): Evaluation {
  const results: CriterionResult[] = release.criteria.map((c) => {
    const base = { id: c.id, label: c.label, metric: c.metric, blocking: c.blocking };
    const waiver = release.waivers[c.id];
    if (c.metric === 'manual') {
      const a = release.attestations[c.id];
      if (a) return { ...base, status: 'pass', value: 1, display: `Confirmed by ${a.byName}`, evidence: a.note + (a.link ? ` (${a.link})` : ''), attestation: a };
      if (waiver) return { ...base, status: 'waived', value: null, display: `Waived by ${waiver.byName}`, evidence: waiver.reason, waiver };
      return { ...base, status: 'pending', value: null, display: `Waiting for ${c.owner ?? 'someone'} to confirm`, evidence: '' };
    }
    const m = measure(c, d);
    const t = thresholdText(c);
    if (m.value === null) {
      if (waiver) return { ...base, status: 'waived', value: null, display: `No data; waived by ${waiver.byName}`, evidence: `${m.evidence}. Waiver: ${waiver.reason}`, waiver };
      return { ...base, status: 'no-data', value: null, display: `No data (needs ${t})`, evidence: m.evidence };
    }
    const higher = READINESS_METRICS[c.metric].better === 'higher';
    const ok = c.threshold === undefined || (higher ? m.value >= c.threshold - 1e-9 : m.value <= c.threshold + 1e-9);
    const display = `${format(c.metric, m.value)}${t ? ` (needs ${t})` : ''}${m.detail && m.detail !== 'none' ? ` · ${m.detail}` : ''}`;
    if (!ok && waiver) return { ...base, status: 'waived', value: m.value, display, evidence: `${m.evidence}. Waiver: ${waiver.reason}`, waiver };
    return { ...base, status: ok ? 'pass' : 'fail', value: m.value, display, evidence: m.evidence };
  });
  const counts = { pass: 0, fail: 0, waived: 0, pending: 0, noData: 0 };
  for (const r of results) counts[r.status === 'no-data' ? 'noData' : r.status]++;
  const blockers = results.filter((r) => r.blocking && (r.status === 'fail' || r.status === 'no-data' || r.status === 'pending'));
  const advisory = results.filter((r) => !r.blocking && (r.status === 'fail' || r.status === 'no-data' || r.status === 'pending'));
  const verdict: Verdict = blockers.length ? 'not-ready' : advisory.length || counts.waived ? 'at-risk' : 'ready';
  const headline = verdict === 'ready'
    ? `Ready: all ${plural(results.length, 'criterion')} met.`.replace('criterions', 'criteria')
    : verdict === 'at-risk'
      ? `Ready with risks: ${[advisory.length ? `${advisory.length} advisory not met (${list(advisory.map((r) => r.label), 3)})` : '', counts.waived ? `${counts.waived} waived` : ''].filter(Boolean).join('; ')}.`
      : `Not ready: ${blockers.length} blocking ${blockers.length === 1 ? 'criterion' : 'criteria'} not met (${list(blockers.map((r) => r.label), 3)}).`;
  return { at: d.now, verdict, headline, results, counts };
}

/** Hash of what an evaluation says (not when it was computed), for sign-offs and snapshots. */
export function evaluationHash(e: Evaluation): string {
  return sha256(canonicalJson({ verdict: e.verdict, results: e.results.map(({ id, status, value, display }) => ({ id, status, value, display })) }));
}
