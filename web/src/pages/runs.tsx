import { useEffect, useState } from 'react';
import { insightsApi, type RunRecord, type Workspace } from '../api';
import { Btn, StatusBadge } from '../panels';
import { PageHeader } from '../nav';
import { ago, dur } from './tests';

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
  useEffect(() => {
    insightsApi.runs(workspace.id, { limit: 300, source: source === 'all' ? undefined : source }).then((r) => { setRuns(r); setError(null); }).catch((e) => setError(e.message));
  }, [workspace.id, source, refreshKey]);

  const rows = (runs ?? []).filter((r) => (outcome === 'all' || r.outcome === outcome) && r.testName.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="flex-1 min-h-0 overflow-auto bg-slate-50" data-testid="runs-page">
      <div className="max-w-6xl mx-auto p-4 space-y-3">
        <PageHeader page="runs" />
        <div className="flex items-center gap-2 flex-wrap">
          <input className="inp !w-64" placeholder="Search by test name" aria-label="Search runs" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="inp !w-36" aria-label="Run source" value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
            <option value="all">Studio and CI</option><option value="studio">Studio only</option><option value="ci">CI only</option>
          </select>
          <select className="inp !w-36" aria-label="Outcome" value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
            <option value="all">Any result</option><option value="failed">Failed</option><option value="flaky">Flaky</option><option value="passed">Passed</option>
          </select>
          {runs && <span className="text-xs text-slate-500">{rows.length} of {runs.length} runs</span>}
        </div>
        {runs && runs.length > 0 && <Last24h runs={runs} onPick={setOutcome} />}
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">⚠ {error}</div>}
        {runs && runs.length === 0 && (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center space-y-1" data-testid="runs-empty">
            <div className="text-3xl">▶️</div>
            <p className="font-medium">No runs yet</p>
            <p className="text-sm text-slate-500">Run a test from the Tests page or the recorder, or send CI results here (see Run in CI).</p>
          </div>
        )}
        {runs && runs.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-100" data-testid="runs-list">
            {rows.map((r) => (
              <div key={r.id} data-testid="run-row">
                <button className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-slate-50" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <span className="w-16"><StatusBadge status={r.outcome} /></span>
                  <span className="flex-1 min-w-0">
                    <span className="font-medium text-sm">{r.testName}</span>
                    {r.error && <span className="block text-xs text-red-700 truncate">{r.error}</span>}
                  </span>
                  <span className="text-xs text-slate-500 whitespace-nowrap">{r.source === 'ci' ? `CI${r.ci?.branch ? ` · ${r.ci.branch}` : ''}${r.ci?.commit ? ` · ${r.ci.commit.slice(0, 7)}` : ''}` : 'Studio'}</span>
                  {r.heals.length > 0 && <span className="text-[10px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-800" title="Steps that were healed in this run">🩹 {r.heals.length} healed</span>}
                  {r.attempts > 1 && <span className="text-[10px] text-slate-500">{r.attempts} attempts</span>}
                  <span className="text-xs text-slate-500 w-16 text-right">{dur(r.durationMs)}</span>
                  <span className="text-xs text-slate-500 w-24 text-right" title={new Date(r.startedAt).toLocaleString()}>{ago(r.startedAt)}</span>
                </button>
                {open === r.id && (
                  <div className="px-3 pb-3 pl-[5.5rem] space-y-2" data-testid="run-detail">
                    <ol className="text-xs space-y-0.5">
                      {r.steps.map((s) => (
                        <li key={s.index} className={`flex gap-2 ${s.status === 'failed' ? 'text-red-700 font-medium' : 'text-slate-700'}`}>
                          <span className="w-5 text-right text-slate-400">{s.index + 1}</span>
                          <span className="w-14"><StatusBadge status={s.status} /></span>
                          <span className="flex-1">{s.name}{s.healed ? ' 🩹' : ''}{s.error ? ` · ${s.error}` : ''}</span>
                          {s.durationMs !== undefined && <span className="text-slate-400">{dur(s.durationMs)}</span>}
                        </li>
                      ))}
                    </ol>
                    <div className="flex gap-2">
                      <Btn onClick={() => onOpenTest(r.testId)}>Open test</Btn>
                      {r.ci?.runUrl && /^https?:\/\//.test(r.ci.runUrl) && <a className="text-xs px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-100" href={r.ci.runUrl} target="_blank" rel="noreferrer noopener">Open CI run ↗</a>}
                    </div>
                  </div>
                )}
              </div>
            ))}
            {rows.length === 0 && <div className="px-3 py-6 text-center text-sm text-slate-500">No runs match.</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/** "In the last 24 hours" counts, each a shortcut to that filter. */
function Last24h({ runs, onPick }: { runs: RunRecord[]; onPick: (o: 'failed' | 'flaky' | 'passed') => void }) {
  const since = Date.now() - 86_400_000;
  const recent = runs.filter((r) => r.startedAt >= since);
  const n = (o: string) => recent.filter((r) => r.outcome === o).length;
  const tile = (o: 'failed' | 'flaky' | 'passed', label: string, cls: string) => (
    <button onClick={() => onPick(o)} className={`flex-1 text-left bg-white border rounded-lg px-3 py-2 hover:shadow-sm ${cls}`} data-testid={`last24-${o}`}>
      <div className="text-xl font-semibold">{n(o)}</div><div className="text-xs text-slate-600">{label}</div>
    </button>
  );
  return (
    <div className="space-y-1">
      <div className="text-xs text-slate-500">Last 24 hours · {recent.length} runs</div>
      <div className="flex gap-2">
        {tile('failed', 'failed: look at these first', 'border-red-200')}
        {tile('flaky', 'flaky: passed only on a retry', 'border-amber-200')}
        {tile('passed', 'passed', 'border-emerald-200')}
      </div>
    </div>
  );
}
