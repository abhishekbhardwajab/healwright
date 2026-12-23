import { proofLine, unproven } from './prove.js';
import type { GitHubClient } from './github.js';
import type { RunReport, TestRunResult } from './types.js';
import { CATEGORY_LABEL } from '../triage/types.js';

/**
 * One comment per pull request and job, rewritten on every push. Test names,
 * errors and file names can hold text from the page or the pull request, so
 * all of it is escaped: no links, images, HTML or @mentions get through.
 */

const plain = (s: string, n = 200) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return (one.length > n ? one.slice(0, n - 1) + '…' : one)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]()#+!|~$]/g, '\\$&')
    .replace(/@/g, '@\u200b').replace(/:\/\//g, ':\u200b//').replace(/www\./gi, 'www\u200b.');
};

/** Host only: the address may carry credentials or a preview token. */
const hostOf = (u: string) => { try { return new URL(u).host; } catch { return ''; } };

export function commentMarker(env: NodeJS.ProcessEnv): string {
  const job = `${env.GITHUB_WORKFLOW ?? 'healwright'}/${env.GITHUB_JOB ?? 'run'}`.replace(/[^\w./ -]/g, '').replace(/--+/g, '-').slice(0, 120);
  return `<!-- healwright-check: ${job} -->`;
}

export function commentBody(r: RunReport, o: { marker: string; headSha?: string; exitCode: number }): string {
  const s = r.selection;
  const failed = r.tests.filter((t) => t.outcome === 'failed' && !t.quarantined);
  const T = r.totals;
  const title = !T.total ? 'No browser tests needed' : failed.length ? `${failed.length} browser test${failed.length > 1 ? 's' : ''} failed` : unproven(r).length ? `${unproven(r).length} new or changed test${unproven(r).length > 1 ? 's are' : ' is'} not stable` : o.exitCode ? 'A browser test was flaky' : `Browser tests passed`;
  const out = [o.marker, `### ${o.exitCode ? '❌' : '✅'} ${title}`, ''];
  const facts = [
    ...(T.total ? [`${T.passed} passed`, `${T.failed} failed`, ...(T.flaky ? [`${T.flaky} flaky`] : []), ...(T.skipped ? [`${T.skipped} skipped`] : [])] : []),
    ...(o.headSha ? [`commit ${o.headSha.slice(0, 7)}`] : []),
    ...(r.options.baseUrl ? [`on ${plain(hostOf(r.options.baseUrl))}`] : []),
  ];
  if (facts.length) out.push(facts.join(' · '), '');
  if (failed.length) {
    for (const t of failed.slice(0, 10)) out.push(...failure(t));
    if (failed.length > 10) out.push(`And ${failed.length - 10} more, in the report.`, '');
  }
  if (r.proof?.tests.length) {
    out.push(`**New and changed tests, run ${r.proof.runs} times**`, '', ...r.proof.tests.slice(0, 20).map((t) => `- ${t.verdict === 'stable' ? '✅' : '❌'} ${plain(t.name, 100)} ${plain(proofLine(t), 300)}${t.quarantined ? ' (quarantined, not counted)' : ''}`));
    if (r.proof.tests.length > 20) out.push(`- and ${r.proof.tests.length - 20} more`);
    out.push('');
  }
  const flaky = r.tests.filter((t) => t.outcome === 'flaky');
  if (flaky.length) out.push(`**Passed only on a re-run:** ${flaky.slice(0, 10).map((t) => plain(t.name, 80)).join(', ')}`, '');
  const quarantined = r.tests.filter((t) => t.outcome === 'failed' && t.quarantined);
  if (quarantined.length) out.push(`**Failed in quarantine, not counted:** ${quarantined.slice(0, 10).map((t) => plain(t.name, 80)).join(', ')}`, '');
  if (s) out.push(...why(s));
  if (r.ci.runUrl && /^https:\/\/[^\s()<>]+$/.test(r.ci.runUrl)) out.push(`[Run, report and screenshots](${r.ci.runUrl})`);
  return out.join('\n').trimEnd() + '\n';
}

function failure(t: TestRunResult): string[] {
  const step = t.failedStep !== undefined ? ` at step ${t.failedStep + 1}: ${plain(t.stepNames[t.failedStep] ?? '', 120)}` : '';
  return [
    `**${plain(t.name, 120)}** failed${step}`,
    ...(t.triage ? [`- Likely cause: ${CATEGORY_LABEL[t.triage.category]}. ${plain(t.triage.headline, 250)}`, `- Next: ${plain(t.triage.nextStep, 250)}`] : [`- ${plain(t.error ?? 'failed', 300)}`]),
    '',
  ];
}

function why(s: NonNullable<RunReport['selection']>): string[] {
  if (!s.picked.length) return [`None of the ${s.files} changed file(s) affects the ${s.outOf} tests.`, ''];
  if (s.all) return [`Ran all ${s.outOf} tests: ${plain(s.all)}.`, ''];
  return [
    `<details><summary>Ran ${s.picked.length} of ${s.outOf} tests, picked from the changed files</summary>`, '',
    ...s.picked.slice(0, 30).map((p) => `- ${plain(p.name, 100)}: ${p.reasons.slice(0, 3).map((x) => plain(x, 160)).join('; ')}`),
    ...(s.picked.length > 30 ? [`- and ${s.picked.length - 30} more`] : []),
    ...(s.unmatched.length ? ['', `No test found for: ${s.unmatched.slice(0, 10).map((x) => plain(x, 120)).join(', ')}${s.unmatched.length > 10 ? ` and ${s.unmatched.length - 10} more` : ''}`] : []),
    '', '</details>', '',
  ];
}

/** Creates the comment, or rewrites this job's earlier one. */
export async function upsertComment(gh: GitHubClient, pr: number, marker: string, body: string): Promise<'created' | 'updated'> {
  const me = await gh.whoAmI();
  for (let page = 1; page <= 20; page++) {
    const list = await gh.get<Array<{ id: number; body?: string; user?: { login: string } }>>(`/issues/${pr}/comments?per_page=100&page=${page}`);
    // Only our own: anyone can paste the marker into a comment of theirs.
    const mine = list.find((c) => c.user?.login === me && c.body?.startsWith(marker));
    if (mine) { await gh.send('PATCH', `/issues/comments/${mine.id}`, { body }); return 'updated'; }
    if (list.length < 100) break;
  }
  await gh.send('POST', `/issues/${pr}/comments`, { body });
  return 'created';
}
