import { Icon } from './icons';
import { PageHeader } from './nav';
import { useEffect, useState } from 'react';
import { bugsApi, defectsApi, type BugCandidate, type BugReport, type DefectDraft, type Role } from './api';
import { DraftReview } from './defects';
import { Btn } from './panels';
import { useFeatures } from './features';

const when = (ts: number) => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/**
 * Bug reports page: pick a failed run (studio or CI) and get a report a
 * developer can act on — steps to reproduce, expected vs actual, screenshot,
 * console errors, failed requests and history — to copy, download or file in Jira.
 */
export function BugsPage({ workspace, refreshKey, initialRun, onOpenTest }: {
  workspace: { id: string; name: string; role: Role };
  refreshKey: number;
  initialRun?: string | null;
  onOpenTest: (id: string) => void;
}) {
  const on = useFeatures();
  const canEdit = workspace.role !== 'viewer';
  const [list, setList] = useState<BugCandidate[] | null>(null);
  const [runId, setRunId] = useState<string | null>(initialRun ?? null);
  const [data, setData] = useState<{ report: BugReport; markdown: string; jira: Array<{ id: string; name: string }> } | null>(null);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<React.ReactNode>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ draft: DefectDraft; jira: Array<{ id: string; name: string }>; learned: boolean } | null>(null);
  useEffect(() => { bugsApi.list(workspace.id).then((l) => { setList(l); setRunId((r) => r ?? l[0]?.runId ?? null); }).catch((e) => setError(e.message)); }, [workspace.id, refreshKey]);
  useEffect(() => { if (initialRun) setRunId(initialRun); }, [initialRun]);
  useEffect(() => {
    setData(null); setNotice(null); setError(null); setDraft(null);
    if (runId) bugsApi.report(runId).then((d) => { setData(d); setTitle(d.report.title); }).catch((e) => setError(e.message));
  }, [runId]);

  const md = data ? data.markdown.replace(/^## .*\n/, `## ${title}\n`) : '';
  const copy = async () => { try { await navigator.clipboard.writeText(md); setNotice('Copied as Markdown: paste it into GitHub, GitLab, Azure DevOps or Jira.'); } catch { setError('The browser blocked the clipboard; use Download instead.'); } };
  const download = () => {
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    Object.assign(document.createElement('a'), { href: url, download: `${(data?.report.testName ?? 'bug').replace(/[^\w]+/g, '-').toLowerCase()}.md` }).click();
    URL.revokeObjectURL(url);
  };
  const file = async (integrationId: string) => {
    setBusy(true); setError(null);
    try { const r = await bugsApi.fileJira(runId!, integrationId, title); setNotice(r.url ? <>Filed <a title="Open this issue in a new tab" className="underline" href={r.url} target="_blank" rel="noreferrer" data-testid="bug-issue">{r.key}</a>. Later failures of this test are added to it as comments.{r.linkedLogErrors ? ` The server error${r.linkedLogErrors > 1 ? 's' : ''} at the failing step now count${r.linkedLogErrors > 1 ? '' : 's'} as ${r.key} on later runs (review it on Server logs).` : ''}</> : 'Filed in Jira.'); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const writeDraft = async () => {
    setBusy(true); setError(null);
    try { setDraft(await defectsApi.draft(runId!)); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const b = data?.report;

  return (
    <div className="page" data-testid="bugs-page">
      <div className="page-body">
        <PageHeader page="bugs" />
        <p className="text-sm text-slate-600">
          Every failed run already has what a developer needs. Pick one: healwright writes the steps to reproduce, what should have happened and what did,
          the screenshot, browser errors, failed requests and when it last passed. Edit the title, then copy, download or file it in Jira.
        </p>
        {error && <div className="text-xs text-red-700" data-testid="bug-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-xs text-emerald-700" data-testid="bug-notice">{notice}</div>}
        <div className="split">
          <div className="split-list w-72 space-y-1.5" data-testid="bug-list">
            {list?.map((c) => (
              <button title="Read the report for this failed run" key={c.runId} data-testid="bug-row" onClick={() => setRunId(c.runId)}
                className={`w-full text-left border rounded-md p-2 bg-white text-xs ${runId === c.runId ? 'border-indigo-500 ring-1 ring-indigo-200' : 'border-slate-200 hover:border-slate-300'}`}>
                <div className="font-medium text-sm truncate">{c.testName}</div>
                <div className="text-slate-500 truncate">{c.failedStep !== undefined ? `Step ${c.failedStep + 1}: ${c.stepName ?? ''}` : c.error}</div>
                <div className="text-slate-500">{when(c.startedAt)} · {c.source === 'ci' ? `CI${c.branch ? ` ${c.branch}` : ''}` : 'studio'}{c.environment ? ` · ${c.environment}` : ''}</div>
              </button>
            ))}
            {list && !list.length && !initialRun && <div className="text-xs text-slate-500 border border-dashed border-slate-300 rounded-md p-3" data-testid="bug-empty">No failed runs in the last 30 days. Nice.</div>}
          </div>
          <div className="flex-1 min-w-0">
            {draft && <DraftReview draft={draft.draft} jira={draft.jira} canEdit={canEdit} learned={draft.learned} onClose={() => setDraft(null)} />}
            {b && !draft && (
              <div className="card p-4 space-y-3 text-sm [overflow-wrap:anywhere]" data-testid="bug-report">
                <input title="The title of the bug. Change it before you copy or file it" data-testid="bug-title" className="inp font-semibold !text-base" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Bug title" />
                <div className="flex flex-wrap gap-2">
                  {canEdit && on('defects') && <Btn title="Rewrite the report the way your team writes bugs" data-testid="bug-team-style" variant="primary" disabled={busy} onClick={() => void writeDraft()}><Icon name="defects" /> Write in our team's style</Btn>}
                  <Btn title="Copy the report to paste into any bug tracker" data-testid="bug-copy" variant={canEdit && on('defects') ? undefined : 'primary'} onClick={() => void copy()}>Copy as Markdown</Btn>
                  <Btn title="Save the report as a text file" data-testid="bug-download" onClick={download}>Download .md</Btn>
                  {canEdit && data!.jira.map((j) => <Btn title="Create a Jira issue from this report" key={j.id} data-testid="bug-jira" disabled={busy} onClick={() => void file(j.id)}>File in {j.name}</Btn>)}
                  {canEdit && on('alerts') && !data!.jira.length && <span className="text-2xs text-slate-500 self-center">Add a Jira integration under Alerts to file issues from here.</span>}
                  <div className="flex-1" />
                  <Btn title="Open the test in the Recorder" onClick={() => onOpenTest(b.testId)}>Open the test</Btn>
                </div>
                <table className="text-xs"><tbody>
                  {b.environment.map((e) => <tr key={e.label}><td className="pr-3 text-slate-500 align-top">{e.label}</td><td className="break-all">{/^https?:\/\//.test(e.value) ? <a title="Open in a new tab" className="text-indigo-700 underline" href={e.value} target="_blank" rel="noreferrer">{e.value}</a> : e.value}</td></tr>)}
                </tbody></table>
                <div>
                  <div className="font-medium">Steps to reproduce</div>
                  <ol className="list-decimal pl-6 text-slate-700" data-testid="bug-steps">
                    {b.steps.map((s, i) => <li key={i} className={b.failedStep === i + 1 ? 'text-red-700 font-medium' : ''}>{s}{b.failedStep === i + 1 ? '  ← fails here' : ''}</li>)}
                  </ol>
                </div>
                <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
                  <div className="bg-emerald-50 border border-emerald-200 rounded-md p-2"><div className="text-xs font-medium text-emerald-800">Expected</div><div data-testid="bug-expected">{b.expected}</div></div>
                  <div className="bg-red-50 border border-red-200 rounded-md p-2"><div className="text-xs font-medium text-red-800">Actual</div><div data-testid="bug-actual">{b.actual}</div></div>
                </div>
                {b.evidence.screenshot && <img src={`/artifacts/${b.evidence.screenshot}`} alt="Screenshot at the failure" className="border rounded-md max-h-72" />}
                <Evidence label="Browser console errors" items={b.evidence.consoleErrors} />
                <Evidence label="Uncaught page errors" items={b.evidence.pageErrors} />
                <Evidence label="Failed network requests" items={b.evidence.failedRequests} />
                <Evidence label="Server logs" items={b.evidence.serverLogs ?? []} />
                {b.history.length > 0 && <ul className="text-xs text-slate-600 list-disc pl-5" data-testid="bug-history">{b.history.map((h) => <li key={h}>{h}</li>)}</ul>}
                {b.error && <details><summary title="The technical message, for developers" className="text-xs text-slate-500 cursor-pointer">Error from the test run</summary><pre className="text-2xs bg-slate-50 p-2 rounded-md whitespace-pre-wrap">{b.error}</pre></details>}
              </div>
            )}
            {!b && runId && !error && <div className="text-sm text-slate-500">Writing the report…</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

function Evidence({ label, items }: { label: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <div className="text-xs font-medium text-slate-700">{label} ({items.length})</div>
      <pre className="text-2xs bg-code text-code-text p-2 rounded-md whitespace-pre-wrap max-h-40 overflow-auto">{items.join('\n')}</pre>
    </div>
  );
}
