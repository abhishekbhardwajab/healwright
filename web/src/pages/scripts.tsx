import { Icon } from '../icons';
import { useEffect, useMemo, useState } from 'react';
import { integrationsApi, scriptsApi, type Integration, type PublicSuite, type RuntimePreset, type ScriptRun, type ScriptRunSummary, type SuiteInput, type SuiteNotify, type Workspace } from '../api';
import { Btn, Field, Modal } from '../panels';
import { PageHeader } from '../nav';
import { SuiteImport } from './suite-import';
import { ago, dur } from './tests';

type Info = Awaited<ReturnType<typeof scriptsApi.info>>;

const STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: 'Queued', cls: 'bg-slate-100 text-slate-700' },
  running: { label: 'Running', cls: 'bg-blue-100 text-blue-800' },
  passed: { label: 'Passed', cls: 'bg-green-100 text-green-800' },
  failed: { label: 'Failed', cls: 'bg-red-100 text-red-800' },
  error: { label: 'Could not run', cls: 'bg-amber-100 text-amber-900' },
  timeout: { label: 'Timed out', cls: 'bg-amber-100 text-amber-900' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600' },
};
export function RunBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? STATUS.queued;
  return <span data-testid="script-run-status" className={`text-2xs px-1.5 py-0.5 rounded-md font-medium whitespace-nowrap ${s.cls}`}>{s.label}</span>;
}

const CRON_PRESETS: Array<[string, string]> = [
  ['Every weekday 07:00', '0 7 * * 1-5'], ['Every night 02:00', '0 2 * * *'], ['Every hour', '0 * * * *'], ['Every 15 minutes', '*/15 * * * *'], ['Mondays 09:00', '0 9 * * 1'],
];
const WHEN_LABEL: Record<SuiteNotify['when'], string> = { always: 'Every run', failure: 'Only when it fails', change: 'When the result changes' };
const localZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

/**
 * Script suites: tests people already have, in any language or framework,
 * run here on demand or on a schedule, with results sent where the team
 * wants them.
 */
export function ScriptsPage({ workspace, refreshKey, onAlerts }: { workspace: Workspace; refreshKey: number; onAlerts: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [suites, setSuites] = useState<PublicSuite[] | null>(null);
  const [runs, setRuns] = useState<ScriptRunSummary[]>([]);
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<PublicSuite | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  /** A link somebody pasted, carried over when they choose to fill in the form themselves. */
  const [startUrl, setStartUrl] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('run'));
  const [tick, setTick] = useState(0);
  const owner = workspace.role === 'owner';
  const canRun = workspace.role === 'owner' || workspace.role === 'editor';

  useEffect(() => { scriptsApi.info().then(setInfo).catch((e) => setError(e.message)); }, []);
  useEffect(() => {
    let alive = true;
    Promise.all([scriptsApi.list(workspace.id), scriptsApi.runs(workspace.id, selected ?? undefined, 100)])
      .then(([s, r]) => { if (!alive) return; setSuites(s); setRuns(r); setError(null); })
      .catch((e) => alive && setError(e.message));
    if (canRun) integrationsApi.list(workspace.id).then((l) => alive && setIntegrations(l)).catch(() => {});
    return () => { alive = false; };
  }, [workspace.id, selected, tick, refreshKey]);
  const live = runs.some((r) => r.status === 'queued' || r.status === 'running');
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), live ? 2000 : 15_000); return () => clearInterval(t); }, [live]);

  const pickRun = (id: string | null) => { setOpenRun(id); history.replaceState(null, '', id ? `#/scripts?run=${id}` : '#/scripts'); };
  const runNow = async (s: PublicSuite) => {
    try { const r = await scriptsApi.run(workspace.id, s.id); setSelected(s.id); pickRun(r.id); setTick((n) => n + 1); } catch (e) { setError((e as Error).message); }
  };
  const suiteName = (id: string) => suites?.find((s) => s.id === id)?.name ?? 'Deleted suite';

  return (
    <div className="page" data-testid="scripts-page">
      <div className="page-body">
        <PageHeader page="scripts">
          {info && <span className="text-xs text-slate-500" title={info.executor.description}>Runs in: {info.executor.id === 'docker' ? 'Docker' : 'this machine'}{info.running ? ` · ${info.running} running` : ''}{info.queued ? ` · ${info.queued} waiting` : ''}</span>}
          {owner && <Btn title="Bring tests you already have, in any language" variant="primary" data-testid="new-suite" onClick={() => setImporting(true)}>+ Add your tests</Btn>}
        </PageHeader>
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2" role="alert"><Icon name="warn" /> {error}</div>}

        {suites && suites.length === 0 && <Empty info={info} owner={owner} onNew={() => setImporting(true)} />}

        {suites && suites.length > 0 && (
          <div className="grid gap-3 @3xl:grid-cols-2" data-testid="suite-list">
            {suites.map((s) => (
              <div key={s.id} data-testid="suite-card" className={`bg-white border rounded-lg p-3 space-y-2 ${selected === s.id ? 'border-indigo-400 ring-1 ring-indigo-200' : 'border-slate-200'}`}>
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <button title="Show only runs of this suite" className="font-medium text-left hover:underline" onClick={() => setSelected(selected === s.id ? null : s.id)}>{s.name}</button>
                    {!s.enabled && <span className="ml-2 text-3xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500">Off</span>}
                    <div className="text-xs text-slate-500 truncate">{[s.framework, info?.runtimes.find((r) => r.id === s.runtime)?.label.split(' (')[0], sourceText(s)].filter(Boolean).join(' · ')}</div>
                  </div>
                  {s.lastRun && <RunBadge status={s.lastRun.status} />}
                </div>
                <div className="text-xs text-slate-600 space-y-0.5">
                  <div><Icon name="clock" /> {s.schedules.filter((x) => x.enabled).length ? s.schedules.filter((x) => x.enabled).map((x) => <ScheduleText key={x.id} cron={x.cron} tz={x.timezone} next={x.nextRunAt} />) : <span className="text-slate-500">No schedule: runs when someone presses Run</span>}</div>
                  <div><Icon name="megaphone" /> {s.notify.length ? s.notify.map((n) => integrations.find((i) => i.id === n.integrationId)?.name ?? 'destination').join(', ') : <span className="text-slate-500">No destinations</span>}</div>
                  {s.lastRun && <div className="text-slate-500">Last run {ago(s.lastRun.at)}{s.lastRun.totals?.total ? `: ${s.lastRun.totals.passed + s.lastRun.totals.flaky}/${s.lastRun.totals.total - s.lastRun.totals.skipped} passed` : ''}</div>}
                </div>
                <div className="flex gap-2">
                  {canRun && <Btn title="Run these scripts now" data-testid="run-suite" disabled={!s.enabled} onClick={() => void runNow(s)}><Icon name="play" /> Run now</Btn>}
                  {owner && <Btn title="Change the command, schedule or who is told" data-testid="edit-suite" onClick={() => setEditing(s)}>Edit</Btn>}
                  <Btn title={selected === s.id ? 'Show runs of every suite' : 'Show only runs of this suite'} variant="ghost" onClick={() => setSelected(selected === s.id ? null : s.id)}>{selected === s.id ? 'All runs' : 'History'}</Btn>
                </div>
              </div>
            ))}
          </div>
        )}

        {suites && suites.length > 0 && (
          <div className="card" data-testid="script-runs">
            <div className="px-3 py-2 border-b border-slate-100 text-sm font-medium flex items-center gap-2">
              {selected ? `Runs of ${suiteName(selected)}` : 'Recent runs'}
              {selected && <button title="Show runs of every suite" className="text-xs text-indigo-700 hover:underline" onClick={() => setSelected(null)}>show all</button>}
            </div>
            {runs.length === 0 && <p className="px-3 py-4 text-sm text-slate-500">No runs yet. Press Run now, or add a schedule.</p>}
            <div className="divide-y divide-slate-100">
              {runs.map((r) => (
                <div key={r.id}>
                  <button title="See the results and the output of this run" data-testid="script-run-row" className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-slate-50" aria-expanded={openRun === r.id} onClick={() => pickRun(openRun === r.id ? null : r.id)}>
                    <span className="w-24"><RunBadge status={r.status} /></span>
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium">{r.suiteName}</span>
                      <span className="ml-2 text-3xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600">{r.trigger === 'schedule' ? 'scheduled' : r.trigger === 'api' ? 'API' : r.trigger === 'local' ? `from IDE${r.local?.label ? `: ${r.local.label}` : ''}` : 'by hand'}</span>
                      {(r.reason || r.failures.length > 0) && <span className="block text-xs text-red-700 truncate">{r.failures.length ? `✗ ${r.failures.join(', ')}` : r.reason}</span>}
                    </span>
                    <span className="text-xs text-slate-600 w-28 text-right">{r.totals?.total ? `${r.totals.passed + r.totals.flaky}/${r.totals.total - r.totals.skipped} passed` : ''}</span>
                    <span className="text-xs text-slate-500 w-16 text-right">{r.startedAt ? dur((r.finishedAt ?? Date.now()) - r.startedAt) : '–'}</span>
                    <span className="text-xs w-10 text-right" title={(r.notified ?? []).map((n) => `${integrations.find((i) => i.id === n.integrationId)?.name ?? 'destination'}: ${n.ok ? 'sent' : n.detail ?? 'failed'}`).join('\n')}>{r.notified?.length ? (r.notified.every((n) => n.ok) ? <Icon name="megaphone" /> : <Icon name="warn" className="text-amber-700" />) : ''}</span>
                    <span className="text-xs text-slate-500 w-24 text-right">{ago(r.queuedAt)}</span>
                  </button>
                  {openRun === r.id && <RunDetail workspace={workspace} id={r.id} canRun={canRun} tick={`${tick}:${r.status}:${r.notified?.length ?? 0}`} onChanged={() => setTick((n) => n + 1)} />}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {importing && info && (
        <SuiteImport workspace={workspace} onClose={() => setImporting(false)}
          onManual={(url) => { setImporting(false); setStartUrl(url); setEditing('new'); }}
          onAdded={(added, runs) => { setImporting(false); setSelected(added.length === 1 ? added[0].id : null); if (runs[0]) pickRun(runs[0].id); setTick((n) => n + 1); }}
          onPartly={() => setTick((n) => n + 1)} />
      )}
      {editing && info && (
        <SuiteEditor workspace={workspace} info={info} startUrl={editing === 'new' ? startUrl : ''} suite={editing === 'new' ? undefined : editing} integrations={integrations} onAlerts={onAlerts}
          onClose={() => setEditing(null)} onSaved={(s) => { setEditing(null); setSelected(s.id); setTick((n) => n + 1); }}
          onDeleted={() => { setEditing(null); setSelected(null); setTick((n) => n + 1); }} />
      )}
    </div>
  );
}

const sourceText = (s: PublicSuite) => (s.source.kind === 'upload' ? `${s.source.fileName} (${s.source.files} files)` : s.source.kind === 'git' ? `${s.source.url.replace(/^https?:\/\//, '')}${s.source.ref ? ` @ ${s.source.ref}` : ''}` : '');

function ScheduleText({ cron, tz, next }: { cron: string; tz: string; next?: number }) {
  const [desc, setDesc] = useState(cron);
  useEffect(() => { scriptsApi.cron(cron, tz).then((r) => setDesc(r.description)).catch(() => {}); }, [cron, tz]);
  return <span className="mr-2">{desc}{tz !== 'UTC' ? ` (${tz})` : ' UTC'}{next ? <span className="text-slate-500"> · next {new Date(next).toLocaleString()}</span> : null}</span>;
}

function Empty({ info, owner, onNew }: { info: Info | null; owner: boolean; onNew: () => void }) {
  return (
    <div className="card p-6 space-y-4" data-testid="scripts-empty">
      <div className="text-center space-y-1">
        <div className="empty-icon"><Icon name="scripts" size={20} /></div>
        <p className="font-medium">Run the tests you already have</p>
        <p className="text-sm text-slate-500 max-w-xl mx-auto">Selenium in Java, Python, JavaScript or C#, Cypress, Playwright, WebdriverIO, pytest, Robot Framework, or any script. Paste the link to your repository and healwright works out how to run it. Nothing in your code changes.</p>
      </div>
      <ol className="grid @3xl:grid-cols-3 gap-3 text-sm">
        <li className="border border-slate-200 rounded-md p-3"><b>1. Paste the link.</b> Or choose a .zip of the project. healwright reads it and finds the tests.</li>
        <li className="border border-slate-200 rounded-md p-3"><b>2. Check and run.</b> See what was found, untick what you do not want, and press Add and run.</li>
        <li className="border border-slate-200 rounded-md p-3"><b>3. Schedule and share.</b> Pick when it runs and where results go: every run, only failures, or only when something changes.</li>
      </ol>
      {info && <p className="text-xs text-slate-500 text-center">Ready for: {info.runtimes.flatMap((r) => r.frameworks).filter((v, i, a) => a.indexOf(v) === i).join(' · ')}</p>}
      {owner ? <div className="text-center"><Btn title="Bring tests you already have, in any language" variant="primary" onClick={onNew}>+ Add your tests</Btn></div> : <p className="text-center text-sm text-slate-500">Ask a workspace owner to add a suite.</p>}
    </div>
  );
}

function RunDetail({ workspace, id, canRun, tick, onChanged }: { workspace: Workspace; id: string; canRun: boolean; tick: string; onChanged: () => void }) {
  const [run, setRun] = useState<ScriptRun | null>(null);
  const [picked, setTab] = useState<'tests' | 'log' | null>(null);
  const [fullLog, setFullLog] = useState<string | null>(null);
  useEffect(() => { scriptsApi.getRun(workspace.id, id).then(setRun).catch(() => {}); }, [id, tick]);
  if (!run) return <div className="px-3 py-2 text-xs text-slate-500">Loading…</div>;
  // Until someone picks a tab: test results when there are any, otherwise the output (live while it runs).
  const tab = picked ?? (run.tests.length ? 'tests' : 'log');
  const failed = run.tests.filter((t) => t.outcome === 'failed');
  const others = run.tests.filter((t) => t.outcome !== 'failed');
  return (
    <div className="px-3 pb-3 space-y-2 bg-slate-50/60" data-testid="script-run-detail">
      <div className="flex items-center gap-3 text-xs text-slate-600 flex-wrap pt-2">
        {run.reason && <span className="text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2 py-0.5">{run.reason}</span>}
        {run.exitCode !== undefined && run.exitCode !== null && <span>Exit code {run.exitCode}</span>}
        {run.commit && <span>Commit <code>{run.commit.slice(0, 10)}</code></span>}
        <span>{run.executor === 'docker' ? 'In a container' : 'On the studio machine'}</span>
        {run.resultFiles.length > 0 && <span title={run.resultFiles.join('\n')}>{run.resultFiles.length} result file(s)</span>}
        {(run.notified ?? []).map((n) => <span key={n.integrationId} className={n.ok ? 'text-green-700' : 'text-red-700'}>{n.ok ? '✓' : '✗'} sent{n.detail ? `: ${n.detail}` : ''}</span>)}
        <span className="flex-1" />
        {canRun && (run.status === 'running' || run.status === 'queued') && <Btn title="Stop this run now" variant="danger" data-testid="cancel-run" onClick={() => void scriptsApi.cancel(workspace.id, run.id).then(onChanged)}>Stop</Btn>}
      </div>
      <div className="flex gap-1 text-xs">
        <button title="Each test with its result" className={`px-2 py-1 rounded-md ${tab === 'tests' ? 'bg-white border border-slate-200 font-medium' : 'text-slate-600'}`} onClick={() => setTab('tests')}>Tests ({run.tests.length})</button>
        <button title="Everything the scripts printed" className={`px-2 py-1 rounded-md ${tab === 'log' ? 'bg-white border border-slate-200 font-medium' : 'text-slate-600'}`} data-testid="run-log-tab" onClick={() => setTab('log')}>Output</button>
      </div>
      {tab === 'tests' && (
        <div className="card divide-y divide-slate-100 max-h-96 overflow-auto" data-testid="run-tests">
          {!run.tests.length && <p className="px-3 py-2 text-sm text-slate-500">No result files were found, so the exit code decided the result.</p>}
          {[...failed, ...others].map((t) => (
            <div key={t.id} className="px-3 py-1.5 text-sm">
              <div className="flex items-center gap-2">
                <span className={t.outcome === 'failed' ? 'text-red-700' : t.outcome === 'skipped' ? 'text-slate-500' : t.outcome === 'flaky' ? 'text-amber-700' : 'text-green-700'}>{t.outcome === 'failed' ? '✗' : t.outcome === 'skipped' ? '–' : t.outcome === 'flaky' ? '↻' : '✓'}</span>
                <span className="flex-1 min-w-0 truncate">{t.name}{t.group && <span className="text-xs text-slate-500 ml-2">{t.group}</span>}</span>
                <span className="text-xs text-slate-500">{dur(t.durationMs)}</span>
              </div>
              {t.error && <pre className="mt-1 text-xs text-red-800 bg-red-50 rounded-md p-2 whitespace-pre-wrap max-h-40 overflow-auto">{t.error}</pre>}
            </div>
          ))}
        </div>
      )}
      {tab === 'log' && (
        <div className="space-y-1">
          <pre data-testid="run-log" className="text-xs bg-code text-code-text rounded-md p-3 max-h-96 overflow-auto whitespace-pre-wrap">{fullLog ?? run.log ?? ''}</pre>
          {(run.logTruncated || (run.log?.length ?? 0) >= 60_000) && fullLog === null && <button title="Load everything the scripts printed" className="text-xs text-indigo-700 hover:underline" onClick={() => void scriptsApi.log(workspace.id, run.id).then(setFullLog)}>Show the full output</button>}
        </div>
      )}
    </div>
  );
}

const linesToEnv = (s: string) => Object.fromEntries(s.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => { const i = l.indexOf('='); return i < 0 ? [l, ''] : [l.slice(0, i).trim(), l.slice(i + 1)]; }));
const envToLines = (e: Record<string, string>) => Object.entries(e).map(([k, v]) => `${k}=${v}`).join('\n');

function SuiteEditor({ workspace, info, suite, startUrl = '', integrations, onClose, onSaved, onDeleted, onAlerts }: {
  workspace: Workspace; info: Info; suite?: PublicSuite; startUrl?: string; integrations: Integration[];
  onClose: () => void; onSaved: (s: PublicSuite) => void; onDeleted: () => void; onAlerts: () => void;
}) {
  const first = info.runtimes[0];
  const [runtime, setRuntime] = useState(suite?.runtime ?? 'node');
  const preset = info.runtimes.find((r) => r.id === runtime) as RuntimePreset;
  const [name, setName] = useState(suite?.name ?? '');
  const [framework, setFramework] = useState(suite?.framework ?? '');
  const [sourceKind, setSourceKind] = useState<'upload' | 'git' | 'none'>(suite?.source.kind ?? (startUrl ? 'git' : 'upload'));
  const [file, setFile] = useState<File | null>(null);
  const [gitUrl, setGitUrl] = useState(suite?.source.kind === 'git' ? suite.source.url : startUrl);
  const [gitRef, setGitRef] = useState(suite?.source.kind === 'git' ? suite.source.ref ?? '' : '');
  const [gitDir, setGitDir] = useState(suite?.source.kind === 'git' ? suite.source.dir ?? '' : '');
  const [gitToken, setGitToken] = useState('');
  const [setup, setSetup] = useState(suite ? suite.setup ?? '' : (preset ?? first).setup ?? '');
  const [command, setCommand] = useState(suite?.command ?? (preset ?? first).command);
  const [results, setResults] = useState((suite?.results ?? (preset ?? first).results).join('\n'));
  const [image, setImage] = useState(suite?.image ?? '');
  const [env, setEnv] = useState(envToLines(suite?.env ?? {}));
  const [secrets, setSecrets] = useState('');
  const [useGrid, setUseGrid] = useState(suite?.useGrid ?? false);
  const [timeout, setTimeoutMin] = useState(String(suite?.timeoutMinutes ?? 30));
  const [enabled, setEnabled] = useState(suite?.enabled ?? true);
  const [localRuns, setLocalRuns] = useState(suite?.localRuns ?? true);
  const [schedules, setSchedules] = useState<Array<{ id?: string; cron: string; timezone: string; enabled: boolean }>>(suite?.schedules.map((s) => ({ id: s.id, cron: s.cron, timezone: s.timezone, enabled: s.enabled })) ?? []);
  const [notify, setNotify] = useState<SuiteNotify[]>(suite?.notify ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reachable = useMemo(() => integrations.filter((i) => i.kind !== 'jira'), [integrations]);

  const pickRuntime = (id: string) => {
    setRuntime(id);
    const p = info.runtimes.find((r) => r.id === id);
    if (p && !suite) { setSetup(p.setup ?? ''); setCommand(p.command); setResults(p.results.join('\n')); }
  };

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const secretEnv: Record<string, string | null> = linesToEnv(secrets);
      if (sourceKind === 'git' && gitToken) secretEnv.GIT_TOKEN = gitToken;
      const body: SuiteInput = {
        name, framework: framework || undefined, runtime, image: image || undefined, setup, command,
        results: results.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean), env: linesToEnv(env), useGrid,
        timeoutMinutes: Number(timeout), enabled, localRuns, schedules, notify,
        ...(sourceKind === 'git' ? { source: { kind: 'git', url: gitUrl, ref: gitRef || undefined, dir: gitDir || undefined } } : sourceKind === 'none' ? { source: { kind: 'none' } } : {}),
        ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      };
      if (sourceKind === 'upload' && !file && suite?.source.kind !== 'upload') throw new Error('Choose the .zip or .tar.gz of the test project');
      let saved = suite ? await scriptsApi.update(workspace.id, suite.id, body) : await scriptsApi.create(workspace.id, body);
      if (sourceKind === 'upload' && file) saved = await scriptsApi.upload(workspace.id, saved.id, file);
      onSaved(saved);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <Modal title={suite ? `Edit ${suite.name}` : 'Add a test suite'} onClose={onClose}>
      <div className="space-y-3" data-testid="suite-editor">
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
          <Field title="What your team calls these scripts" label="Name"><input className="inp" data-testid="suite-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout regression (Selenium Java)" /></Field>
          <Field title="Shown in the list, so people know what it is" label="Framework (for people)"><input className="inp" list="fw-list" value={framework} onChange={(e) => setFramework(e.target.value)} placeholder="Selenium Java" /></Field>
          <datalist id="fw-list">{info.runtimes.flatMap((r) => r.frameworks).map((f) => <option key={f} value={f} />)}</datalist>
        </div>
        <Field title="What the scripts need to run, such as Java or Node" label="Runtime">
          <select className="inp" data-testid="suite-runtime" value={runtime} onChange={(e) => pickRuntime(e.target.value)}>
            {info.runtimes.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
        </Field>
        <fieldset className="border border-slate-200 rounded-md p-2 space-y-2">
          <legend className="text-xs text-slate-600 px-1">Where the tests are</legend>
          <div className="flex gap-3 text-sm">
            {(['upload', 'git', 'none'] as const).map((k) => <label title="Where your scripts come from" key={k} className="flex items-center gap-1"><input type="radio" name="src" checked={sourceKind === k} onChange={() => setSourceKind(k)} />{k === 'upload' ? 'Upload a .zip / .tar.gz' : k === 'git' ? 'Git repository' : 'Nothing to fetch'}</label>)}
          </div>
          {sourceKind === 'upload' && (
            <div className="text-xs text-slate-600">
              <input title="A zip or tar file with your project" type="file" data-testid="suite-file" accept=".zip,.tgz,.tar.gz,.tar" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              <p className="mt-1">{suite?.source.kind === 'upload' ? `Current: ${suite.source.fileName}, ${suite.source.files} files. Choose a file to replace it.` : 'node_modules, .git and build output are left out automatically.'}</p>
            </div>
          )}
          {sourceKind === 'git' && (
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
              <Field title="The address you would clone" label="Clone URL (https)"><input className="inp" data-testid="suite-git-url" value={gitUrl} onChange={(e) => setGitUrl(e.target.value)} placeholder="https://github.com/acme/shop-tests.git" /></Field>
              <Field title="The branch, tag or commit to run" label="Branch or tag"><input className="inp" value={gitRef} onChange={(e) => setGitRef(e.target.value)} placeholder="main" /></Field>
              <Field title="Only if the project is in a folder of the repository" label="Folder inside the repo (optional)"><input className="inp" value={gitDir} onChange={(e) => setGitDir(e.target.value)} placeholder="e2e" /></Field>
              <Field title="Stored encrypted and never shown again" label={`Access token${suite?.secretHints.GIT_TOKEN ? ` (set: ${suite.secretHints.GIT_TOKEN})` : ''}`}><input className="inp" type="password" value={gitToken} onChange={(e) => setGitToken(e.target.value)} placeholder="Read-only token for private repos" /></Field>
            </div>
          )}
        </fieldset>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
          <Field title="Runs once before the tests, to fetch what they need" label="Install step (optional)"><input className="inp font-mono" data-testid="suite-setup" value={setup} onChange={(e) => setSetup(e.target.value)} placeholder="npm ci" /></Field>
          <Field title="What you would type to start the tests" label="Test command"><input className="inp font-mono" data-testid="suite-command" value={command} onChange={(e) => setCommand(e.target.value)} /></Field>
          <Field title="Where the scripts write their results, such as JUnit XML" label="Result files (one per line)"><textarea className="inp font-mono" rows={2} data-testid="suite-results" value={results} onChange={(e) => setResults(e.target.value)} /></Field>
          <Field title="One NAME=value per line, given to the scripts" label="Variables (NAME=value per line)"><textarea className="inp font-mono" rows={2} value={env} onChange={(e) => setEnv(e.target.value)} placeholder={'BASE_URL=https://staging.example.com'} /></Field>
          <Field title="Like variables, but encrypted and hidden in the output" label={`Secret variables${suite && Object.keys(suite.secretHints).length ? ` (set: ${Object.keys(suite.secretHints).join(', ')})` : ''}`}><textarea className="inp font-mono" rows={2} data-testid="suite-secrets" value={secrets} onChange={(e) => setSecrets(e.target.value)} placeholder={'PASSWORD=…  (NAME= to remove)'} /></Field>
          <div className="space-y-2">
            {info.executor.id === 'docker' && <Field title="The Docker image the scripts run in" label={`Container image (default ${preset?.image})`}><input className="inp font-mono" value={image} onChange={(e) => setImage(e.target.value)} placeholder={preset?.image} /></Field>}
            <Field title="A run that takes longer is stopped" label="Time limit (minutes)"><input className="inp" type="number" min={1} max={info.maxTimeoutMinutes} value={timeout} onChange={(e) => setTimeoutMin(e.target.value)} /></Field>
            <label className="flex items-center gap-2 text-xs text-slate-700" title={info.grid ? 'Sets SELENIUM_REMOTE_URL and HEALWRIGHT_GRID_URL for the run' : 'The grid is off, or runs cannot reach it'}>
              <input type="checkbox" checked={useGrid} disabled={!info.grid} onChange={(e) => setUseGrid(e.target.checked)} />Give it this studio's browser grid (Selenium / WebdriverIO)
            </label>
          </div>
        </div>

        <fieldset className="border border-slate-200 rounded-md p-2 space-y-2" data-testid="suite-schedules">
          <legend className="text-xs text-slate-600 px-1">When it runs</legend>
          {schedules.length === 0 && <p className="text-xs text-slate-500">Only when someone presses Run (or from the API).</p>}
          {schedules.map((s, i) => (
            <div key={i} className="flex items-center gap-2">
              <input title="Minute, hour, day, month and weekday, as cron writes them" className="inp font-mono !w-36" aria-label="Cron" data-testid="schedule-cron" value={s.cron} onChange={(e) => setSchedules(schedules.map((x, j) => (j === i ? { ...x, cron: e.target.value } : x)))} />
              <input title="The clock the schedule follows, such as Europe/Paris" className="inp !w-40" aria-label="Time zone" value={s.timezone} onChange={(e) => setSchedules(schedules.map((x, j) => (j === i ? { ...x, timezone: e.target.value } : x)))} />
              <CronPreview cron={s.cron} tz={s.timezone} />
              <label title="Switch off to pause this schedule" className="text-xs flex items-center gap-1"><input type="checkbox" checked={s.enabled} onChange={(e) => setSchedules(schedules.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)))} />on</label>
              <button title="Remove this schedule" className="text-xs text-red-700" aria-label="Remove schedule" onClick={() => setSchedules(schedules.filter((_, j) => j !== i))}><Icon name="close" /></button>
            </div>
          ))}
          <div className="flex gap-1 flex-wrap">
            {CRON_PRESETS.map(([label, cron]) => <button title="Run by itself at this time" key={cron} data-testid="schedule-preset" className="btn btn-plain btn-sm" onClick={() => setSchedules([...schedules, { cron, timezone: localZone(), enabled: true }])}>+ {label}</button>)}
          </div>
        </fieldset>

        <fieldset className="border border-slate-200 rounded-md p-2 space-y-2" data-testid="suite-notify">
          <legend className="text-xs text-slate-600 px-1">Where results go</legend>
          {reachable.length === 0 && <p className="text-xs text-slate-500">No destinations yet. <button title="Go to Alerts to add a place for messages" className="text-indigo-700 hover:underline" onClick={onAlerts}>Add Slack, Teams, email or a webhook in Alerts</button>, then come back.</p>}
          {reachable.map((i) => {
            const cur = notify.find((n) => n.integrationId === i.id);
            return (
              <div key={i.id} className="flex items-center gap-2 text-sm">
                <label title={`Tell ${i.name} about the results`} className="flex items-center gap-2 flex-1"><input type="checkbox" data-testid="notify-pick" checked={!!cur} onChange={(e) => setNotify(e.target.checked ? [...notify, { integrationId: i.id, when: 'always' }] : notify.filter((n) => n.integrationId !== i.id))} />{i.name} <span className="text-xs text-slate-500">{i.kind}</span></label>
                {cur && <select title="When to send a message" className="inp !w-56" aria-label={`When ${i.name} hears about runs`} value={cur.when} onChange={(e) => setNotify(notify.map((n) => (n.integrationId === i.id ? { ...n, when: e.target.value as SuiteNotify['when'] } : n)))}>
                  {Object.entries(WHEN_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>}
              </div>
            );
          })}
        </fieldset>

        <label title="Switch off to stop its runs and keep the history" className="flex items-center gap-2 text-sm"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />Suite is on (off keeps history but stops runs and schedules)</label>
        <label title="Let people start this suite from their editor" className="flex items-center gap-2 text-sm"><input type="checkbox" data-testid="suite-local-runs" checked={localRuns} onChange={(e) => setLocalRuns(e.target.checked)} /><span>Developers may run these settings on the files open in their IDE (<code>healwright run-scripts</code>; editors' runs get no secrets)</span></label>
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2" role="alert" data-testid="suite-error"><Icon name="warn" /> {error}</div>}
        <div className="flex gap-2 justify-end">
          {suite && <Btn title="The scripts and their results are gone for good" variant="remove" onClick={() => { if (confirm(`Delete ${suite.name} and its run history?`)) void scriptsApi.remove(workspace.id, suite.id).then(onDeleted).catch((e) => setError(e.message)); }}>Delete</Btn>}
          <span className="flex-1" />
          <Btn onClick={onClose}>Cancel</Btn>
          <Btn title="Save the suite" variant="primary" data-testid="save-suite" disabled={busy || !name.trim() || !command.trim()} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</Btn>
        </div>
      </div>
    </Modal>
  );
}

function CronPreview({ cron, tz }: { cron: string; tz: string }) {
  const [text, setText] = useState('');
  useEffect(() => {
    const t = setTimeout(() => scriptsApi.cron(cron, tz).then((r) => setText(`${r.description}${r.next[0] ? ` · next ${new Date(r.next[0]).toLocaleString()}` : ''}`)).catch((e) => setText(`Not valid: ${e.message}`)), 250);
    return () => clearTimeout(t);
  }, [cron, tz]);
  return <span className={`text-xs flex-1 truncate ${text.startsWith('Not valid') ? 'text-red-700' : 'text-slate-500'}`} title={text}>{text}</span>;
}
