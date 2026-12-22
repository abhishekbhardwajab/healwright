import { useEffect, useMemo, useState } from 'react';
import type { TestCase } from '@model/actions';
import { api, insightsApi, type RunRecord, type Workspace } from '../api';
import { Btn, StatusBadge } from '../panels';
import { MenuButton, MenuItem, PageHeader } from '../nav';
import { useFeatures } from '../features';

export const ago = (ts: number) => {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86_400) return `${Math.floor(s / 86_400)} d ago`;
  return new Date(ts).toLocaleDateString();
};
export const dur = (n: number) => (n >= 60_000 ? `${(n / 60_000).toFixed(1)} min` : n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

type Filter = 'all' | 'failed' | 'flaky' | 'passed' | 'never';

/**
 * The test library: every test in the workspace with its latest result, so a
 * QA lead can see at a glance what is broken, flaky or never run, and open,
 * run, clone or delete a test without going through the recorder.
 */
export function TestsPage({ workspace, tests, canEdit, refreshKey, onOpen, onNew, onImport, onClone, onDelete, onError }: {
  workspace: Workspace;
  tests: TestCase[];
  canEdit: boolean;
  refreshKey: number;
  onOpen: (id: string) => void;
  onNew: () => void;
  onImport: (f: File) => void;
  onClone: (id: string) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onError: (m: string) => void;
}) {
  const on = useFeatures();
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [started, setStarted] = useState<Record<string, number>>({});
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => { insightsApi.runs(workspace.id, { limit: 1000 }).then(setRuns).catch(() => setRuns([])); }, [workspace.id, refreshKey]);

  const latest = useMemo(() => {
    const out: Record<string, { last: RunRecord; recent: RunRecord[] }> = {};
    for (const r of runs) {
      const e = (out[r.testId] ??= { last: r, recent: [] });
      if (e.recent.length < 10) e.recent.push(r);
    }
    return out;
  }, [runs]);

  const rows = tests
    .filter((t) => t.name.toLowerCase().includes(q.trim().toLowerCase()))
    .filter((t) => {
      const l = latest[t.id]?.last;
      return filter === 'all' || (filter === 'never' ? !l : l?.outcome === filter);
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const count = (f: Filter) => tests.filter((t) => (f === 'never' ? !latest[t.id] : latest[t.id]?.last.outcome === f)).length;

  const run = async (id: string) => {
    try { await api.run(id, { stepTimeoutMs: 10000, stepRetries: 1, screenshots: 'on-failure' }); setStarted((s) => ({ ...s, [id]: Date.now() })); }
    catch (e) { onError((e as Error).message); }
  };

  return (
    <div className="flex-1 min-h-0 overflow-auto bg-slate-50" data-testid="tests-page">
      <div className="max-w-6xl mx-auto p-4 space-y-3">
        <PageHeader page="tests">
          {canEdit && <label className="text-xs px-2 py-1 rounded border border-slate-300 bg-white cursor-pointer hover:bg-slate-100" title="Import a test exported as JSON">Import JSON<input type="file" accept=".json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onImport(f); }} /></label>}
          {canEdit && <Btn variant="primary" data-testid="new-test" onClick={onNew}>⏺ Record a new test</Btn>}
        </PageHeader>

        <div className="flex items-center gap-2 flex-wrap">
          <input className="inp !w-64" placeholder="Search tests" aria-label="Search tests" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="flex gap-1" role="group" aria-label="Filter by last result">
            {([['all', `All (${tests.length})`], ['failed', `Failing (${count('failed')})`], ['flaky', `Flaky (${count('flaky')})`], ['passed', `Passing (${count('passed')})`], ['never', `Never run (${count('never')})`]] as const).map(([f, label]) => (
              <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}
                className={`text-xs px-2 py-1 rounded border ${filter === f ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-slate-300 hover:bg-slate-100'}`}>{label}</button>
            ))}
          </div>
        </div>

        {tests.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center space-y-2" data-testid="tests-empty">
            <div className="text-3xl">🗂️</div>
            <p className="font-medium">No tests in {workspace.name} yet</p>
            <p className="text-sm text-slate-500">Record one in the browser, import a JSON export, or use the Chrome extension.</p>
            {canEdit && <Btn variant="primary" onClick={onNew}>⏺ Record your first test</Btn>}
          </div>
        ) : (
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <table className="w-full text-sm" data-testid="tests-table">
              <thead className="bg-slate-50 text-xs text-slate-500 text-left">
                <tr><th className="px-3 py-2 font-medium">Test</th><th className="px-3 py-2 font-medium">Last result</th><th className="px-3 py-2 font-medium">Last 10 runs</th><th className="px-3 py-2 font-medium">Steps</th><th className="px-3 py-2 font-medium">Updated</th><th className="px-3 py-2" /></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((t) => {
                  const l = latest[t.id];
                  const running = started[t.id] && (!l || l.last.startedAt < started[t.id]);
                  return (
                    <tr key={t.id} className="hover:bg-slate-50" data-testid="test-row">
                      <td className="px-3 py-2"><button className="text-indigo-700 hover:underline text-left font-medium" onClick={() => onOpen(t.id)}>{t.name}</button>{t.quarantine && <span data-testid="row-quarantined" className="ml-1.5 text-[11px] px-1.5 rounded bg-slate-600 text-white" title={`Quarantined${t.quarantine.reason ? `: ${t.quarantine.reason}` : ''}. It still runs, but its failures do not fail CI builds or send alerts.`}>Quarantined</span>}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{running ? <StatusBadge status="running" /> : l ? <><StatusBadge status={l.last.outcome} /> <span className="text-xs text-slate-500">{ago(l.last.startedAt)} · {l.last.source === 'ci' ? 'CI' : 'studio'}</span></> : <span className="text-xs text-slate-400">never run</span>}</td>
                      <td className="px-3 py-2"><RunStrip runs={l?.recent ?? []} /></td>
                      <td className="px-3 py-2 text-slate-600">{t.actions.length}</td>
                      <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">{ago(t.updatedAt)}</td>
                      <td className="px-3 py-2">
                        <div className="flex gap-1 justify-end">
                          {confirm === t.id && <>
                            <span className="text-xs text-red-700 self-center">Delete this test?</span>
                            <Btn variant="danger" data-testid="row-delete-confirm" onClick={() => { setConfirm(null); void onDelete(t.id).catch((e) => onError(e.message)); }}>Delete</Btn>
                            <Btn onClick={() => setConfirm(null)}>Keep</Btn>
                          </>}
                          <Btn onClick={() => onOpen(t.id)}>Open</Btn>
                          {canEdit && <Btn data-testid="row-run" disabled={!!running || !t.actions.length} onClick={() => void run(t.id)}>▶ Run</Btn>}
                          <MenuButton label="⋯" testid="row-more">{(close) => <>
                            <MenuItem disabled={!canEdit} onClick={() => { close(); void onClone(t.id).catch((e) => onError(e.message)); }}>Clone</MenuItem>
                            <MenuItem onClick={() => { close(); window.open(`/api/tests/${t.id}/export?format=json`); }}>Export JSON</MenuItem>
                            {(on('retries') || t.quarantine) && <MenuItem disabled={!canEdit} onClick={() => { close(); void (t.quarantine ? api.releaseQuarantine(t.id) : api.quarantine(t.id, 'Quarantined from the Tests page')).catch((e) => onError(e.message)); }}>{t.quarantine ? 'Take out of quarantine' : 'Quarantine (keep running, stop failing builds)'}</MenuItem>}
                            <MenuItem danger disabled={!canEdit} onClick={() => { close(); setConfirm(t.id); }}>Delete…</MenuItem>
                          </>}</MenuButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-slate-500">No tests match.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

const DOT: Record<string, string> = { passed: 'bg-emerald-500', failed: 'bg-red-500', flaky: 'bg-amber-400' };
/** Oldest to newest, left to right. Colour is backed by a tooltip with the word. */
export function RunStrip({ runs }: { runs: RunRecord[] }) {
  if (!runs.length) return <span className="text-xs text-slate-300">–</span>;
  return (
    <div className="flex gap-0.5" aria-label={`Last ${runs.length} runs: ${[...runs].reverse().map((r) => r.outcome).join(', ')}`}>
      {[...runs].reverse().map((r) => <span key={r.id} title={`${r.outcome} · ${new Date(r.startedAt).toLocaleString()}`} className={`w-2 h-4 rounded-sm ${DOT[r.outcome]}`} />)}
    </div>
  );
}
