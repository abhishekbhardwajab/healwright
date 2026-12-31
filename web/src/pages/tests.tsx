import { Icon } from '../icons';
import { useEffect, useState } from 'react';
import type { TestListItem } from '@model/testList';
import { api, insightsApi, type TestStatus, type Workspace } from '../api';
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

const PAGE = 100;

type Filter = 'all' | 'failed' | 'flaky' | 'passed' | 'never';
const FILTER_HINT: Record<Filter, string> = {
  all: 'Every test in this workspace', failed: 'Tests whose last run failed', flaky: 'Tests that only passed on a second try', passed: 'Tests whose last run passed', never: 'Tests nobody has run yet',
};

/**
 * The test library: every test in the workspace with its latest result, so a
 * QA lead can see at a glance what is broken, flaky or never run, and open,
 * run, clone or delete a test without going through the recorder.
 */
export function TestsPage({ workspace, tests, canEdit, refreshKey, onOpen, onNew, onExport, onImport, onClone, onDelete, onError }: {
  workspace: Workspace;
  tests: TestListItem[];
  canEdit: boolean;
  refreshKey: number;
  onOpen: (id: string) => void;
  onNew: () => void;
  onExport: (id: string) => void;
  onImport: (f: File) => void;
  onClone: (id: string) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onError: (m: string) => void;
}) {
  const on = useFeatures();
  const [latest, setLatest] = useState<Record<string, TestStatus>>({});
  const [shown, setShown] = useState(PAGE);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [started, setStarted] = useState<Record<string, number>>({});
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => { insightsApi.testStatus(workspace.id).then(setLatest).catch(() => setLatest({})); }, [workspace.id, refreshKey]);

  useEffect(() => setShown(PAGE), [workspace.id, q, filter]);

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
    <div className="page" data-testid="tests-page">
      <div className="page-body">
        <PageHeader page="tests">
          {canEdit && <label className="btn btn-plain cursor-pointer" title="Import a test exported as JSON">Import JSON<input type="file" accept=".json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onImport(f); }} /></label>}
          {canEdit && <Btn title="Open the Recorder with an empty test" variant="primary" data-testid="new-test" onClick={onNew}><Icon name="record" /> Record a new test</Btn>}
        </PageHeader>

        <div className="flex items-center gap-2 flex-wrap">
          <input title="Find a test by its name" className="inp !w-64" placeholder="Search tests" aria-label="Search tests" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="seg" role="group" aria-label="Filter by last result">
            {([['all', `All (${tests.length})`], ['failed', `Failing (${count('failed')})`], ['flaky', `Flaky (${count('flaky')})`], ['passed', `Passing (${count('passed')})`], ['never', `Never run (${count('never')})`]] as const).map(([f, label]) => (
              <button title={FILTER_HINT[f]} key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{label}</button>
            ))}
          </div>
        </div>

        {tests.length === 0 ? (
          <div className="empty" data-testid="tests-empty">
            <div className="empty-icon"><Icon name="tests" size={20} /></div>
            <p className="font-medium">No tests in {workspace.name} yet</p>
            <p className="text-sm text-slate-500">Record one in the browser, import a JSON export, or use the Chrome extension.</p>
            {canEdit && <Btn title="Open the Recorder with an empty test" variant="primary" onClick={onNew}><Icon name="record" /> Record your first test</Btn>}
          </div>
        ) : (
          <div className="card overflow-hidden">
            <table className="w-full text-sm" data-stacks data-testid="tests-table">
              <thead className="@max-2xl:hidden bg-slate-50 text-xs text-slate-500 text-left">
                <tr><th className="px-3 py-2 font-medium">Test</th><th className="px-3 py-2 font-medium">Last result</th><th className="px-3 py-2 font-medium">Last 10 runs</th><th className="px-3 py-2 font-medium">Steps</th><th className="px-3 py-2 font-medium">Updated</th><th className="px-3 py-2" /></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.slice(0, shown).map((t) => {
                  const l = latest[t.id];
                  const running = started[t.id] && (!l || l.last.startedAt < started[t.id]);
                  return (
                    <tr key={t.id} className="hover:bg-slate-50 @max-2xl:flex @max-2xl:flex-wrap @max-2xl:items-center @max-2xl:py-1.5" data-testid="test-row">
                      <td className="px-3 py-2 @max-2xl:w-full"><button title="Open this test" className="text-indigo-700 hover:underline text-left font-medium [overflow-wrap:anywhere]" onClick={() => onOpen(t.id)}>{t.name}</button>{t.quarantine && <span data-testid="row-quarantined" className="ml-1.5 text-2xs px-1.5 rounded-md bg-slate-600 text-white" title={`Quarantined${t.quarantine.reason ? `: ${t.quarantine.reason}` : ''}. It still runs, but its failures do not fail CI builds or send alerts.`}>Quarantined</span>}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{running ? <StatusBadge status="running" /> : l ? <><StatusBadge status={l.last.outcome} /> <span className="text-xs text-slate-500">{ago(l.last.startedAt)} · {l.last.source === 'ci' ? 'CI' : 'studio'}</span></> : <span className="text-xs text-slate-500">never run</span>}</td>
                      <td className="px-3 py-2 @max-2xl:hidden"><RunStrip runs={l?.recent ?? []} /></td>
                      <td className="px-3 py-2 text-slate-600 @max-2xl:hidden">{t.stepCount}</td>
                      <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap @max-2xl:hidden">{ago(t.updatedAt)}</td>
                      <td className="px-3 py-2 @max-2xl:ml-auto">
                        <div className="flex gap-1 justify-end @max-2xl:flex-wrap">
                          {confirm === t.id && <>
                            <span className="text-xs text-red-700 self-center">Delete this test?</span>
                            <Btn title="Remove the test for everyone in this workspace" variant="danger" data-testid="row-delete-confirm" onClick={() => { setConfirm(null); void onDelete(t.id).catch((e) => onError(e.message)); }}>Delete</Btn>
                            <Btn onClick={() => setConfirm(null)}>Keep</Btn>
                          </>}
                          <Btn title="See and edit its steps in the Recorder" onClick={() => onOpen(t.id)}>Open</Btn>
                          {canEdit && <Btn title="Run this test now" data-testid="row-run" disabled={!!running || !t.stepCount} onClick={() => void run(t.id)}><Icon name="play" /> Run</Btn>}
                          <MenuButton title="Copy, export or delete this test" label="More" icon="more" testid="row-more">{(close) => <>
                            <MenuItem disabled={!canEdit} onClick={() => { close(); void onClone(t.id).catch((e) => onError(e.message)); }}>Clone</MenuItem>
                            <MenuItem onClick={() => { close(); window.open(`/api/tests/${t.id}/export?format=json`); }}>Export JSON</MenuItem>
                            {on('export') && t.kind !== 'flow' && t.platform !== 'windows' && <MenuItem testid="row-export-project" onClick={() => { close(); onExport(t.id); }}>Export as a code project…</MenuItem>}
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
            {rows.length > shown && <MoreRows shown={shown} total={rows.length} what="tests" onMore={() => setShown(shown + PAGE)} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** The end of a list that shows only its first rows. */
export function MoreRows({ shown, total, what, busy, onMore }: { shown: number; total?: number; what: string; busy?: boolean; onMore: () => void }) {
  return (
    <div className="flex items-center justify-center gap-3 border-t border-slate-100 px-3 py-2.5 text-xs text-slate-500">
      <span>{total === undefined ? `The newest ${shown} ${what}` : `${shown} of ${total} ${what}`}</span>
      <Btn title="Load more of the list" data-testid="show-more" disabled={busy} onClick={onMore}>{busy ? 'Loading…' : 'Show more'}</Btn>
    </div>
  );
}

const DOT: Record<string, string> = { passed: 'bg-emerald-500', failed: 'bg-red-500', flaky: 'bg-amber-400' };
/** Oldest to newest, left to right. Colour is backed by a tooltip with the word. */
export function RunStrip({ runs }: { runs: TestStatus['recent'] }) {
  if (!runs.length) return <span className="text-xs text-slate-300">–</span>;
  return (
    <div className="flex gap-0.5" aria-label={`Last ${runs.length} runs: ${[...runs].reverse().map((r) => r.outcome).join(', ')}`}>
      {[...runs].reverse().map((r) => <span key={r.id} title={`${r.outcome} · ${new Date(r.startedAt).toLocaleString()}`} className={`w-2 h-4 rounded-sm ${DOT[r.outcome]}`} />)}
    </div>
  );
}
