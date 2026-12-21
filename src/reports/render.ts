import type { Digest, Tone } from './types.js';
import type { Evaluation, Release, Signoff, AuditEntry } from '../readiness/types.js';

/**
 * Self-contained HTML pages for people without an account (share links) and
 * for printing to PDF. No scripts, no external resources; every value is
 * escaped. Served with a strict Content-Security-Policy.
 */

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const COLORS: Record<Tone, [string, string]> = { good: ['#dcfce7', '#166534'], warn: ['#fef3c7', '#92400e'], bad: ['#fee2e2', '#991b1b'], info: ['#e0e7ff', '#3730a3'] };
const ICON: Record<Tone, string> = { good: '✓', warn: '!', bad: '✗', info: 'i' };
const when = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

function page(title: string, body: string, footer: string) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(title)}</title>
<style>
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#0f172a;background:#f8fafc;margin:0}
main{max-width:860px;margin:0 auto;padding:28px 20px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}
.sub{color:#64748b;font-size:13px}.box{border-radius:8px;padding:12px 14px;margin:16px 0}
.tag{display:inline-block;border-radius:4px;padding:1px 6px;font-size:12px;font-weight:600;margin-right:6px}
ul{margin:4px 0;padding-left:20px}li{margin:3px 0}
table{border-collapse:collapse;width:100%;background:#fff}td,th{border-top:1px solid #e2e8f0;padding:8px 6px;text-align:left;vertical-align:top;font-size:14px}
th{font-size:12px;color:#64748b;font-weight:600}.muted{color:#94a3b8;font-size:12px}
footer{color:#94a3b8;font-size:12px;margin-top:32px;border-top:1px solid #e2e8f0;padding-top:10px}
@media print{body{background:#fff}main{padding:0}.box{border:1px solid #cbd5e1}}
</style></head><body><main>${body}<footer>${footer}</footer></main></body></html>`;
}

const toneBox = (tone: Tone, html: string) => `<div class="box" style="background:${COLORS[tone][0]};color:${COLORS[tone][1]}">${html}</div>`;
const tag = (tone: Tone, text: string) => `<span class="tag" style="background:${COLORS[tone][0]};color:${COLORS[tone][1]}">${esc(text)}</span>`;

export function digestHtml(g: Digest, footer = ''): string {
  const body = `<h1>${esc(g.title)}</h1><div class="sub">Generated ${esc(when(g.generatedAt))} · last ${g.period.days} days</div>
${toneBox(g.tone, `<strong>${ICON[g.tone]} ${esc(g.headline)}</strong>`)}
${g.sections.map((s) => `<h2>${tag(s.tone, ICON[s.tone])}${esc(s.heading)}</h2><ul>${s.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`).join('\n')}`;
  return page(g.title, body, footer || 'healwright · read-only report');
}

const VERDICT_TONE = { ready: 'good', 'at-risk': 'warn', 'not-ready': 'bad' } as const;
const STATUS_TONE = { pass: 'good', fail: 'bad', 'no-data': 'warn', waived: 'warn', pending: 'info' } as const;
const STATUS_TEXT = { pass: 'Met', fail: 'Not met', 'no-data': 'No data', waived: 'Waived', pending: 'Waiting' } as const;

export interface ReleasePageInput {
  workspaceName: string;
  release: Pick<Release, 'name' | 'status' | 'targetDate' | 'environment' | 'description'> & { snapshot?: Evaluation };
  evaluation: Evaluation;
  changedSinceApproval: boolean;
  slots: Array<{ role: string; decision: Signoff | null }>;
  audit: AuditEntry[];
  auditOk: boolean;
  now: number;
}

export function releaseHtml(r: ReleasePageInput, footer = ''): string {
  const shown = r.release.snapshot && r.release.status !== 'open' && r.release.status !== 'rejected' ? r.release.snapshot : r.evaluation;
  const title = `${r.release.name} · release readiness`;
  const body = `<h1>${esc(r.release.name)}</h1>
<div class="sub">${esc(r.workspaceName)} · ${esc(r.release.status)}${r.release.targetDate ? ` · target ${esc(r.release.targetDate)}` : ''}${r.release.environment ? ` · ${esc(r.release.environment)}` : ''} · as of ${esc(when(r.now))}</div>
${toneBox(VERDICT_TONE[shown.verdict], `<strong>${esc(shown.headline)}</strong>${r.release.snapshot ? `<div style="font-size:13px;margin-top:4px">Scorecard frozen at approval (${esc(when(r.release.snapshot.at))}).${r.changedSinceApproval ? ` Live data now: ${esc(r.evaluation.headline)}` : ' Live data still agrees.'}</div>` : ''}`)}
${r.release.description ? `<p>${esc(r.release.description)}</p>` : ''}
<h2>Definition of done</h2>
<table><tr><th style="width:90px">Status</th><th>Criterion</th><th>Evidence</th></tr>
${shown.results.map((c) => `<tr><td>${tag(STATUS_TONE[c.status], STATUS_TEXT[c.status])}</td><td>${esc(c.label)}${c.blocking ? '' : ' <span class="muted">(advisory)</span>'}<div class="muted">${esc(c.display)}</div></td><td class="muted">${esc(c.evidence)}</td></tr>`).join('')}
</table>
<h2>Sign-offs</h2>
<table><tr><th>Role</th><th>Decision</th></tr>
${r.slots.map((s) => `<tr><td>${esc(s.role)}</td><td>${s.decision ? `${tag(s.decision.decision === 'approve' ? (s.decision.acceptedRisk ? 'warn' : 'good') : 'bad', s.decision.decision === 'approve' ? (s.decision.acceptedRisk ? 'Approved, risk accepted' : 'Approved') : 'Rejected')} ${esc(s.decision.userName)} · ${esc(when(s.decision.at))}${s.decision.comment ? `<div class="muted">“${esc(s.decision.comment)}”</div>` : ''}` : '<span class="muted">Waiting</span>'}</td></tr>`).join('')}
</table>
<h2>Record</h2>
<p class="muted">${r.auditOk ? '✓ The audit trail passed its integrity check.' : '✗ The audit trail FAILED its integrity check.'}</p>
<table>${r.audit.slice().reverse().map((a) => `<tr><td class="muted" style="width:150px">${esc(when(a.at))}</td><td>${esc(a.summary)}</td><td class="muted" style="font-family:monospace">#${a.seq} ${esc(a.hash.slice(0, 10))}</td></tr>`).join('')}</table>`;
  return page(title, body, footer || 'healwright · read-only report');
}

/** The page shown for an expired, revoked or unknown link (same for all, so links cannot be probed). */
export function goneHtml(): string {
  return page('Link not available', '<h1>This link is not available</h1><p>It may have expired or been withdrawn. Ask the person who sent it for a new one.</p>', 'healwright');
}
