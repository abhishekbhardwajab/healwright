import { buildBugReport, bugToMarkdown } from '../bugs/report.js';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { proofLine, unproven } from './prove.js';
import type { Execution } from '../model/actions.js';
import type { RunReport, TestRunResult } from './types.js';
import type { A11yReport } from '../a11y/types.js';
import { criterion } from '../a11y/standards.js';
import { a11ySummary } from '../a11y/scan.js';
import { CATEGORY_LABEL, type Triage, type TriageCluster } from '../triage/types.js';

const xml = (s: string) => s
  // XML 1.0 forbids most control characters, even escaped.
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const secs = (ms: number) => (ms / 1000).toFixed(3);

const BROWSER_LABEL = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' } as const;

/** Whether results need a browser tag: more than one engine, or a non-Chromium one. */
function multiBrowser(r: Pick<RunReport, 'options' | 'tests'>): boolean {
  const b = r.options.browsers ?? [...new Set(r.tests.map((t) => t.browser ?? 'chromium'))];
  return b.length > 1 || (b[0] ?? 'chromium') !== 'chromium';
}

/** Test name with its browser when the run covered several ("Checkout [Firefox]"). */
export function resultName(t: TestRunResult, tagged: boolean): string {
  return tagged ? `${t.name} [${BROWSER_LABEL[t.browser ?? 'chromium']}]` : t.name;
}

function stepLog(e: Execution): string {
  return e.logs.map((l) => `[${l.level}] ${l.message}`).join('\n');
}

/**
 * JUnit XML, as read by GitHub test reporters, Jenkins' junit step, GitLab and
 * most other CI systems. One <testsuite> per project; flaky tests pass with a
 * "flaky" property and their earlier failure in <system-err>.
 */
export function junitXml(r: RunReport): string {
  const tagged = multiBrowser(r);
  const byProject = new Map<string, TestRunResult[]>();
  for (const t of r.tests) byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t]);
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const total = (r.finishedAt - r.startedAt);
  // A quarantined failure is written as skipped (with the failure in its message), so CI tools do not mark the build red.
  const isFailure = (t: TestRunResult) => t.outcome === 'failed' && !t.quarantined;
  const isSkip = (t: TestRunResult) => t.outcome === 'skipped' || (t.outcome === 'failed' && !!t.quarantined);
  out.push(`<testsuites name="healwright" tests="${r.totals.total}" failures="${r.tests.filter(isFailure).length}" errors="0" skipped="${r.tests.filter(isSkip).length}" time="${secs(total)}">`);
  for (const [project, tests] of byProject) {
    const failures = tests.filter(isFailure).length;
    const skipped = tests.filter(isSkip).length;
    const time = tests.reduce((n, t) => n + t.durationMs, 0);
    out.push(`  <testsuite name="${xml(project)}" tests="${tests.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${secs(time)}" timestamp="${new Date(r.startedAt).toISOString()}">`);
    out.push(`    <properties><property name="tenant" value="${xml(r.tenant)}"/>${r.ci.commit ? `<property name="commit" value="${xml(r.ci.commit)}"/>` : ''}</properties>`);
    for (const t of tests) {
      const last = t.attempts[t.attempts.length - 1];
      out.push(`    <testcase classname="healwright.${xml(project)}" name="${xml(resultName(t, tagged))}" file="${xml(t.source)}" time="${secs(t.durationMs)}">`);
      const props = [
        ['testId', t.testId],
        ...(t.browser ? [['browser', t.browser]] : []),
        ['attempts', String(t.attempts.length)],
        ...(t.outcome === 'flaky' ? [['flaky', 'true']] : []),
        ...(t.healedSteps ? [['healedSteps', String(t.healedSteps)]] : []),
        ...(t.healProposals.length ? [['healProposals', String(t.healProposals.length)]] : []),
        ...(t.accessibility ? [['a11yViolations', String(t.accessibility.totals.nodes)], ['a11yRules', t.accessibility.violations.map((v) => v.id).join(',')]] : []),
        ...(t.triage ? [['triage', t.triage.category], ['triageHeadline', t.triage.headline]] : []),
        ...(t.retryNote ? [['retry', t.retryNote]] : []),
        ...(t.quarantined ? [['quarantined', 'true'], ...(t.quarantined.reason ? [['quarantineReason', t.quarantined.reason]] : [])] : []),
      ];
      out.push(`      <properties>${props.map(([k, v]) => `<property name="${k}" value="${xml(v)}"/>`).join('')}</properties>`);
      if (t.outcome === 'failed' && t.quarantined) {
        out.push(`      <skipped message="${xml(`Quarantined${t.quarantined.reason ? ` (${t.quarantined.reason})` : ''}; failure not counted: ${t.error ?? 'failed'}`)}"/>`);
      } else if (t.outcome === 'failed') {
        const s = t.failedStep !== undefined ? last?.steps[t.failedStep] : undefined;
        const why = t.triage ? `[${CATEGORY_LABEL[t.triage.category]}] ${t.triage.headline}\nNext: ${t.triage.nextStep}\n\n` : '';
        out.push(`      <failure message="${xml(t.error ?? 'failed')}" type="${s ? 'StepFailed' : 'ExecutionFailed'}">${xml(why + (s?.error ?? t.error ?? ''))}</failure>`);
      }
      if (t.outcome === 'skipped') out.push(t.quarantined ? `      <skipped message="${xml(`Quarantined${t.quarantined.reason ? ` (${t.quarantined.reason})` : ''}; not run`)}"/>` : '      <skipped/>');
      if (last) out.push(`      <system-out>${xml(stepLog(last))}</system-out>`);
      if (t.outcome === 'flaky') {
        const earlier = t.attempts.slice(0, -1).map((e, i) => `--- attempt ${i + 1} (${e.status}) ---\n${stepLog(e)}`).join('\n');
        out.push(`      <system-err>${xml(earlier)}</system-err>`);
      }
      out.push('    </testcase>');
    }
    out.push('  </testsuite>');
  }
  out.push('</testsuites>');
  return out.join('\n') + '\n';
}

const BADGE: Record<string, string> = { passed: '#15803d', failed: '#b91c1c', flaky: '#b45309', skipped: '#6b7280', healed: '#7c3aed', quarantined: '#475569' };

/** One self-contained HTML file. Screenshots are linked relative to the report folder. */
export function htmlReport(r: RunReport, artifactsRel = 'artifacts'): string {
  const badge = (k: string, label = k) => `<span class="b" style="background:${BADGE[k] ?? '#374151'}">${html(label)}</span>`;
  const ci = r.ci;
  const tagged = multiBrowser(r);
  const meta = [
    `Tenant <b>${html(r.tenant)}</b>`,
    ci.provider !== 'local' ? `CI <b>${html(ci.provider)}</b>` : '',
    ci.branch ? `Branch <b>${html(ci.branch)}</b>` : '',
    ci.commit ? `Commit <code>${html(ci.commit.slice(0, 12))}</code>` : '',
    ci.runUrl && /^https?:\/\//.test(ci.runUrl) ? `<a href="${html(ci.runUrl)}">CI run</a>` : '',
    tagged ? `Browsers <b>${html((r.options.browsers ?? []).map((b) => BROWSER_LABEL[b]).join(', '))}</b>` : '',
    r.options.baseUrl ? `Base URL <code>${html(r.options.baseUrl)}</code>` : '',
    r.options.seed ? `Data seed <code>${html(r.options.seed)}</code>` : '',
    `${new Date(r.startedAt).toISOString()} · ${secs(r.finishedAt - r.startedAt)}s`,
  ].filter(Boolean).join(' · ');
  const tests = [...r.tests].sort((a, b) => order(a) - order(b)).map((t) => {
    const last = t.attempts[t.attempts.length - 1];
    const steps = (last?.steps ?? []).map((s) => {
      const api = s.api ? `<div class="api"><code>${html(s.api.method)} ${html(s.api.url)}</code>${s.api.status !== undefined ? ` → <b>${s.api.status}</b> in ${s.api.durationMs}ms` : ''}<ul>${s.api.checks.map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'} ${html(c.label)}${c.ok ? '' : ` (got ${html(c.actual ?? '')})`}</li>`).join('')}</ul>${s.api.body ? `<details><summary>Response</summary><pre>${html(s.api.body)}</pre></details>` : ''}</div>` : '';
      const v = s.visual;
      const vimg = (label: string, p?: string) => (p ? `<figure><figcaption>${label}</figcaption><a href="${html(artifactsRel + '/' + p)}"><img loading="lazy" src="${html(artifactsRel + '/' + p)}" alt="${label} step ${s.index + 1}"></a></figure>` : '');
      const visual = v && v.status !== 'match'
        ? `<div class="vis"><b>${html({ changed: v.passedAsNoise ? 'Visual difference passed as noise' : 'Visual change', new: 'New baseline written', updated: 'Baseline updated', missing: 'No baseline', match: '' }[v.status])}</b>${v.diffRatio !== undefined ? ` · ${(v.diffRatio * 100).toFixed(2)}% of pixels (limit ${(v.maxDiffRatio * 100).toFixed(2)}%)` : ''}${v.ai ? ` · AI: ${html(v.ai.verdict === 'noise' ? 'probably noise' : 'real change')} (${Math.round(v.ai.confidence * 100)}%) ${html(v.ai.reasoning)}` : ''}<div class="imgs">${vimg('Baseline', v.baseline)}${vimg('This run', v.actual)}${vimg('Difference', v.diff)}</div></div>`
        : '';
      const shot = s.screenshot ? `<a href="${html(artifactsRel + '/' + s.screenshot)}"><img loading="lazy" src="${html(artifactsRel + '/' + s.screenshot)}" alt="step ${s.index + 1}"></a>` : '';
      const extra = [s.healed ? badge('healed', s.ai ? 'AI healed' : 'healed') : '', s.usedSelector && s.healed ? `<code>${html(s.usedSelector.strategy)}=${html(s.usedSelector.value)}</code>` : ''].join(' ');
      return `<tr class="${s.status}"><td>${s.index + 1}</td><td>${html(t.stepNames?.[s.index] ?? '')}</td><td>${badge(s.status === 'pending' ? 'skipped' : s.status, s.status)}</td><td>${html(s.error?.split('\n')[0] ?? '')} ${extra}${visual}${api}</td><td>${s.durationMs ?? ''}</td><td>${shot}</td></tr>`;
    }).join('');
    const heals = t.healProposals.length
      ? `<h4>Locator fixes for review</h4><ul>${t.healProposals.map((p) => `<li>Step ${p.stepIndex + 1}: ${html(p.source)} → <code>${html(p.selectors[0]?.strategy ?? '')}=${html(p.selectors[0]?.value ?? '')}</code>${p.confidence !== undefined ? ` (confidence ${p.confidence.toFixed(2)})` : ''}${p.riskFlags?.length ? ` <b>flags:</b> ${html(p.riskFlags.join(', '))}` : ''} — ${html(p.status)}${p.heldForReview ? ` (${html(p.heldForReview)})` : ''}</li>`).join('')}</ul>`
      : '';
    const a11y = t.accessibility ? a11yHtml(t.accessibility) : '';
    const logs = last ? `<details><summary>Log</summary><pre>${html(stepLog(last))}</pre></details>` : '';
    return `<details class="t" ${t.outcome === 'failed' && !t.quarantined ? 'open' : ''}><summary>${badge(t.outcome)}${t.quarantined ? ` ${badge('quarantined')}` : ''} <b>${html(resultName(t, tagged))}</b> <span class="m">${html(t.projectId)} · ${html(t.source)} · ${secs(t.durationMs)}s${t.attempts.length > 1 ? ` · ${t.attempts.length} attempts` : ''}${t.healedSteps ? ` · ${t.healedSteps} healed step(s)` : ''}${t.accessibility?.totals.nodes ? ` · ${t.accessibility.totals.nodes} a11y issue(s)` : ''}</span></summary>
${t.error ? `<p class="err">${html(t.error)}</p>` : ''}${t.quarantined ? `<p>Quarantined${t.quarantined.reason ? `: ${html(t.quarantined.reason)}` : ''}. Its result is reported but does not fail the build.</p>` : ''}${t.retryNote ? `<p>${html(t.retryNote)}</p>` : ''}${t.triage ? triageHtml(t.triage) : ''}${t.updatedFile ? `<p>Fixes written to <code>${html(t.updatedFile)}</code></p>` : ''}
<table><thead><tr><th>#</th><th>Step</th><th>Status</th><th>Detail</th><th>ms</th><th>Screenshot</th></tr></thead><tbody>${steps}</tbody></table>${heals}${a11y}${logs}</details>`;
  }).join('\n');
  const T = r.totals;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>healwright report: ${T.failed ? `${T.failed} failed` : 'all passed'}</title>
<style>
body{font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;margin:0;padding:24px;color:#111827;background:#f9fafb}
h1{font-size:20px;margin:0 0 4px}.m{color:#6b7280;font-weight:normal}.meta{color:#4b5563;margin-bottom:16px}
.tot{display:flex;gap:12px;margin:12px 0 20px}.tot div{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:10px 16px;min-width:80px}
.tot b{display:block;font-size:22px}.b{color:#fff;border-radius:4px;padding:1px 6px;font-size:12px;text-transform:uppercase}
details.t{background:#fff;border:1px solid #e5e7eb;border-radius:8px;margin:8px 0;padding:8px 12px}summary{cursor:pointer}
table{border-collapse:collapse;width:100%;margin-top:8px}td,th{border-top:1px solid #f3f4f6;padding:4px 6px;text-align:left;vertical-align:top}
tr.failed td{background:#fef2f2}img{max-width:160px;max-height:100px;border:1px solid #e5e7eb}.err{color:#b91c1c;font-weight:600}
h3{font-size:16px;margin:16px 0 6px}.a11y{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:8px 12px;margin:8px 0}.a11y li{margin:4px 0}.ai{background:#f5f3ff;border-left:3px solid #7c3aed;padding:6px 10px;margin:4px 0}
.why{border-left:4px solid #6b7280;background:#f9fafb;padding:6px 10px;margin:8px 0;border-radius:4px}.why ul{margin:4px 0;padding-left:18px;color:#4b5563}
.cl{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:8px 14px;margin:0 0 16px}.cl h2{font-size:15px;margin:4px 0 6px}.cl li{margin:4px 0}
.api ul{margin:2px 0;padding-left:16px}.api li.ok{color:#15803d}.api li.bad{color:#b91c1c}
.vis{margin-top:4px}.imgs{display:flex;gap:8px}figure{margin:0}figcaption{font-size:11px;color:#6b7280}
pre{white-space:pre-wrap;background:#f3f4f6;padding:8px;border-radius:6px;font-size:12px}code{font-size:12px}
</style></head><body>
<h1>healwright test report</h1><div class="meta">${meta}</div>
${r.triage?.length ? clustersHtml(r.triage) : ''}
<div class="tot"><div><b>${T.total}</b>tests</div><div style="color:${BADGE.passed}"><b>${T.passed}</b>passed</div><div style="color:${BADGE.failed}"><b>${T.failed}</b>failed</div><div style="color:${BADGE.flaky}"><b>${T.flaky}</b>flaky</div><div style="color:${BADGE.healed}"><b>${T.healedSteps}</b>healed steps</div>${r.accessibility ? `<div style="color:${r.accessibility.totals.critical + r.accessibility.totals.serious ? IMPACT_COLOR.serious : BADGE.passed}"><b>${r.accessibility.totals.nodes}</b>a11y issues</div>` : ''}</div>
${proofHtml(r)}${suiteA11yHtml(r)}
${tests || '<p>No tests ran.</p>'}
</body></html>
`;
}

const IMPACT_COLOR: Record<string, string> = { critical: '#7f1d1d', serious: '#b91c1c', moderate: '#b45309', minor: '#6b7280' };
const impactBadge = (i: string) => `<span class="b" style="background:${IMPACT_COLOR[i] ?? '#374151'}">${html(i)}</span>`;
const wcagLinks = (ids: string[]) => ids.map((id) => { const c = criterion(id); return c ? `WCAG ${id} ${html(c.name)} (${c.level})` : `WCAG ${html(id)}`; }).join(', ');

/** Per-test accessibility section: each rule, its WCAG criteria, failing elements and any AI advice. */
function a11yHtml(a: A11yReport): string {
  const head = `<h4>Accessibility (${html(a.standardLabel)}): ${html(a11ySummary(a))} · ${a.scans.length} scan(s)${a.failed ? ` · <b style="color:${BADGE.failed}">gate failed (${html(a.failOn ?? '')})</b>` : ''}</h4>`;
  if (!a.violations.length && !a.needsReview.length) return head;
  const rules = a.violations.map((v) => {
    const c = v.wcag.map((id) => criterion(id)).find(Boolean);
    const nodes = v.nodes.slice(0, 5).map((n) => `<li><code>${html(n.target)}</code> on <code>${html(n.url)}</code>${n.stepIndex >= 0 ? ` (after step ${n.stepIndex + 1})` : ''}<pre>${html(n.html)}</pre></li>`).join('');
    const ai = v.ai ? `<div class="ai"><b>AI (${html(v.ai.model)}):</b> ${html(v.ai.explanation)}<ol>${v.ai.fixSteps.map((f) => `<li>${html(f)}</li>`).join('')}</ol>${v.ai.codeExample ? `<pre>${html(v.ai.codeExample)}</pre>` : ''}${v.ai.falsePositive ? `<p><i>Possible false positive: ${html(v.ai.falsePositive)}</i></p>` : ''}</div>` : '';
    return `<li>${impactBadge(v.impact)} <b>${html(v.help)}</b> <code>${html(v.id)}</code> · ${v.nodeCount} element(s)${v.wcag.length ? ` · ${wcagLinks(v.wcag)}` : ''}${v.helpUrl && /^https:\/\//.test(v.helpUrl) ? ` · <a href="${html(v.helpUrl)}">rule help</a>` : ''}
${c ? `<div class="m">Affects: ${html(c.affects)} Fix: ${html(c.fix)}</div>` : ''}<details><summary>Elements</summary><ul>${nodes}</ul></details>${ai}</li>`;
  }).join('');
  const review = a.needsReview.length ? `<p class="m">Needs a person to check: ${a.needsReview.map((x) => `${html(x.help)} (<code>${html(x.id)}</code>)`).join('; ')}</p>` : '';
  return `${head}<ul>${rules}</ul>${review}`;
}

function proofHtml(r: RunReport): string {
  if (!r.proof?.tests.length) return '';
  return `<div class="cl"><h2>New and changed tests, run ${r.proof.runs} times</h2><ul>${r.proof.tests.map((t) => `<li><span class="b" style="background:${t.verdict === 'stable' ? BADGE.passed : BADGE.failed}">${t.verdict === 'stable' ? 'stable' : 'not stable'}</span> <b>${html(t.name)}</b> ${html(proofLine(t))}${t.quarantined ? ' (quarantined, not counted)' : ''}</li>`).join('')}</ul></div>\n`;
}

function suiteA11yHtml(r: RunReport): string {
  const s = r.accessibility;
  if (!s) return '';
  const rows = s.rules.map((x) => `<tr><td>${impactBadge(x.impact)}</td><td>${html(x.help)} <code>${html(x.id)}</code></td><td>${html(x.wcag.join(', '))}</td><td>${x.nodes}</td><td>${html(x.tests.slice(0, 5).join(', '))}${x.tests.length > 5 ? ` +${x.tests.length - 5}` : ''}</td></tr>`).join('');
  return `<div class="a11y"><h3>Accessibility: ${html(s.standardLabel)}</h3><p class="m">${s.testsScanned} test(s) scanned across ${s.pagesScanned} page(s); ${s.testsWithViolations} with violations. Automated checks find roughly a third of WCAG issues; keyboard, screen reader and zoom checks still need a person.</p>
${rows ? `<table><thead><tr><th>Impact</th><th>Rule</th><th>WCAG</th><th>Elements</th><th>Tests</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>No violations found.</p>'}</div>`;
}

const CAT_COLOR: Record<string, string> = { 'product-bug': '#b91c1c', assertion: '#c2410c', 'test-maintenance': '#7c3aed', 'test-data': '#0369a1', environment: '#4b5563', performance: '#a16207', flaky: '#b45309', unknown: '#6b7280' };

function triageHtml(t: Triage): string {
  const c = CAT_COLOR[t.category] ?? '#6b7280';
  return `<div class="why" style="border-color:${c}"><span class="b" style="background:${c}">${html(CATEGORY_LABEL[t.category])}</span> <b>${html(t.headline)}</b> <span class="m">(${t.confidence} confidence · usually ${html(t.owner)})</span>`
    + `<ul>${t.reasons.slice(0, 4).map((x) => `<li>${html(x)}</li>`).join('')}</ul><div><b>Next:</b> ${html(t.nextStep)}</div></div>`;
}

function clustersHtml(cs: TriageCluster[]): string {
  const items = cs.map((c) => `<li><span class="b" style="background:${CAT_COLOR[c.category] ?? '#6b7280'}">${html(CATEGORY_LABEL[c.category])}</span> <b>${html(c.headline)}</b> — ${c.tests.length} test${c.tests.length > 1 ? 's' : ''}: ${c.tests.slice(0, 6).map((t) => html(t.name)).join(', ')}${c.tests.length > 6 ? ', …' : ''}<br><span class="m">${html(c.nextStep)}</span></li>`).join('');
  return `<div class="cl"><h2>Why tests failed</h2><ul>${items}</ul></div>`;
}

/** One line per root cause, for summaries and chat. */
export function triageLines(r: RunReport): string[] {
  return (r.triage ?? []).map((c) => `${CATEGORY_LABEL[c.category]} (${c.tests.length}): ${c.headline}`);
}

const order = (t: TestRunResult) => ({ failed: 0, flaky: 1, passed: 2, skipped: 3 })[t.outcome];

/** Markdown summary: GitHub job summary, PR comments, chat notifications. */
export function markdownSummary(r: RunReport, reportUrl?: string): string {
  const T = r.totals;
  const blocking = r.tests.filter((t) => !t.quarantined);
  const icon = blocking.some((t) => t.outcome === 'failed') ? '❌' : blocking.some((t) => t.outcome === 'flaky') ? '⚠️' : '✅';
  const lines = [
    `### ${icon} healwright: ${T.passed} passed, ${T.failed} failed, ${T.flaky} flaky${T.quarantined ? `, ${T.quarantined} quarantined` : ''} (${T.total} tests, ${secs(r.finishedAt - r.startedAt)}s)`,
    '',
  ];
  if (r.selection) lines.push(r.selection.all ? `Ran all ${r.selection.outOf} tests: ${md(r.selection.all)}` : `Ran ${r.selection.picked.length} of ${r.selection.outOf} tests, picked from ${r.selection.files} changed file(s)`, '');
  if (r.proof?.tests.length) {
    lines.push(`**New and changed tests, run ${r.proof.runs} times**`, '');
    for (const t of r.proof.tests) lines.push(`- ${t.verdict === 'stable' ? '✅' : '❌'} ${md(t.name)} ${md(proofLine(t))}${t.quarantined ? ' (quarantined, not counted)' : ''}`);
    lines.push('');
  }
  if (T.quarantined) lines.push(`_Quarantined tests still run and are listed below, but they do not fail the build._`, '');
  if (r.triage?.length) {
    lines.push('**Why tests failed**', '');
    for (const c of r.triage) lines.push(`- **${CATEGORY_LABEL[c.category]}** (${c.tests.length} test${c.tests.length > 1 ? 's' : ''}): ${md(c.headline)}. _${md(c.nextStep)}_`);
    lines.push('');
  }
  const tagged = multiBrowser(r);
  if (r.accessibility) {
    const a = r.accessibility;
    lines.push(`**Accessibility (${a.standardLabel})**: ${a11ySummary(a)} on ${a.pagesScanned} page(s)`, '');
    if (a.rules.length) {
      lines.push('| Impact | Rule | WCAG | Elements |', '| --- | --- | --- | --- |');
      for (const x of a.rules.slice(0, 10)) lines.push(`| ${x.impact} | ${md(x.help)} (\`${md(x.id)}\`) | ${x.wcag.join(', ')} | ${x.nodes} |`);
      if (a.rules.length > 10) lines.push(`| | +${a.rules.length - 10} more rules | | |`);
      lines.push('');
    }
  }
  const notable = r.tests.filter((t) => t.outcome !== 'passed' || t.healedSteps || t.healProposals.length);
  if (notable.length) {
    lines.push('| Test | Result | Detail |', '| --- | --- | --- |');
    for (const t of notable.sort((a, b) => order(a) - order(b))) {
      const detail = [t.quarantined ? 'quarantined' : '', t.triage ? `[${CATEGORY_LABEL[t.triage.category]}]` : '', t.error, t.retryNote ?? '', t.healedSteps ? `${t.healedSteps} healed step(s)` : '', t.healProposals.length ? `${t.healProposals.length} locator fix(es) to review` : '', t.updatedFile ? 'fixes written back' : '']
        .filter(Boolean).join('; ');
      lines.push(`| ${md(resultName(t, tagged))} | ${t.outcome} | ${md(detail)} |`);
    }
    lines.push('');
  }
  if (r.options.seed && (T.failed || T.flaky)) lines.push(`Generated test data seed: \`${r.options.seed}\` (re-run with \`--seed ${r.options.seed}\` to reproduce the same values)`, '');
  if (reportUrl) lines.push(`[Full report](${reportUrl})`, '');
  return lines.join('\n');
}
const md = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 300);

export interface WrittenReports { dir: string; junit: string; html: string; json: string; /** Markdown bug report per failed test. */ bugs?: string[] }

/** Writes junit.xml, index.html and results.json into `dir`. */
export function writeReports(r: RunReport, dir: string, artifactsDir: string): WrittenReports {
  mkdirSync(dir, { recursive: true });
  const files = { dir, junit: path.join(dir, 'junit.xml'), html: path.join(dir, 'index.html'), json: path.join(dir, 'results.json') };
  writeFileSync(files.junit, junitXml(r));
  writeFileSync(files.html, htmlReport(r, path.relative(dir, artifactsDir).split(path.sep).join('/') || '.'));
  writeFileSync(files.json, JSON.stringify(r, null, 2) + '\n');
  return { ...files, bugs: writeBugReports(r, dir, artifactsDir) };
}

/**
 * One ready-to-file bug report (Markdown) per failed test, in <report>/bugs/:
 * steps to reproduce, expected vs actual, console errors, failed requests and
 * the failure screenshot. Paste it into GitHub, GitLab, Azure DevOps or Jira.
 */
export function writeBugReports(r: RunReport, dir: string, artifactsDir: string): string[] {
  const failed = r.tests.filter((t) => t.outcome === 'failed');
  if (!failed.length) return [];
  const bugsDir = path.join(dir, 'bugs');
  mkdirSync(bugsDir, { recursive: true });
  const rel = path.relative(bugsDir, artifactsDir).split(path.sep).join('/') || '.';
  const used = new Set<string>();
  return failed.map((t) => {
    const last = t.attempts[t.attempts.length - 1];
    const b = buildBugReport({ test: { id: t.testId, name: t.name, actions: [], viewport: { width: 1280, height: 800 } }, execution: last, ci: r.ci, stepNames: t.stepNames.map((n) => n.replace(/ \(disabled\)$/, '')) });
    if (!last && t.error) { b.actual = t.error; b.expected = 'The test runs.'; }
    let slug = t.name.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60) || 'test';
    for (let n = 2; used.has(slug); n++) slug = `${slug.replace(/-\d+$/, '')}-${n}`;
    used.add(slug);
    const file = path.join(bugsDir, `${slug}.md`);
    writeFileSync(file, bugToMarkdown(b, (p) => `${rel}/${p}`));
    return file;
  });
}

/**
 * GitHub Actions integration with no extra dependencies: annotations on the
 * run, a job summary, and step outputs. No-op outside Actions.
 */
export function publishToGitHub(r: RunReport, files: WrittenReports, env: NodeJS.ProcessEnv = process.env, log: (s: string) => void = console.log) {
  if (env.GITHUB_ACTIONS !== 'true') return;
  const tagged = multiBrowser(r);
  const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const prop = (s: string) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
  for (const t of r.tests) {
    // Annotations want a repo-relative path with forward slashes (sources use backslashes on Windows runners).
    const file = t.source.endsWith('.json') && !t.source.startsWith('/') && !path.isAbsolute(t.source) ? `file=${prop(t.source.replace(/\\/g, '/'))},` : '';
    if (t.outcome === 'failed' && t.quarantined) log(`::warning ${file}title=${prop(`healwright quarantined: ${resultName(t, tagged)}`)}::${esc(`Failed, but the test is quarantined so the build stays green: ${t.error ?? 'failed'}`)}`);
    else if (t.outcome === 'failed') log(`::error ${file}title=${prop(`healwright: ${resultName(t, tagged)}`)}::${esc((t.error ?? 'failed') + (t.triage ? `\nWhy: [${CATEGORY_LABEL[t.triage.category]}] ${t.triage.headline}\nNext: ${t.triage.nextStep}` : ''))}`);
    else if (t.outcome === 'flaky') log(`::warning ${file}title=${prop(`healwright flaky: ${resultName(t, tagged)}`)}::${esc(`Passed on attempt ${t.attempts.length} of ${t.attempts.length}`)}`);
    if (t.outcome !== 'failed' && t.accessibility?.totals.nodes) log(`::warning ${file}title=${prop(`healwright a11y: ${resultName(t, tagged)}`)}::${esc(`${a11ySummary(t.accessibility)}: ${t.accessibility.violations.slice(0, 3).map((v) => v.help).join('; ')}`)}`);
    if (t.outcome === 'failed' || t.outcome === 'flaky') continue;
    if (t.healProposals.some((p) => p.status === 'pending')) log(`::notice ${file}title=${prop(`healwright: ${t.name}`)}::${esc(`${t.healProposals.length} locator fix(es) found; review them in the report`)}`);
  }
  for (const t of unproven(r)) log(`::error ${t.source.endsWith('.json') && !path.isAbsolute(t.source) ? `file=${prop(t.source.replace(/\\/g, '/'))},` : ''}title=${prop(`healwright: ${t.name} is not stable`)}::${esc(proofLine(t))}`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdownSummary(r) + '\n');
  if (env.GITHUB_OUTPUT) {
    const T = r.totals;
    appendFileSync(env.GITHUB_OUTPUT, [`total=${T.total}`, `passed=${T.passed}`, `failed=${T.failed}`, `flaky=${T.flaky}`, `quarantined=${T.quarantined ?? 0}`, `healed-steps=${T.healedSteps}`, `a11y-violations=${r.accessibility?.totals.nodes ?? 0}`, `report-dir=${files.dir}`, `junit=${files.junit}`, `html=${files.html}`, `results=${files.json}`].join('\n') + '\n');
  }
}

/** Plain console line per test, CI-log friendly (no colours unless a TTY). */
export function consoleLine(t: TestRunResult, i: number, n: number, tty = !!process.stdout.isTTY): string {
  const c = (code: number, s: string) => (tty ? `\u001b[${code}m${s}\u001b[0m` : s);
  const mark = { passed: c(32, 'PASS'), failed: c(31, 'FAIL'), flaky: c(33, 'FLAKY'), skipped: c(90, 'SKIP') }[t.outcome];
  const extra = [t.device ?? '', t.healedSteps ? `${t.healedSteps} healed` : '', t.attempts.length > 1 ? `${t.attempts.length} attempts` : '', t.accessibility?.totals.nodes ? `a11y: ${a11ySummary(t.accessibility)}` : ''].filter(Boolean).join(', ');
  const why = (t.triage && t.outcome !== 'passed' ? `\n        why: [${CATEGORY_LABEL[t.triage.category]}] ${t.triage.headline}\n        next: ${t.triage.nextStep}` : '')
    + (t.retryNote ? `\n        ${t.retryNote}` : '');
  const q = t.quarantined ? ` ${c(90, '(quarantined: does not fail the build)')}` : '';
  return `[${i}/${n}] ${mark}${q} ${t.browser && t.browser !== 'chromium' ? resultName(t, true) : t.name} (${secs(t.durationMs)}s${extra ? `, ${extra}` : ''})${t.error ? `\n        ${t.error}` : ''}${why}`;
}

