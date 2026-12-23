import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bugLabel } from './mutate.js';
import type { BugResult, BugScore, Trial } from './score.js';

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Page text ends up in these reports, so nothing in it may turn into markup, a link or a mention. */
const md = (s: string) => s.replace(/\s+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_[\]()#!|~$]/g, '\\$&').replace(/@/g, '@\u200b').replace(/:\/\//g, ':\u200b//').replace(/www\./gi, 'www\u200b.');

/** "GET /api/orders" */
const short = (e: string) => e.replace(/^(\S+) https?:\/\/[^/\s]+/, '$1 ').replace(/\s+/g, ' ');

export const describeBug = (b: Pick<BugResult, 'endpoint' | 'kind' | 'path'>) => `${short(b.endpoint)} ${bugLabel(b)}`;

/** What to add to the test so it would have noticed. */
export function advice(t: Trial): string {
  const after = t.step ? `After step ${t.step} ` : '';
  if (t.expected && t.shown) return `${after}the page showed "${t.shown}" instead of "${t.expected}". Add a check for "${t.expected}".`;
  if (t.expected) return `${after}"${t.expected}" was gone from the page. Add a check for it.`;
  return `${after}the page also showed "${t.shown ?? ''}". Add a check for what should be there.`;
}

export const headline = (r: BugScore) => (r.score === null ? 'No score: no planted bug changed what a person would see' : `Bug-catching score ${r.score}%: your tests noticed ${r.caught} of ${r.caught + r.missed} planted bugs`);

const missedOf = (r: BugScore) => r.bugs.filter((b) => b.verdict === 'missed').map((b) => {
  const trial = r.trials.find((t) => t.bugId === b.id && t.verdict === 'missed')!;
  return { bug: b, trial, test: r.tests.find((t) => t.testId === trial.testId)! };
});

const leftOut = (r: BugScore) => [
  r.ignored ? `${r.ignored} planted bug(s) changed nothing on the page and are not counted.` : '',
  r.untried ? `${r.untried} more possible bug(s) were not tried (raise --max-bugs).` : '',
].filter(Boolean);

export function consoleSummary(r: BugScore): string {
  const out = [headline(r)];
  const missed = missedOf(r);
  if (missed.length) {
    out.push('', 'Nobody would have noticed:');
    for (const m of missed) out.push(`  - ${describeBug(m.bug)}`, `      ${m.test.name}: ${advice(m.trial)}`);
  }
  const skipped = r.tests.filter((t) => t.skipped);
  if (skipped.length) out.push('', 'Not scored:', ...skipped.map((t) => `  - ${t.name}: ${t.skipped}`));
  const rest = leftOut(r);
  if (rest.length) out.push('', ...rest);
  return out.join('\n');
}

export function bugScoreMarkdown(r: BugScore): string {
  const out = [`### ${md(headline(r))}`, ''];
  const missed = missedOf(r);
  if (missed.length) {
    out.push('**Bugs no test noticed**', '');
    for (const m of missed.slice(0, 20)) out.push(`- ${md(describeBug(m.bug))}. ${md(m.test.name)}: ${md(advice(m.trial))}`);
    if (missed.length > 20) out.push(`- and ${missed.length - 20} more in the report`);
    out.push('');
  }
  out.push('| Test | Caught | Missed | |', '| --- | --- | --- | --- |', ...r.tests.map((t) => `| ${md(t.name)} | ${t.skipped ? '' : t.caught} | ${t.skipped ? '' : t.missed} | ${md(t.skipped ?? '')} |`), '');
  out.push(...leftOut(r).flatMap((l) => [l, '']));
  return out.join('\n');
}

const VERDICT: Record<Trial['verdict'], string> = { caught: 'Caught', missed: 'Missed', 'no-effect': 'Nothing changed on the page', 'not-reached': 'Not used in this run' };

export function bugScoreHtml(r: BugScore): string {
  const name = (id: string) => r.tests.find((t) => t.testId === id)?.name ?? id;
  const missed = missedOf(r);
  const row = (b: BugResult) => {
    const detail = r.trials.filter((t) => t.bugId === b.id).map((t) => `<div><b>${html(name(t.testId))}</b>: ${VERDICT[t.verdict]}${t.verdict === 'caught' ? `${t.by === 'check' ? ' by a check' : ''}${t.error ? `, ${html(t.error)}` : ''}` : t.verdict === 'missed' ? `. ${html(advice(t))}` : ''}</div>`).join('');
    return `<tr><td class="v ${b.verdict}">${VERDICT[b.verdict]}</td><td><code>${html(short(b.endpoint))}</code><br>${html(bugLabel(b))}</td><td>${detail}</td></tr>`;
  };
  const rank = { missed: 0, caught: 1, 'no-effect': 2, 'not-reached': 3 };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>healwright bug-catching score${r.score === null ? '' : `: ${r.score}%`}</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;margin:0;padding:24px;color:#111827;background:#f9fafb}main{max-width:1100px;margin:auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}.m{color:#4b5563}code{font-size:12px;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #e5e7eb}td,th{border-top:1px solid #e5e7eb;padding:8px 10px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
.v{white-space:nowrap;font-weight:600;color:#4b5563}.v.caught{color:#15803d}.v.missed{color:#b91c1c}
</style></head><body><main>
<h1>${html(headline(r))}</h1>
<p class="m">${new Date(r.startedAt).toISOString()}, ${Math.round((r.finishedAt - r.startedAt) / 1000)}s. Each bug changes one answer the page gets from its server. A test catches it by failing.${leftOut(r).map((l) => ` ${html(l)}`).join('')}</p>
${missed.length ? `<h2>Checks to add</h2><ul>${missed.map((m) => `<li><b>${html(m.test.name)}</b>: ${html(advice(m.trial))} <span class="m">(${html(describeBug(m.bug))})</span></li>`).join('')}</ul>` : ''}
<h2>Tests</h2><table><thead><tr><th>Test</th><th>Caught</th><th>Missed</th><th>Note</th></tr></thead><tbody>${r.tests.map((t) => `<tr><td>${html(t.name)}</td><td>${t.skipped ? '' : t.caught}</td><td>${t.skipped ? '' : t.missed}</td><td>${html(t.skipped ? `Not scored: ${t.skipped}` : '')}</td></tr>`).join('')}</tbody></table>
${r.bugs.length ? `<h2>Planted bugs</h2><table><thead><tr><th>Result</th><th>Bug</th><th>What each test did</th></tr></thead><tbody>${[...r.bugs].sort((a, b) => rank[a.verdict] - rank[b.verdict]).map(row).join('')}</tbody></table>` : ''}
</main></body></html>
`;
}

export function writeBugScore(r: BugScore, dir: string): { html: string; json: string; markdown: string } {
  mkdirSync(dir, { recursive: true });
  const files = { html: path.join(dir, 'index.html'), json: path.join(dir, 'bug-score.json'), markdown: path.join(dir, 'summary.md') };
  writeFileSync(files.json, JSON.stringify(r, null, 2) + '\n');
  writeFileSync(files.html, bugScoreHtml(r));
  writeFileSync(files.markdown, bugScoreMarkdown(r));
  return files;
}
