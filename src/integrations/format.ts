import type { Alert, AlertTest, DeliveryResult } from './types.js';
import type { StepVisualRecord } from '../insights/types.js';
import type { HttpResponse } from './http.js';

/** How many tests one message lists before "and N more". */
export const MAX_LISTED = 10;

export const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Escapes text for Slack mrkdwn: test names and errors are user content and must not ping @channel or forge links. */
export const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Escapes Markdown for Teams Adaptive Cards (TextBlock markdown subset). */
export const mdEscape = (s: string) => s.replace(/([\\`*_{}[\]()#+!|>~-])/g, '\\$1');

export const clip = (s: string | undefined, n: number) => (!s ? '' : s.length > n ? s.slice(0, n - 1) + '…' : s);

const BROWSER_LABEL = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' } as const;

export function testLine(t0: AlertTest, kind: Alert['kind']): string {
  const t = t0.browser && t0.browser !== 'chromium' ? { ...t0, testName: `${t0.testName} [${BROWSER_LABEL[t0.browser]}]` } : t0;
  const step = t.failedStep ? ` at step ${t.failedStep.index + 1} (${t.failedStep.name})` : '';
  if (kind === 'test.flaky') {
    if (t.outcome === 'flaky') return `${t.testName}: passed on attempt ${t.attempts}`;
    const why = t.flaky ? `, flipped ${t.flaky.flips} time(s) in ${t.flaky.recentRuns} recent runs` : '';
    return `${t.testName}: failed${step}${why}`;
  }
  if (kind === 'test.recovered') return `${t.testName}: passing again`;
  if (t.failedStep?.visual?.status === 'changed') return `${t.testName}: failed${step} · ${visualText(t.failedStep.visual)}`;
  return `${t.testName}: failed${step}${t.error ? ` · ${clip(t.error, 160)}` : ''}${t.cause ? ` · why: ${clip(t.cause, 140)}` : ''}`;
}

const pctText = (r: number) => `${(r * 100).toFixed(r < 0.01 ? 2 : 1)}%`;

/** "visual change, 2.3% of pixels (AI: real change, 92%)". */
export function visualText(v: StepVisualRecord): string {
  const size = v.sizeChanged ? 'visual change, the size changed' : `visual change, ${v.diffRatio !== undefined ? pctText(v.diffRatio) : '?'} of pixels`;
  const ai = v.ai ? ` (AI: ${v.ai.verdict === 'noise' ? 'probably noise' : 'real change'}, ${Math.round(v.ai.confidence * 100)}%)` : '';
  return `${size}${ai}${v.passedAsNoise ? ', passed as noise' : ''}${v.browser && v.browser !== 'chromium' ? ` in ${v.browser}` : ''}`;
}

/** Where the run happened, in one line: "CI · github-actions · main @ abc1234". */
export function contextLine(a: Alert): string {
  if (a.suite) return [a.workspace.name, 'Script suite', a.suite.suiteName, ...(a.ci?.branch ? [a.ci.branch] : [])].join(' · ');
  if (a.monitor) return [a.workspace.name, 'Synthetic monitor', a.monitor.monitorName].join(' · ');
  if (a.site) return [a.workspace.name, 'Weekly website check-up'].join(' · ');
  if (a.digest) return [a.workspace.name, `${a.digest.audience} digest`].join(' · ');
  const parts = [a.workspace.name, a.source === 'ci' ? 'CI' : 'Studio'];
  if (a.ci?.provider) parts.push(a.ci.provider);
  if (a.ci?.branch) parts.push(a.ci.commit ? `${a.ci.branch} @ ${a.ci.commit.slice(0, 7)}` : a.ci.branch);
  else if (a.ci?.commit) parts.push(a.ci.commit.slice(0, 7));
  return parts.join(' · ');
}

/** Body lines shared by chat providers (plain text, unescaped). */
export function bodyLines(a: Alert): string[] {
  if (a.kind === 'suite.run' && a.suite) return suiteLines(a.suite);
  if (a.kind === 'monitor.run' && a.monitor) return monitorLines(a.monitor);
  if (a.kind === 'report.digest' && a.digest) return a.digest.lines;
  if (a.kind === 'site.check' && a.site) return a.site.lines;
  if (a.kind === 'ci.summary' && a.totals) {
    const t = a.totals;
    return [`${t.total} tests: ${t.passed} passed, ${t.failed} failed, ${t.flaky} flaky${t.healedSteps ? `, ${plural(t.healedSteps, 'step')} self-healed` : ''}`];
  }
  if (a.kind === 'visual.changed') {
    const vs = a.visuals ?? [];
    const lines = vs.slice(0, MAX_LISTED).map((v) => `${v.testName} › ${v.stepName}: ${visualText(v.visual)}`);
    if (vs.length > MAX_LISTED) lines.push(`and ${vs.length - MAX_LISTED} more`);
    return lines;
  }
  if (a.kind === 'heal.review' || a.kind === 'heal.applied') {
    const lines = a.heals.slice(0, MAX_LISTED).map((h) => {
      const conf = h.confidence !== undefined ? ` (${Math.round(h.confidence * 100)}% confidence)` : '';
      return `${h.testName} › ${h.stepName}: ${h.source === 'ai' ? 'AI' : 'fallback'} locator${h.locator ? ` ${clip(h.locator, 80)}` : ''}${conf}`;
    });
    if (a.heals.length > MAX_LISTED) lines.push(`and ${a.heals.length - MAX_LISTED} more`);
    return lines;
  }
  const lines = a.tests.slice(0, MAX_LISTED).map((t) => testLine(t, a.kind));
  if (a.tests.length > MAX_LISTED) lines.push(`and ${a.tests.length - MAX_LISTED} more`);
  return lines;
}

/**
 * Removes secret values from text that may be shown or stored (error replies
 * can echo a token or URL back). Also drops anything that looks like a URL path
 * after a host, since webhook paths are credentials.
 */
export function redact(text: string, secrets: Record<string, string>): string {
  let out = text;
  for (const v of Object.values(secrets)) {
    if (!v || v.length < 4) continue;
    out = out.split(v).join('••••');
    try { const u = new URL(v); if (u.pathname.length > 1) out = out.split(u.pathname).join('/••••'); } catch { /* not a URL */ }
  }
  return out.replace(/(https?:\/\/[^/\s"']+)\/[^\s"']*/g, '$1/••••');
}

/** Maps an HTTP reply to a delivery result. 429 and 5xx are worth retrying. */
export function resultFrom(res: HttpResponse, host: string, okDetail: string, secrets: Record<string, string>): DeliveryResult {
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, detail: okDetail };
  const retryAfter = Number(res.headers['retry-after']);
  const body = redact(res.text.replace(/\s+/g, ' ').trim(), secrets);
  return {
    ok: false, status: res.status,
    detail: clip(`HTTP ${res.status} from ${host}${body ? `: ${body}` : ''}`, 300),
    retryable: res.status === 429 || res.status >= 500,
    retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : undefined,
  };
}

const dur = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/** Lines for a script suite run: totals, why it failed, the first failing tests. */
export function suiteLines(s: NonNullable<Alert['suite']>): string[] {
  const t = s.totals;
  const lines: string[] = [];
  lines.push(t.total
    ? `${t.total} tests: ${t.passed} passed, ${t.failed} failed${t.flaky ? `, ${t.flaky} flaky` : ''}${t.skipped ? `, ${t.skipped} skipped` : ''} in ${dur(s.durationMs)}`
    : `Finished in ${dur(s.durationMs)}${s.exitCode !== undefined && s.exitCode !== null ? ` with exit code ${s.exitCode}` : ''}`);
  if (s.reason) lines.push(clip(s.reason, 200));
  if (s.previous) lines.push(`Previous run: ${s.previous}`);
  const trig = s.trigger === 'schedule' ? `Scheduled${s.schedule ? ` (${s.schedule})` : ''}` : s.trigger === 'api' ? 'Started from the API' : s.trigger === 'local' ? `Started from a developer's machine${s.localLabel ? ` (${clip(s.localLabel, 80)})` : ''}` : 'Started by hand';
  lines.push(`${trig}${s.framework ? ` · ${s.framework}` : ''}${s.commit ? ` · commit ${s.commit.slice(0, 7)}` : ''}`);
  for (const f of s.failures.slice(0, MAX_LISTED)) lines.push(`✗ ${clip(f.name, 160)}${f.error ? ` · ${clip(f.error.split('\n')[0], 160)}` : ''}`);
  if (t.failed > MAX_LISTED && s.failures.length >= MAX_LISTED) lines.push(`and ${t.failed - MAX_LISTED} more failures`);
  return lines;
}

const msText = (n: number) => (n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(2)} s`);

/** Lines for a synthetic monitor run: one per location with pass count and p95 times. */
export function monitorLines(m: NonNullable<Alert['monitor']>): string[] {
  const lines = [`${clip(m.target, 160)} · ${m.iterations} iterations per location`];
  for (const l of m.locations.slice(0, MAX_LISTED)) {
    const icon = l.status === 'passed' ? '✓' : l.status === 'failed' ? '✗' : '⚠';
    const times = [l.loadP95 !== undefined ? `load p95 ${msText(l.loadP95)}` : '', l.finishP95 !== undefined ? `finish p95 ${msText(l.finishP95)}` : ''].filter(Boolean).join(', ');
    lines.push(`${icon} ${clip(l.name, 60)}: ${l.passed}/${l.count} passed${times ? ` · ${times}` : ''}${l.reason ? ` · ${clip(l.reason, 160)}` : ''}`);
  }
  if (m.locations.length > MAX_LISTED) lines.push(`and ${m.locations.length - MAX_LISTED} more locations`);
  if (m.previous) lines.push(`Previous run: ${m.previous}`);
  lines.push(m.trigger === 'schedule' ? 'Scheduled run' : m.trigger === 'api' ? 'Started from the API' : 'Started by hand');
  return lines;
}
