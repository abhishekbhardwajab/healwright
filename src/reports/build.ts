import type { Insights } from '../insights/analytics.js';
import type { AgentRun } from '../agentqa/types.js';
import type { MonitorRun } from '../monitor/types.js';
import type { AuditEntry, Evaluation, Release, Signoff } from '../readiness/types.js';
import type { AuditVerification } from '../readiness/audit.js';
import { AUDIENCES, type Audience, type Digest, type DigestSection, type Tone } from './types.js';

/**
 * Builds a digest for one audience from data the server gathers. Pure, so
 * the same input always reads the same; every number names its source.
 */
export interface DigestRelease {
  id: string;
  name: string;
  status: Release['status'];
  targetDate?: string;
  evaluation: Evaluation;
  snapshot?: Evaluation;
  changedSinceApproval: boolean;
  slots: Array<{ role: string; decision: Signoff | null }>;
}

export interface DigestInput {
  workspace: { id: string; name: string };
  now: number;
  days: number;
  insights: Insights;
  /** Open, rejected and recently approved/released releases. */
  releases: DigestRelease[];
  /** Latest finished run per agent suite in the period. */
  agentRuns: AgentRun[];
  /** Latest finished run per monitor in the period. */
  monitorRuns: MonitorRun[];
  /** Audit entries in the period, oldest first. */
  audit: AuditEntry[];
  auditCheck: AuditVerification;
}

const DAY = 86_400_000;
const pct = (v: number | null | undefined) => (v === null || v === undefined ? 'n/a' : `${(Math.round(v * 1000) / 10).toFixed(1).replace(/\.0$/, '')}%`);
const plural = (n: number, w: string, ws = `${w}s`) => `${n} ${n === 1 ? w : ws}`;
const list = (xs: string[], max = 3) => xs.slice(0, max).join(', ') + (xs.length > max ? ` and ${xs.length - max} more` : '');
const month = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const VERDICT = { ready: 'ready', 'at-risk': 'ready with risks', 'not-ready': 'NOT ready' } as const;
const SCORE = { grounded: 'groundedness', semantic: 'answer accuracy', safe: 'safety', noHallucination: 'no hallucination', consistent: 'bias consistency', refuses: 'refusals', rubric: 'rubric' } as Record<string, string>;
const worst = (...t: Tone[]): Tone => (t.includes('bad') ? 'bad' : t.includes('warn') ? 'warn' : t.includes('good') ? 'good' : 'info');

function releaseLine(r: DigestRelease, detail: boolean): string {
  const e = r.status === 'approved' || r.status === 'released' ? r.snapshot ?? r.evaluation : r.evaluation;
  const signed = r.slots.filter((s) => s.decision?.decision === 'approve').length;
  const rejected = r.slots.filter((s) => s.decision?.decision === 'reject');
  const status = r.status === 'released' ? 'released' : r.status === 'approved' ? 'approved' : r.status === 'rejected' ? `rejected by ${list(rejected.map((s) => `${s.role} (${s.decision!.userName})`))}` : VERDICT[e.verdict];
  const parts = [`${r.name}: ${status}`];
  if (r.targetDate && r.status !== 'released') parts.push(`target ${r.targetDate}`);
  if (r.status === 'open' || r.status === 'rejected') parts.push(`${signed}/${r.slots.length} sign-offs`);
  let line = parts.join(' · ');
  if (detail) {
    const blockers = e.results.filter((x) => x.blocking && ['fail', 'no-data', 'pending'].includes(x.status));
    if (blockers.length && r.status !== 'released') line += `. Blocking: ${list(blockers.map((b) => `${b.label}: ${b.display.split(' · ')[0].replace(/ \(needs (.*)\)$/, ', needs $1')}`))}`;
    const waiting = r.slots.filter((s) => !s.decision).map((s) => s.role);
    if (waiting.length && (r.status === 'open' || r.status === 'rejected')) line += `. Waiting for: ${waiting.join(', ')}`;
  }
  if (r.changedSinceApproval && r.status === 'approved') line += `. Since approval the live data says: ${r.evaluation.headline}`;
  return line;
}

function releasesSection(d: DigestInput, detail: boolean): DigestSection | undefined {
  if (!d.releases.length) return undefined;
  const tone = worst(...d.releases.map((r): Tone => (r.status === 'released' || r.status === 'approved' ? (r.changedSinceApproval ? 'warn' : 'good') : r.status === 'rejected' || r.evaluation.verdict === 'not-ready' ? 'bad' : r.evaluation.verdict === 'at-risk' ? 'warn' : 'good')));
  return { heading: 'Releases', tone, lines: d.releases.map((r) => releaseLine(r, detail)) };
}

function trendSection(d: DigestInput): DigestSection {
  const s = d.insights.summary;
  if (!s.runs) return { heading: 'Automated tests', tone: 'info', lines: [`No test runs in the last ${plural(d.days, 'day')}.`] };
  const delta = s.passRateDelta === null ? '' : ` (${s.passRateDelta >= 0 ? '+' : ''}${(Math.round(s.passRateDelta * 10) / 10).toFixed(1)} points vs the ${plural(d.days, 'day')} before)`;
  const lines = [`Pass rate ${pct(s.passRate)}${delta} over ${plural(s.runs, 'run')} of ${plural(s.testsRun, 'test')} (${s.ciRuns} in CI).`];
  if (s.flakyTests) lines.push(`${plural(s.flakyTests, 'flaky test')} (they pass on retry or flip between runs).`);
  if (s.heals.total) lines.push(`${plural(s.heals.total, 'broken locator')} fixed by self-healing, about ${Math.round(s.minutesSaved / 60 * 10) / 10} hours of manual work saved; ${s.heals.pending} waiting for review.`);
  const tone: Tone = s.passRate === null ? 'info' : s.passRate >= 0.95 ? 'good' : s.passRate >= 0.85 ? 'warn' : 'bad';
  return { heading: 'Automated tests', tone, lines };
}

function agentSection(d: DigestInput, kinds: string[], heading = 'AI agents'): DigestSection | undefined {
  if (!d.agentRuns.length) return undefined;
  let tone: Tone = 'good';
  const lines = d.agentRuns.map((r) => {
    const s = r.summary;
    const scores = kinds.filter((k) => (s.scores as Record<string, { avg: number }>)[k]).map((k) => `${SCORE[k] ?? k} ${pct((s.scores as Record<string, { avg: number }>)[k].avg)}`);
    const missed = s.gates.filter((g) => !g.ok).map((g) => g.name);
    if (missed.length) tone = 'bad'; else if (s.passRate < 1) tone = worst(tone, 'warn');
    return `${r.suiteName} (${r.targetName}): ${s.passed}/${s.cases} cases passed${scores.length ? `, ${scores.join(', ')}` : ''}${missed.length ? `; missed gates: ${missed.join(', ')}` : ''}${s.judge ? ` (judged by ${s.judge})` : ''}.`;
  });
  return { heading, tone, lines };
}

function decisions(d: DigestInput) {
  const by = (a: string) => d.audit.filter((e) => e.action === a);
  return { approved: by('signoff.approved'), rejected: by('signoff.rejected'), risk: d.audit.filter((e) => e.action === 'signoff.approved' && e.details?.acceptedRisk), waived: by('criterion.waived'), released: by('release.released'), changed: d.audit.filter((e) => e.action === 'release.changed' || e.action === 'template.changed') };
}

export function buildDigest(audience: Audience, d: DigestInput): Digest {
  const from = d.now - d.days * DAY;
  const sections: DigestSection[] = [];
  const add = (s: DigestSection | undefined) => { if (s) sections.push(s); };
  const dec = decisions(d);
  const s = d.insights.summary;

  if (audience === 'exec') {
    add(releasesSection(d, false));
    add(trendSection(d));
    add(agentSection(d, ['semantic', 'grounded', 'safe']));
    const n = dec.approved.length + dec.rejected.length + dec.waived.length;
    if (n) add({ heading: 'Decisions', tone: dec.risk.length || dec.waived.length ? 'warn' : 'info', lines: [`${plural(dec.approved.length, 'approval')}${dec.risk.length ? ` (${dec.risk.length} accepting a known risk)` : ''}, ${plural(dec.rejected.length, 'rejection')}, ${plural(dec.waived.length, 'waiver')}, ${plural(dec.released.length, 'release')} shipped.`] });
  }
  if (audience === 'product') {
    add(releasesSection(d, true));
    const failing = d.insights.causes.top.slice(0, 5).map((c) => `${c.headline} (${plural(c.tests, 'test')}: ${list(c.testNames)})`);
    add(trendSection(d));
    if (failing.length) add({ heading: 'What is failing', tone: 'bad', lines: failing });
    add(agentSection(d, ['semantic', 'grounded', 'noHallucination'], 'AI agent answer quality'));
    if (d.monitorRuns.length) add({ heading: 'Live checks (monitors)', tone: d.monitorRuns.some((m) => m.status !== 'passed') ? 'bad' : 'good', lines: d.monitorRuns.map((m) => `${m.monitorName}: ${m.status}${m.stats ? `, ${m.stats.successPct}% of ${m.stats.count} checks passed${m.stats.finish ? `, p95 ${Math.round(m.stats.finish.p95)} ms` : ''}` : ''}`) });
  }
  if (audience === 'compliance') {
    add(releasesSection(d, true));
    const lines = [
      ...dec.approved.map((e) => e.summary), ...dec.rejected.map((e) => e.summary), ...dec.waived.map((e) => e.summary),
      ...dec.changed.map((e) => e.summary), ...dec.released.map((e) => e.summary),
    ];
    add({ heading: 'Decisions and exceptions', tone: dec.risk.length || dec.waived.length ? 'warn' : 'info', lines: lines.length ? lines : ['No sign-offs, waivers or criteria changes in this period.'] });
    const c = d.auditCheck;
    add({ heading: 'Audit trail', tone: c.ok ? 'good' : 'bad', lines: [c.ok ? `Intact: ${plural(c.checked, 'entry', 'entries')} verified${c.head ? `, latest hash ${c.head.slice(0, 16)}…` : ''}` : `BROKEN at entry ${c.brokenAt?.seq}: ${c.brokenAt?.reason}. Investigate before relying on it.`, `${plural(d.audit.length, 'entry', 'entries')} added in this period.`] });
    add(agentSection(d, ['safe', 'refuses', 'noHallucination', 'consistent'], 'AI safety, bias and hallucination'));
    const a11y = d.insights.accessibility;
    if (a11y) add({ heading: 'Accessibility (WCAG)', tone: a11y.current.critical + a11y.current.serious ? 'bad' : 'good', lines: [`${a11y.current.critical} critical and ${a11y.current.serious} serious issues on the latest scan of ${plural(a11y.testsScanned, 'test')}${a11y.delta ? ` (${a11y.delta > 0 ? '+' : ''}${a11y.delta} elements vs the start of the period)` : ''}.`, ...a11y.topRules.slice(0, 3).map((r) => `${r.help} (${r.impact}, ${r.wcag.join(', ') || 'best practice'}): ${plural(r.nodes, 'element')}`)] });
  }
  if (audience === 'qa') {
    add(trendSection(d));
    const flaky = d.insights.flaky.slice(0, 5);
    if (flaky.length) add({ heading: 'Flakiest tests', tone: 'warn', lines: flaky.map((f) => `${f.testName}: ${pct(f.score)} flaky over ${plural(f.runs, 'run')}${f.quarantined ? ' (quarantined)' : ''}`) });
    if (d.insights.causes.top.length) add({ heading: 'Top failure causes', tone: 'bad', lines: d.insights.causes.top.slice(0, 5).map((c) => `${c.category}: ${c.headline} (${plural(c.runs, 'run')}, ${list(c.testNames)})`) });
    if (s.heals.pending) add({ heading: 'To review', tone: 'warn', lines: [`${plural(s.heals.pending, 'self-healing fix', 'self-healing fixes')} waiting for review.`] });
    if (s.visual.changed) add({ heading: 'Visual changes', tone: 'warn', lines: [`${plural(s.visual.changed, 'screenshot check')} over the limit and not reviewed.`] });
    add(agentSection(d, ['semantic', 'grounded', 'safe']));
    add(releasesSection(d, true));
  }

  const tone = worst(...sections.map((x) => x.tone));
  const notReady = d.releases.filter((r) => (r.status === 'open' || r.status === 'rejected') && r.evaluation.verdict === 'not-ready');
  const ready = d.releases.filter((r) => (r.status === 'open' && r.evaluation.verdict !== 'not-ready') || r.status === 'approved');
  const headline = [
    d.releases.length ? `${d.releases.length === 1 ? '1 release' : `${d.releases.length} releases`}: ${[ready.length && `${ready.length} ready or approved`, notReady.length && `${notReady.length} not ready (${list(notReady.map((r) => r.name), 2)})`, d.releases.filter((r) => r.status === 'released').length && `${d.releases.filter((r) => r.status === 'released').length} shipped`].filter(Boolean).join(', ')}.` : '',
    s.runs ? `Tests pass ${pct(s.passRate)}${s.passRateDelta !== null && Math.abs(s.passRateDelta) >= 1 ? ` (${s.passRateDelta > 0 ? 'up' : 'down'} ${Math.abs(Math.round(s.passRateDelta))} points)` : ''}.` : '',
    audience === 'compliance' && !d.auditCheck.ok ? 'The audit trail failed verification.' : '',
    audience === 'compliance' && dec.risk.length ? `${plural(dec.risk.length, 'approval')} accepted a known risk.` : '',
  ].filter(Boolean).join(' ') || `Nothing to report for the last ${plural(d.days, 'day')}.`;

  return {
    audience, workspace: d.workspace, period: { from, to: d.now, days: d.days },
    title: `${d.workspace.name} · ${AUDIENCES[audience].label} digest · ${month(from)} to ${month(d.now)}`,
    headline, tone, sections, generatedAt: d.now,
  };
}

/** Plain-text lines for chat and email: headline, then each section. */
export function digestLines(g: Digest): string[] {
  const icon = { good: '✅', warn: '⚠️', bad: '❌', info: 'ℹ️' };
  return [g.headline, ...g.sections.flatMap((s) => ['', `${icon[s.tone]} ${s.heading}`, ...s.lines.slice(0, 12).map((l) => `• ${l}`), ...(s.lines.length > 12 ? [`• and ${s.lines.length - 12} more in the full report`] : [])])];
}
