import { Icon } from '../icons';
import { useEffect, useRef, useState } from 'react';
import { insightsApi, type RunCounts, type RunRecord, type Workspace } from '../api';
import { Btn, StatusBadge } from '../panels';
import { PageHeader } from '../nav';
import { ago, dur, MoreRows } from './tests';

const PAGE = 100;

/**
 * Every recent run in the workspace, from the studio and from CI, newest first.
 * Answers the first questions after a red build: what failed, where (which
 * step, which branch and commit), and was it a real failure or a flaky one.
 */
export function RunsPage({ workspace, refreshKey, onOpenTest }: { workspace: Workspace; refreshKey: number; onOpenTest: (id: string) => void }) {
  const [runs, setRuns] = useState<RunRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<'all' | 'studio' | 'ci'>('all');
  const [outcome, setOutcome] = useState<'all' | 'failed' | 'flaky' | 'passed'>('all');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [next, setNext] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [day, setDay] = useState<RunCounts | null>(null);
  const [any, setAny] = useState<boolean | null>(null);
  const from = source === 'all' ? undefined : source;
  const query = { source: from, outcome: outcome === 'all' ? undefined : outcome, q: q.trim() || undefined };
  // Which list is on screen: an answer for another one (typed on, switched filter) is dropped.
  const list = useRef(0);
  const pages = useRef(1);
  useEffect(() => { pages.current = 1; }, [workspace.id, source, outcome, q]);
  useEffect(() => {
    const mine = ++list.current;
    // When new runs arrive, as many rows as were on screen are loaded again.
    const t = setTimeout(() => {
      insightsApi.runs(workspace.id, { ...query, limit: Math.min(1000, PAGE * pages.current) })
        .then((r) => { if (mine === list.current) { setRuns(r.json); setNext(r.next); setBusy(false); setError(null); } })
        .catch((e) => { if (mine === list.current) { setBusy(false); setError(e.message); } });
    }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [workspace.id, source, outcome, q, refreshKey]);
  useEffect(() => {
    let current = true;
    Promise.all([insightsApi.runCounts(workspace.id, { source: from, since: Date.now() - 86_400_000 }), insightsApi.runCounts(workspace.id)])
      .then(([d, all]) => { if (current) { setDay(d); setAny(all.total > 0); } }).catch((e) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [workspace.id, source, refreshKey]);
  const more = () => {
    const mine = list.current;
    setBusy(true);
    insightsApi.runs(workspace.id, { ...query, limit: PAGE, cursor: next })
      .then((r) => { if (mine === list.current) { pages.current++; setRuns((x) => [...(x ?? []), ...r.json]); setNext(r.next); } })
      .catch((e) => { if (mine === list.current) setError(e.message); })
      .finally(() => { if (mine === list.current) setBusy(false); });
  };
  const rows = runs ?? [];
  return (
    <div className="page" data-testid="runs-page">
      <div className="page-body">
        <PageHeader page="runs" />
        <div className="flex items-center gap-2 flex-wrap">
          <input title="Find runs by the name of the test" className="inp !w-64" placeholder="Search by test name" aria-label="Search runs" value={q} onChange={(e) => setQ(e.target.value)} />
          <select title="Runs from the studio, from CI, or both" className="inp !w-36" aria-label="Run source" value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
            <option value="all">Studio and CI</option><option value="studio">Studio only</option><option value="ci">CI only</option>
          </select>
          <select title="Only passed, failed or flaky runs" className="inp !w-36" aria-label="Outcome" value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
            <option value="all">Any result</option><option value="failed">Failed</option><option value="flaky">Flaky</option><option value="passed">Passed</option>
          </select>
        </div>
        {any && day && <Last24h counts={day} onPick={setOutcome} />}
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2"><Icon name="warn" /> {error}</div>}
        {any === false && (
          <div className="empty" data-testid="runs-empty">
            <div className="empty-icon"><Icon name="runs" size={20} /></div>
            <p className="font-medium">No runs yet</p>
            <p className="text-sm text-slate-500">Run a test from the Tests page or the recorder, or send CI results here (see Run in CI).</p>
          </div>
        )}
        {any && runs && (
          <div className="card divide-y divide-slate-100" data-testid="runs-list">
            {rows.map((r) => (
              <div key={r.id} data-testid="run-row">
                <button title={open === r.id ? 'Close the details' : 'See the details of this run'} className="w-full flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-slate-50" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <span className="w-16"><StatusBadge status={r.outcome} /></span>
                  <span className="min-w-0 flex-1 @max-2xl:basis-[calc(100%-5rem)]">
                    <span className="font-medium text-sm">{r.testName}</span>
                    {r.error && <span className="block text-xs text-red-700 truncate">{r.error}</span>}
                  </span>
                  <span className="max-w-full truncate text-xs text-slate-500">{r.source === 'ci' ? `CI${r.ci?.branch ? ` · ${r.ci.branch}` : ''}${r.ci?.commit ? ` · ${r.ci.commit.slice(0, 7)}` : ''}` : 'Studio'}</span>
                  {r.heals.length > 0 && <span className="text-3xs px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-800" title="Steps that were healed in this run"><Icon name="heal" /> {r.heals.length} healed</span>}
                  {r.attempts > 1 && <span className="text-3xs text-slate-500">{r.attempts} attempts</span>}
                  <span className="text-xs text-slate-500 text-right @2xl:w-16">{dur(r.durationMs)}</span>
                  <span className="text-xs text-slate-500 text-right @2xl:w-24" title={new Date(r.startedAt).toLocaleString()}>{ago(r.startedAt)}</span>
                </button>
                {open === r.id && (
                  <div className="px-3 pb-3 @2xl:pl-[5.5rem] space-y-2" data-testid="run-detail">
                    <ol className="text-xs space-y-0.5">
                      {r.steps.map((s) => (
                        <li key={s.index} className={`flex gap-2 ${s.status === 'failed' ? 'text-red-700 font-medium' : 'text-slate-700'}`}>
                          <span className="w-5 text-right text-slate-500">{s.index + 1}</span>
                          <span className="w-14"><StatusBadge status={s.status} /></span>
                          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{s.name}{s.healed ? ' (healed)' : ''}{s.error ? ` · ${s.error}` : ''}</span>
                          {s.durationMs !== undefined && <span className="text-slate-500">{dur(s.durationMs)}</span>}
                        </li>
                      ))}
                    </ol>
                    <div className="flex gap-2">
                      <Btn title="Open the test in the Recorder" onClick={() => onOpenTest(r.testId)}>Open test</Btn>
                      {r.ci?.runUrl && /^https?:\/\//.test(r.ci.runUrl) && <a title="Open this run in your CI system" className="btn btn-plain" href={r.ci.runUrl} target="_blank" rel="noreferrer noopener">Open CI run ↗</a>}
                    </div>
                  </div>
                )}
              </div>
            ))}
            {next && <MoreRows shown={rows.length} what="runs" busy={busy} onMore={more} />}
            {rows.length === 0 && <div className="px-3 py-6 text-center text-sm text-slate-500">No runs match.</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/** "In the last 24 hours" counts, each a shortcut to that filter. */
function Last24h({ counts, onPick }: { counts: RunCounts; onPick: (o: 'failed' | 'flaky' | 'passed') => void }) {
  const tile = (o: 'failed' | 'flaky' | 'passed', label: string, cls: string) => (
    <button title="Show only these runs" onClick={() => onPick(o)} className={`flex flex-1 items-baseline gap-2 text-left @lg:block bg-white border rounded-lg px-3 py-2 hover:shadow-sm ${cls}`} data-testid={`last24-${o}`}>
      <div className="text-xl font-semibold">{counts[o]}</div><div className="text-xs text-slate-600">{label}</div>
    </button>
  );
  return (
    <div className="space-y-1">
      <div className="text-xs text-slate-500">Last 24 hours · {counts.total} runs</div>
      <div className="flex flex-col gap-2 @lg:flex-row">
        {tile('failed', 'failed: look at these first', 'border-red-200')}
        {tile('flaky', 'flaky: passed only on a retry', 'border-amber-200')}
        {tile('passed', 'passed', 'border-emerald-200')}
      </div>
    </div>
  );
}
