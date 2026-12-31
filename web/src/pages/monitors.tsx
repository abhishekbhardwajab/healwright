import { Icon } from '../icons';
import { useEffect, useMemo, useState } from 'react';
import {
  envApi, integrationsApi, monitorsApi, scriptsApi,
  type Environment, type Integration, type Monitor, type MonitorInput, type MonitorLocationInfo, type MonitorLocationRun, type MonitorRun, type MonitorRunSummary,
  type MonitorStats, type MonitorTarget, type Percentiles, type Workspace,
  api,
} from '../api';
import type { Action } from '@model/actions';
import type { TestListItem } from '@model/testList';
import { Btn, Field, Modal } from '../panels';
import { PageHeader } from '../nav';
import { ago } from './tests';

type Info = Awaited<ReturnType<typeof monitorsApi.info>>;

const STATUS: Record<string, { label: string; cls: string; icon: string }> = {
  queued: { label: 'Starting', cls: 'bg-slate-100 text-slate-700', icon: '·' },
  pending: { label: 'Waiting', cls: 'bg-slate-100 text-slate-700', icon: '·' },
  running: { label: 'Running', cls: 'bg-blue-100 text-blue-800', icon: '…' },
  passed: { label: 'Passed', cls: 'bg-green-100 text-green-800', icon: '✓' },
  failed: { label: 'Failed', cls: 'bg-red-100 text-red-800', icon: '✗' },
  error: { label: 'Could not run', cls: 'bg-amber-100 text-amber-900', icon: '!' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600', icon: '–' },
};
function Badge({ status }: { status: string }) {
  const s = STATUS[status] ?? STATUS.queued;
  return <span data-testid="monitor-status" className={`text-2xs px-1.5 py-0.5 rounded-md font-medium whitespace-nowrap ${s.cls}`}>{s.icon} {s.label}</span>;
}

export const msText = (n?: number) => (n === undefined ? '–' : n < 1000 ? `${Math.round(n)} ms` : n < 60_000 ? `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s` : `${Math.floor(n / 60_000)} min ${Math.round((n % 60_000) / 1000)} s`);
const targetText = (t: MonitorTarget, tests: TestListItem[]) => (t.kind === 'http' ? `${t.method ?? 'GET'} ${t.url}` : t.kind === 'page' ? `Open ${t.url}` : `Test: ${tests.find((x) => x.id === t.testId)?.name ?? 'deleted test'}`);
const KIND_LABEL: Record<MonitorTarget['kind'], string> = { http: 'HTTP ping', page: 'Page load', test: 'Recorded test' };
const localZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

/**
 * Synthetic monitors: one action (an HTTP ping, a page load or a recorded
 * test) run as many times as you ask, from the studio and from regional
 * agents at the same moment, with status, load and finish times per
 * iteration and min / average / p95 / max per location.
 */
export function MonitorsPage({ workspace, tests, refreshKey, onAlerts }: { workspace: Workspace; tests: TestListItem[]; refreshKey: number; onAlerts: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [monitors, setMonitors] = useState<Monitor[] | null>(null);
  const [locations, setLocations] = useState<MonitorLocationInfo[]>([]);
  const [runs, setRuns] = useState<MonitorRunSummary[]>([]);
  const [envs, setEnvs] = useState<Environment[]>([]);
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Monitor | 'new' | null>(null);
  const [addingLocation, setAddingLocation] = useState(false);
  const [token, setToken] = useState<{ name: string; token: string } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('run'));
  const [tick, setTick] = useState(0);
  const owner = workspace.role === 'owner';
  const canEdit = owner || workspace.role === 'editor';

  useEffect(() => { monitorsApi.info().then(setInfo).catch((e) => setError(e.message)); }, []);
  useEffect(() => {
    let alive = true;
    Promise.all([monitorsApi.list(workspace.id), monitorsApi.locations(workspace.id), monitorsApi.runs(workspace.id, selected ?? undefined, 50)])
      .then(([m, l, r]) => { if (!alive) return; setMonitors(m); setLocations(l); setRuns(r); setError(null); })
      .catch((e) => alive && setError(e.message));
    envApi.list(workspace.id).then((e) => alive && setEnvs(e)).catch(() => {});
    if (canEdit) integrationsApi.list(workspace.id).then((l) => alive && setIntegrations(l)).catch(() => {});
    return () => { alive = false; };
  }, [workspace.id, selected, tick, refreshKey]);
  const live = runs.some((r) => r.status === 'queued' || r.status === 'running');
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), live ? 1500 : 15_000); return () => clearInterval(t); }, [live]);

  const pickRun = (id: string | null) => { setOpenRun(id); history.replaceState(null, '', id ? `#/monitors?run=${id}` : '#/monitors'); };
  const runNow = async (m: Monitor) => {
    try { const r = await monitorsApi.run(workspace.id, m.id); setSelected(m.id); pickRun(r.id); setTick((n) => n + 1); } catch (e) { setError((e as Error).message); }
  };
  const locName = (id: string) => locations.find((l) => l.id === id)?.name ?? 'removed location';

  return (
    <div className="page" data-testid="monitors-page">
      <div className="page-body">
        <PageHeader page="monitors">
          {info && (info.running || info.waiting) ? <span className="text-xs text-slate-500">{info.running} running · {info.waiting} waiting</span> : null}
          {owner && <Btn title="Run monitors from another place, with a small program there" data-testid="add-location" onClick={() => setAddingLocation(true)}>+ Add a location</Btn>}
          {canEdit && <Btn title="Repeat one action on a schedule and time it" variant="primary" data-testid="new-monitor" onClick={() => setEditing('new')}>+ New monitor</Btn>}
        </PageHeader>
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2" role="alert"><Icon name="warn" /> {error}</div>}

        <section className="space-y-2" aria-label="Locations">
          <h2 className="text-sm font-medium text-slate-700">Locations</h2>
          <div className="grid gap-2 @3xl:grid-cols-3" data-testid="location-list">
            {locations.map((l) => <LocationCard key={l.id} l={l} owner={owner} workspace={workspace} onToken={(t) => setToken({ name: l.name, token: t })} onChanged={() => setTick((n) => n + 1)} onError={setError} />)}
            {!locations.length && <p className="text-sm text-slate-500">No locations: this server runs monitors only through agents. {owner ? 'Add a location to get one.' : 'Ask a workspace owner to add one.'}</p>}
            {owner && locations.every((l) => l.kind === 'local') && (
              <button title="Run monitors from another place, with a small program there" className="border border-dashed border-slate-300 rounded-lg p-3 text-left text-sm text-slate-600 hover:bg-white" onClick={() => setAddingLocation(true)}>
                <div className="font-medium"><Icon name="environments" /> Test from more places</div>
                <div className="text-xs text-slate-500">Run a small agent in another region, office or data centre. Every location runs the check at the same moment and reports here.</div>
              </button>
            )}
          </div>
        </section>

        {monitors && monitors.length === 0 && <Empty canEdit={canEdit} onNew={() => setEditing('new')} />}

        {monitors && monitors.length > 0 && (
          <div className="grid gap-3 @3xl:grid-cols-2" data-testid="monitor-list">
            {monitors.map((m) => (
              <div key={m.id} data-testid="monitor-card" className={`bg-white border rounded-lg p-3 space-y-2 ${selected === m.id ? 'border-indigo-400 ring-1 ring-indigo-200' : 'border-slate-200'}`}>
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <button title="Show only runs of this monitor" className="font-medium text-left hover:underline" onClick={() => setSelected(selected === m.id ? null : m.id)}>{m.name}</button>
                    {!m.enabled && <span className="ml-2 text-3xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500">Off</span>}
                    <div className="text-xs text-slate-500 truncate" title={targetText(m.target, tests)}>{KIND_LABEL[m.target.kind]} · {targetText(m.target, tests)}</div>
                  </div>
                  {m.lastRun && <Badge status={m.lastRun.status} />}
                </div>
                <div className="text-xs text-slate-600 space-y-0.5">
                  <div><Icon name="reload" /> {m.load.iterations}× per location, {m.load.concurrency} at a time · {m.locations.length} location{m.locations.length === 1 ? '' : 's'} ({m.locations.map(locName).join(', ')}) = <b>{m.load.iterations * m.locations.length}</b> runs</div>
                  {m.lastRun?.summary && <div><Icon name="clock" /> Last: load p95 <b>{msText(m.lastRun.summary.loadP95)}</b> · finish p95 <b>{msText(m.lastRun.summary.finishP95)}</b> · {m.lastRun.summary.count - m.lastRun.summary.failed}/{m.lastRun.summary.count} passed · {ago(m.lastRun.at)}</div>}
                  <div><Icon name="calendar" /> {m.schedules.filter((s) => s.enabled).length ? m.schedules.filter((s) => s.enabled).map((s) => <ScheduleText key={s.id} cron={s.cron} tz={s.timezone} next={s.nextRunAt} />) : <span className="text-slate-500">No schedule: runs when someone presses Run</span>}</div>
                </div>
                <div className="flex gap-2">
                  {canEdit && <Btn title="Run it once now" data-testid="run-monitor" disabled={!m.enabled} onClick={() => void runNow(m)}><Icon name="play" /> Run now</Btn>}
                  {canEdit && <Btn title="Change what it does, when and who is told" data-testid="edit-monitor" onClick={() => setEditing(m)}>Edit</Btn>}
                  <Btn title={selected === m.id ? 'Show runs of every monitor' : 'Show only runs of this monitor'} variant="ghost" onClick={() => setSelected(selected === m.id ? null : m.id)}>{selected === m.id ? 'All runs' : 'History'}</Btn>
                </div>
                {selected === m.id && <Trend workspace={workspace} monitorId={m.id} tick={tick} />}
              </div>
            ))}
          </div>
        )}

        {monitors && monitors.length > 0 && (
          <div className="card" data-testid="monitor-runs">
            <div className="px-3 py-2 border-b border-slate-100 text-sm font-medium flex items-center gap-2">
              {selected ? `Runs of ${monitors.find((m) => m.id === selected)?.name ?? 'monitor'}` : 'Recent runs'}
              {selected && <button title="Show runs of every monitor" className="text-xs text-indigo-700 hover:underline" onClick={() => setSelected(null)}>show all</button>}
            </div>
            {runs.length === 0 && <p className="px-3 py-4 text-sm text-slate-500">No runs yet. Press Run now, or add a schedule.</p>}
            <div className="divide-y divide-slate-100">
              {runs.map((r) => (
                <div key={r.id}>
                  <button title="See times and errors of this run" data-testid="monitor-run-row" className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-slate-50" aria-expanded={openRun === r.id} onClick={() => pickRun(openRun === r.id ? null : r.id)}>
                    <span className="w-28"><Badge status={r.status} /></span>
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium">{r.monitorName}</span>
                      <span className="ml-2 text-3xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600">{r.trigger === 'schedule' ? 'scheduled' : r.trigger === 'api' ? 'API' : 'by hand'}</span>
                      <span className="block text-xs text-slate-500 truncate">{r.locations.map((l) => `${STATUS[l.status]?.icon ?? ''} ${l.locationName}${l.status === 'running' ? ` ${l.done}/${r.load.iterations}` : l.stats?.finish ? ` p95 ${msText(l.stats.finish.p95)}` : ''}`).join('  ·  ')}</span>
                    </span>
                    <span className="text-xs text-slate-600 w-32 text-right">{r.stats ? `${r.stats.passed}/${r.stats.count} passed` : ''}</span>
                    <span className="text-xs text-slate-500 w-24 text-right">{ago(r.queuedAt)}</span>
                  </button>
                  {openRun === r.id && <RunDetail workspace={workspace} id={r.id} canEdit={canEdit} tick={`${tick}:${r.status}:${r.locations.map((l) => l.done).join(',')}`} onChanged={() => setTick((n) => n + 1)} />}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {editing && info && (
        <MonitorEditor workspace={workspace} info={info} monitor={editing === 'new' ? undefined : editing} tests={tests} envs={envs} locations={locations} integrations={integrations} onAlerts={onAlerts}
          onClose={() => setEditing(null)} onSaved={(m) => { setEditing(null); setSelected(m.id); setTick((n) => n + 1); }}
          onDeleted={() => { setEditing(null); setSelected(null); setTick((n) => n + 1); }} />
      )}
      {addingLocation && <AddLocation workspace={workspace} onClose={() => setAddingLocation(false)} onAdded={(name, t) => { setAddingLocation(false); setToken({ name, token: t }); setTick((n) => n + 1); }} />}
      {token && <TokenDialog name={token.name} token={token.token} onClose={() => setToken(null)} />}
    </div>
  );
}

function ScheduleText({ cron, tz, next }: { cron: string; tz: string; next?: number }) {
  const [desc, setDesc] = useState(cron);
  useEffect(() => { scriptsApi.cron(cron, tz).then((r) => setDesc(r.description)).catch(() => {}); }, [cron, tz]);
  return <span className="mr-2">{desc}{tz !== 'UTC' ? ` (${tz})` : ' UTC'}{next ? <span className="text-slate-500"> · next {new Date(next).toLocaleString()}</span> : null}</span>;
}

function Empty({ canEdit, onNew }: { canEdit: boolean; onNew: () => void }) {
  return (
    <div className="card p-6 space-y-4" data-testid="monitors-empty">
      <div className="text-center space-y-1">
        <div className="empty-icon"><Icon name="monitors" size={20} /></div>
        <p className="font-medium">Run one action many times, from many places, and time it</p>
        <p className="text-sm text-slate-500 max-w-xl mx-auto">Pick what to check, how many times, and from where. Every location starts together, and you get each attempt's status, load time and finish time, plus min, average, p95 and max.</p>
      </div>
      <ol className="grid @3xl:grid-cols-3 gap-3 text-sm">
        <li className="border border-slate-200 rounded-md p-3"><b>1. What to check.</b> An HTTP ping (an API or health URL), a page load in a real browser, or a test you recorded.</li>
        <li className="border border-slate-200 rounded-md p-3"><b>2. How many times.</b> For example 100 times, 10 at a time. Set a budget like "p95 under 800 ms" to fail the run when it is slow.</li>
        <li className="border border-slate-200 rounded-md p-3"><b>3. From where.</b> This server, plus agents you run in other regions. Schedule it and get alerts in Slack, Teams or email.</li>
      </ol>
      {canEdit ? <div className="text-center"><Btn title="Repeat one action on a schedule and time it" variant="primary" onClick={onNew}>+ Create your first monitor</Btn></div> : <p className="text-center text-sm text-slate-500">Ask an editor to add a monitor.</p>}
    </div>
  );
}

// --- locations ------------------------------------------------------------------------------------

function LocationCard({ l, owner, workspace, onToken, onChanged, onError }: { l: MonitorLocationInfo; owner: boolean; workspace: Workspace; onToken: (t: string) => void; onChanged: () => void; onError: (e: string) => void }) {
  const act = (p: Promise<unknown>) => p.then(onChanged).catch((e) => onError((e as Error).message));
  const state = !l.enabled ? { dot: 'bg-slate-300', text: 'Paused' } : l.online ? { dot: 'bg-green-500', text: l.kind === 'local' ? 'Ready' : 'Online' } : { dot: 'bg-slate-300', text: l.agent ? `Offline since ${ago(l.agent.lastSeenAt)}` : 'Agent not started yet' };
  return (
    <div className="card p-4 text-sm space-y-1" data-testid="location-card">
      <div className="flex items-center gap-2">
        <span className={`w-2 h-2 rounded-full ${state.dot}`} aria-hidden />
        <span className="font-medium flex-1 truncate"><Icon name={l.kind === 'local' ? 'desktop' : 'environments'} className="text-slate-500" /> {l.name}</span>
        <span className="text-xs text-slate-500" data-testid="location-state">{state.text}</span>
      </div>
      <div className="text-xs text-slate-500">{l.region ?? (l.kind === 'local' ? 'This server' : 'No region set')}</div>
      <div className="text-xs text-slate-600" data-testid="location-capacity">Up to <b>{l.maxConcurrency}</b> at once per run{l.kind === 'local' && (l.queued || l.running) ? ` · ${l.running ?? 0} running, ${l.queued ?? 0} queued` : ''}</div>
      {l.agent && <div className="text-2xs text-slate-500 truncate" title={`${l.agent.hostname ?? ''} ${l.agent.platform ?? ''}`}>v{l.agent.version} · {l.agent.hostname}{l.agent.browser === false ? ' · no browser (HTTP only)' : ''}</div>}
      {owner && l.kind === 'agent' && (
        <div className="flex gap-1 pt-1">
          <Btn title={l.enabled ? 'Stop using this place for now' : 'Use this place again'} onClick={() => void act(monitorsApi.updateLocation(workspace.id, l.id, { enabled: !l.enabled }))}>{l.enabled ? 'Pause' : 'Resume'}</Btn>
          <Btn title="Make a new key for the program that runs there" onClick={() => { if (confirm(`Replace the token of ${l.name}? The running agent stops working until you give it the new one.`)) void monitorsApi.rotateToken(workspace.id, l.id).then((r) => onToken(r.token)).catch((e) => onError(e.message)); }}>New token</Btn>
          <Btn title="Stop running monitors there" variant="ghost" className="text-red-700" onClick={() => { if (confirm(`Remove ${l.name}? Monitors stop running there.`)) void act(monitorsApi.removeLocation(workspace.id, l.id)); }}>Remove</Btn>
        </div>
      )}
    </div>
  );
}

function AddLocation({ workspace, onClose, onAdded }: { workspace: Workspace; onClose: () => void; onAdded: (name: string, token: string) => void }) {
  const [name, setName] = useState('');
  const [region, setRegion] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    try { const r = await monitorsApi.addLocation(workspace.id, { name, region: region || undefined }); onAdded(r.location.name, r.token); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal title="Add a location" onClose={onClose}>
      <p className="text-sm text-slate-600">A location is a small agent you run wherever you want numbers from: a VM in another cloud region, an office network, a customer's data centre. It only connects out to this studio, so no firewall changes are needed.</p>
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
        <Field title="What your team calls this place" label="Name"><input className="inp w-full" data-testid="location-name" value={name} placeholder="Frankfurt" onChange={(e) => setName(e.target.value)} /></Field>
        <Field title="The cloud region, if there is one" label="Region or note (optional)"><input className="inp w-full" data-testid="location-region" value={region} placeholder="eu-central-1" onChange={(e) => setRegion(e.target.value)} /></Field>
      </div>
      {err && <p className="text-sm text-red-700" role="alert"><Icon name="warn" /> {err}</p>}
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Add the place and get the command to start there" variant="primary" data-testid="save-location" disabled={!name.trim()} onClick={() => void save()}>Add and show the token</Btn></div>
    </Modal>
  );
}

function TokenDialog({ name, token, onClose }: { name: string; token: string; onClose: () => void }) {
  const server = location.origin;
  const cli = `npx healwright agent --server ${server} --token ${token}`;
  const docker = `docker run -d --restart unless-stopped --name healwright-agent \\\n  -e HEALWRIGHT_URL=${server} -e HEALWRIGHT_AGENT_TOKEN=${token} \\\n  healwright node bin/healwright.mjs agent`;
  return (
    <Modal title={`Start the agent for ${name}`} onClose={onClose}>
      <p className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2 py-1">Copy the token now: it is shown only this once. Anyone with it can take this location's monitor runs.</p>
      <Field title="Shown only once: copy it now" label="Agent token"><input readOnly className="inp w-full font-mono text-xs" data-testid="agent-token" value={token} onFocus={(e) => e.target.select()} /></Field>
      <Field label="On any machine with Node.js 20+ (in a healwright checkout)"><pre className="text-xs bg-code text-code-text rounded-md p-2 whitespace-pre-wrap break-all">{cli}</pre></Field>
      <Field label="Or with Docker (the healwright image)"><pre className="text-xs bg-code text-code-text rounded-md p-2 whitespace-pre-wrap break-all">{docker}</pre></Field>
      <p className="text-xs text-slate-500">Add <code>--max-concurrency 50</code> on a bigger machine to let it run more at once. The location shows Online here within a few seconds.</p>
      <div className="flex justify-end"><Btn variant="primary" onClick={onClose}>Done</Btn></div>
    </Modal>
  );
}

// --- editor ------------------------------------------------------------------------------------------

const CRON_PRESETS: Array<[string, string]> = [['Every 5 minutes', '*/5 * * * *'], ['Every 15 minutes', '*/15 * * * *'], ['Every hour', '0 * * * *'], ['Every weekday 07:00', '0 7 * * 1-5']];

function MonitorEditor({ workspace, info, monitor, tests, envs, locations, integrations, onAlerts, onClose, onSaved, onDeleted }: {
  workspace: Workspace; info: Info; monitor?: Monitor; tests: TestListItem[]; envs: Environment[]; locations: MonitorLocationInfo[]; integrations: Integration[];
  onAlerts: () => void; onClose: () => void; onSaved: (m: Monitor) => void; onDeleted: () => void;
}) {
  const t0 = monitor?.target;
  const [name, setName] = useState(monitor?.name ?? '');
  const [kind, setKind] = useState<MonitorTarget['kind']>(t0?.kind ?? 'http');
  const [url, setUrl] = useState(t0 && t0.kind !== 'test' ? t0.url : '');
  const [method, setMethod] = useState<string>(t0?.kind === 'http' ? t0.method ?? 'GET' : 'GET');
  const [expectStatus, setExpectStatus] = useState(t0?.kind === 'http' ? (t0.expectStatus ?? []).join(', ') : '');
  const [expectText, setExpectText] = useState(t0 && t0.kind !== 'test' ? t0.expectText ?? '' : '');
  const [waitFor, setWaitFor] = useState(t0?.kind === 'page' ? t0.waitFor ?? '' : '');
  const [testId, setTestId] = useState(t0?.kind === 'test' ? t0.testId : tests.find((t) => !t.platform || t.platform === 'web')?.id ?? '');
  const [actionStep, setActionStep] = useState(t0?.kind === 'test' && t0.actionStep !== undefined ? String(t0.actionStep + 1) : '');
  const [iterations, setIterations] = useState(String(monitor?.load.iterations ?? 10));
  const [concurrency, setConcurrency] = useState(String(monitor?.load.concurrency ?? 1));
  const [intervalMs, setIntervalMs] = useState(String(monitor?.load.intervalMs ?? 0));
  const [timeoutMs, setTimeoutMs] = useState(String(monitor?.load.timeoutMs ?? 30_000));
  const [loadP95, setLoadP95] = useState(monitor?.thresholds.loadP95Ms !== undefined ? String(monitor.thresholds.loadP95Ms) : '');
  const [finishP95, setFinishP95] = useState(monitor?.thresholds.finishP95Ms !== undefined ? String(monitor.thresholds.finishP95Ms) : '');
  const [maxFail, setMaxFail] = useState(monitor?.thresholds.maxFailurePct !== undefined ? String(monitor.thresholds.maxFailurePct) : '');
  const [locs, setLocs] = useState<string[]>(monitor?.locations ?? locations.filter((l) => l.kind === 'local').map((l) => l.id));
  const [environmentId, setEnvironmentId] = useState(monitor?.environmentId ?? '');
  const [cron, setCron] = useState(monitor?.schedules[0]?.cron ?? '');
  const [tz, setTz] = useState(monitor?.schedules[0]?.timezone ?? localZone());
  const [notify, setNotify] = useState(monitor?.notify ?? []);
  const [enabled, setEnabled] = useState(monitor?.enabled ?? true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const usable = integrations.filter((i) => i.enabled);
  const webTests = tests.filter((t) => !t.platform || t.platform === 'web');
  const [steps, setSteps] = useState<Action[]>([]);
  useEffect(() => {
    let current = true;
    setSteps([]);
    if (kind === 'test' && testId) api.test(testId).then((t) => { if (current) setSteps(t.actions); }).catch((e) => { if (current) setErr((e as Error).message); });
    return () => { current = false; };
  }, [kind, testId]);

  const n = Number(iterations), c = Number(concurrency);
  const limits = info.limits;
  const picked = locations.filter((l) => locs.includes(l.id));
  // Say plainly what the numbers mean, and what each location can really do.
  const notes: string[] = [];
  if (Number.isInteger(n) && n > limits.iterations) notes.push(`At most ${limits.iterations} iterations per location on this server (ask an admin to raise MONITOR_MAX_ITERATIONS).`);
  if (Number.isInteger(c) && c > limits.concurrency) notes.push(`At most ${limits.concurrency} at once on this server (MONITOR_MAX_CONCURRENCY).`);
  for (const l of picked) if (Number.isInteger(c) && c > l.maxConcurrency && c <= limits.concurrency) notes.push(`${l.name} runs at most ${l.maxConcurrency} at once: it will run ${l.maxConcurrency} at a time there.`);
  for (const l of picked) if (l.kind === 'agent' && !l.online) notes.push(`${l.name} is offline right now: runs fail there until its agent is started.`);
  if (kind !== 'http') for (const l of picked) if (l.agent && l.agent.browser === false) notes.push(`${l.name} has no browser: page and test monitors fail there.`);

  const save = async () => {
    setBusy(true); setErr(null);
    const target: MonitorTarget = kind === 'http'
      ? { kind, url, method: method as 'GET', ...(expectStatus.trim() ? { expectStatus: expectStatus.split(/[\s,]+/).filter(Boolean).map(Number) } : {}), ...(expectText ? { expectText } : {}) }
      : kind === 'page' ? { kind, url, ...(waitFor ? { waitFor } : {}), ...(expectText ? { expectText } : {}) }
      : { kind, testId, ...(actionStep ? { actionStep: Number(actionStep) - 1 } : {}) };
    const body: MonitorInput = {
      name, target, environmentId: environmentId || undefined, enabled, locations: locs, notify,
      load: { iterations: n, concurrency: c, intervalMs: Number(intervalMs), timeoutMs: Number(timeoutMs) },
      thresholds: { ...(loadP95 ? { loadP95Ms: Number(loadP95) } : {}), ...(finishP95 ? { finishP95Ms: Number(finishP95) } : {}), ...(maxFail ? { maxFailurePct: Number(maxFail) } : {}) },
      schedules: cron.trim() ? [{ ...(monitor?.schedules[0]?.id ? { id: monitor.schedules[0].id } : {}), cron: cron.trim(), timezone: tz, enabled: true }] : [],
    };
    if (!monitor) delete (body as { environmentId?: string }).environmentId;
    if (!monitor && environmentId) body.environmentId = environmentId;
    try { onSaved(monitor ? await monitorsApi.update(workspace.id, monitor.id, body) : await monitorsApi.create(workspace.id, body)); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <Modal title={monitor ? `Edit ${monitor.name}` : 'New monitor'} onClose={onClose}>
      <div className="space-y-3 text-sm" data-testid="monitor-editor">
        <Field title="What your team sees in the list and in alerts" label="Name"><input className="inp w-full" data-testid="monitor-name" value={name} placeholder="Checkout API from every region" onChange={(e) => setName(e.target.value)} /></Field>
        <fieldset className="space-y-2">
          <legend className="text-xs text-slate-600 mb-1">What to check</legend>
          <div className="flex gap-1" role="radiogroup">
            {(['http', 'page', 'test'] as const).map((k) => (
              <button title="Choose what each check does" key={k} role="radio" aria-checked={kind === k} data-testid={`kind-${k}`} onClick={() => setKind(k)}
                className={`text-xs px-2 py-1 rounded-md border ${kind === k ? 'bg-indigo-50 border-indigo-400 text-indigo-800' : 'border-slate-300 text-slate-700'}`}>{KIND_LABEL[k]}</button>
            ))}
          </div>
          <p className="text-xs text-slate-500">{kind === 'http' ? 'Load = time to first byte. Finish = whole response read.' : kind === 'page' ? 'A fresh browser each time (cold cache). Load = the page\'s load event. Finish = network quiet, or the element below shown.' : 'Load = the step you pick (default: the first page open). Finish = the whole test.'}</p>
          {kind !== 'test' && (
            <div className="flex gap-2">
              {kind === 'http' && <select title="What kind of call: GET reads, POST sends" className="inp w-28 shrink-0" aria-label="Method" value={method} onChange={(e) => setMethod(e.target.value)}>{['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((m) => <option key={m}>{m}</option>)}</select>}
              <input title="The address every place opens" className="inp flex-1" data-testid="monitor-url" value={url} placeholder={environmentId ? '/health  (or a full https:// address)' : 'https://example.com/health'} onChange={(e) => setUrl(e.target.value)} />
            </div>
          )}
          {kind === 'http' && <div className="grid grid-cols-1 @md:grid-cols-2 gap-2"><Field title="The status a healthy answer has" label="Expected status (empty = any 2xx/3xx)"><input className="inp w-full" value={expectStatus} placeholder="200" onChange={(e) => setExpectStatus(e.target.value)} /></Field><Field title="The check fails when this text is missing" label="Response must contain (optional)"><input className="inp w-full" value={expectText} onChange={(e) => setExpectText(e.target.value)} /></Field></div>}
          {kind === 'page' && <div className="grid grid-cols-1 @md:grid-cols-2 gap-2"><Field title="The page counts as ready when this element shows" label="Finish when shown (CSS selector, optional)"><input className="inp w-full" value={waitFor} placeholder="#dashboard" onChange={(e) => setWaitFor(e.target.value)} /></Field><Field title="The check fails when this text is missing" label="Page must show (optional)"><input className="inp w-full" value={expectText} onChange={(e) => setExpectText(e.target.value)} /></Field></div>}
          {kind === 'test' && (
            <div className="grid grid-cols-1 @md:grid-cols-2 @xl:grid-cols-3 gap-2">
              <Field title="The recorded test every place runs" label="Test"><select className="inp w-full" data-testid="monitor-test" value={testId} onChange={(e) => setTestId(e.target.value)}>{!webTests.length && <option value="">No web tests yet</option>}{webTests.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
              <Field title="The step whose time you want to follow" label="Step that counts as load"><select className="inp w-full" value={actionStep} onChange={(e) => setActionStep(e.target.value)}><option value="">First page open</option>{steps.map((a, i) => <option key={a.id} value={String(i + 1)}>{i + 1}. {a.type}{a.target?.selectors?.[0] ? ` ${String(a.target.selectors[0].value).slice(0, 30)}` : ''}</option>)}</select></Field>
            </div>
          )}
          <Field title="Its address and values are used for the checks" label="Environment (base URL, variables, secrets)"><select className="inp w-full" value={environmentId} onChange={(e) => setEnvironmentId(e.target.value)}><option value="">None</option>{envs.map((e) => <option key={e.id} value={e.id}>{e.name}{e.protected ? ' (protected)' : ''}{e.baseUrl ? ` (${e.baseUrl})` : ''}</option>)}</select></Field>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-xs text-slate-600 mb-1">How many times</legend>
          <div className="grid grid-cols-2 @lg:grid-cols-4 gap-2">
            <Field title="How many times each run repeats the action" label={`Iterations (max ${limits.iterations})`}><input className="inp w-full" type="number" min={1} max={limits.iterations} data-testid="monitor-iterations" value={iterations} onChange={(e) => setIterations(e.target.value)} /></Field>
            <Field title="How many repeats run at the same moment" label={`At once (max ${limits.concurrency})`}><input className="inp w-full" type="number" min={1} max={limits.concurrency} data-testid="monitor-concurrency" value={concurrency} onChange={(e) => setConcurrency(e.target.value)} /></Field>
            <Field title="Wait this long after each repeat" label="Pause between (ms)"><input className="inp w-full" type="number" min={0} value={intervalMs} onChange={(e) => setIntervalMs(e.target.value)} /></Field>
            <Field title="A repeat that takes longer counts as failed" label="Time limit each (ms)"><input className="inp w-full" type="number" min={1000} value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} /></Field>
          </div>
          <p className="text-xs text-slate-600" data-testid="monitor-total">{Number.isInteger(n) && n > 0 ? <>Each location runs it <b>{n}</b> times, {Number.isInteger(c) && c > 0 ? c : 1} at a time: <b>{n * Math.max(1, locs.length)}</b> runs in total across {locs.length || 0} location{locs.length === 1 ? '' : 's'}, all starting together.</> : 'Enter how many times to run it.'}</p>
        </fieldset>

        <fieldset className="space-y-1">
          <legend className="text-xs text-slate-600 mb-1">From where</legend>
          <div className="grid grid-cols-1 @md:grid-cols-2 gap-1">
            {locations.map((l) => (
              <label title="Check from here" key={l.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" data-testid={`loc-${l.kind === 'local' ? 'local' : l.name}`} checked={locs.includes(l.id)} onChange={(e) => setLocs(e.target.checked ? [...locs, l.id] : locs.filter((x) => x !== l.id))} />
                <span className={`w-2 h-2 rounded-full ${l.online && l.enabled ? 'bg-green-500' : 'bg-slate-300'}`} aria-hidden />
                <span className="truncate">{l.name}{l.region ? <span className="text-slate-500"> · {l.region}</span> : null}</span>
                <span className="text-2xs text-slate-500 ml-auto">≤ {l.maxConcurrency} at once</span>
              </label>
            ))}
          </div>
        </fieldset>
        {notes.length > 0 && <ul className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 space-y-0.5" data-testid="monitor-capacity-notes">{notes.map((x) => <li key={x}><Icon name="warn" /> {x}</li>)}</ul>}

        <fieldset className="space-y-2">
          <legend className="text-xs text-slate-600 mb-1">Pass or fail (empty = not checked)</legend>
          <div className="grid grid-cols-1 @md:grid-cols-2 @xl:grid-cols-3 gap-2">
            <Field title="Fail when the slowest 5 in 100 take longer than this to load" label="Load p95 under (ms)"><input className="inp w-full" type="number" data-testid="monitor-load-p95" value={loadP95} onChange={(e) => setLoadP95(e.target.value)} /></Field>
            <Field title="Fail when the slowest 5 in 100 take longer than this to finish" label="Finish p95 under (ms)"><input className="inp w-full" type="number" data-testid="monitor-finish-p95" value={finishP95} onChange={(e) => setFinishP95(e.target.value)} /></Field>
            <Field title="How many repeats may fail before the monitor fails" label="Failures allowed (%)"><input className="inp w-full" type="number" min={0} max={100} placeholder="0" value={maxFail} onChange={(e) => setMaxFail(e.target.value)} /></Field>
          </div>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-xs text-slate-600 mb-1">Schedule and alerts</legend>
          <div className="flex flex-wrap gap-2">
            <select title="Pick how often to check" className="inp w-40 shrink-0" aria-label="Schedule preset" value={CRON_PRESETS.some((p) => p[1] === cron) ? cron : ''} onChange={(e) => setCron(e.target.value)}><option value="">{cron ? 'Custom' : 'No schedule'}</option>{CRON_PRESETS.map(([l, v]) => <option key={v} value={v}>{l}</option>)}</select>
            <input title="Minute, hour, day, month and weekday, as cron writes them" className="inp flex-1 min-w-[12rem] font-mono" aria-label="Cron" value={cron} placeholder="cron, e.g. */5 * * * *" onChange={(e) => setCron(e.target.value)} />
            <input title="The clock the schedule follows, such as Europe/Paris" className="inp w-40" aria-label="Time zone" value={tz} onChange={(e) => setTz(e.target.value)} />
          </div>
          {usable.length ? usable.map((i) => {
            const on = notify.find((x) => x.integrationId === i.id);
            return (
              <label key={i.id} className="flex items-center gap-2">
                <input title={`Send alerts to ${i.name}`} type="checkbox" checked={!!on} onChange={(e) => setNotify(e.target.checked ? [...notify, { integrationId: i.id, when: 'failure' }] : notify.filter((x) => x.integrationId !== i.id))} />
                <span className="flex-1">{i.name} <span className="text-xs text-slate-500">({i.kind})</span></span>
                {on && <select title="When to send a message" className="inp" value={on.when} onChange={(e) => setNotify(notify.map((x) => (x.integrationId === i.id ? { ...x, when: e.target.value as typeof x.when } : x)))}><option value="failure">When it fails (and recovers)</option><option value="change">When the result changes</option><option value="always">Every run</option></select>}
              </label>
            );
          }) : <p className="text-xs text-slate-500">No destinations yet. <button title="Go to Alerts to add a place for messages" className="text-indigo-700 hover:underline" onClick={onAlerts}>Connect Slack, Teams or email</button></p>}
          <label title="Switch off to pause the checks and keep the results" className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Turned on</label>
        </fieldset>

        {err && <p className="text-sm text-red-700" role="alert" data-testid="monitor-error"><Icon name="warn" /> {err}</p>}
        <div className="flex gap-2 justify-end">
          {monitor && <Btn title="The monitor and its history are gone for good" variant="ghost" className="mr-auto text-red-700" onClick={() => { if (confirm(`Delete ${monitor.name} and its history?`)) void monitorsApi.remove(workspace.id, monitor.id).then(onDeleted).catch((e) => setErr(e.message)); }}>Delete</Btn>}
          <Btn onClick={onClose}>Cancel</Btn>
          <Btn title="Save the monitor" variant="primary" data-testid="save-monitor" disabled={busy || !name.trim() || !locs.length} onClick={() => void save()}>{monitor ? 'Save' : 'Create'}</Btn>
        </div>
      </div>
    </Modal>
  );
}

// --- results -------------------------------------------------------------------------------------------

function RunDetail({ workspace, id, canEdit, tick, onChanged }: { workspace: Workspace; id: string; canEdit: boolean; tick: string; onChanged: () => void }) {
  const [run, setRun] = useState<MonitorRun | null>(null);
  useEffect(() => { monitorsApi.getRun(workspace.id, id).then(setRun).catch(() => {}); }, [id, tick]);
  if (!run) return <div className="px-3 py-2 text-xs text-slate-500">Loading…</div>;
  const active = run.status === 'queued' || run.status === 'running';
  return (
    <div className="px-3 pb-3 space-y-3 bg-slate-50/60" data-testid="monitor-run-detail">
      <div className="flex items-center gap-3 text-xs text-slate-600 flex-wrap pt-2">
        <span>{run.targetLabel}</span>
        <span>{run.load.iterations}× per location, {run.load.concurrency} at a time{run.load.intervalMs ? `, ${run.load.intervalMs} ms apart` : ''}</span>
        <span>Started together at {new Date(run.startAt).toLocaleTimeString()}</span>
        <span className="flex-1" />
        {canEdit && active && <Btn title="Stop this run now" variant="danger" data-testid="cancel-monitor-run" onClick={() => void monitorsApi.cancel(workspace.id, run.id).then(onChanged)}>Stop</Btn>}
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full text-xs" data-testid="monitor-stats-table">
          <caption className="sr-only">Results per location</caption>
          <thead className="text-slate-500 text-left">
            <tr><th className="px-2 py-1.5 font-medium">Location</th><th className="px-2 font-medium">Status</th><th className="px-2 font-medium">Passed</th><th className="px-2 font-medium" colSpan={4}>Load (min · avg · p95 · max)</th><th className="px-2 font-medium" colSpan={4}>Finish (min · avg · p95 · max)</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {run.locations.map((l) => <LocationRow key={l.locationId} l={l} total={run.load.iterations} />)}
            {run.stats && run.locations.length > 1 && <StatsRow label="All locations" s={run.stats} bold />}
          </tbody>
        </table>
      </div>
      {run.locations.some((l) => l.reason || l.concurrencyUsed) && (
        <ul className="text-xs space-y-0.5">
          {run.locations.filter((l) => l.reason).map((l) => <li key={l.locationId} className={l.status === 'failed' ? 'text-red-700' : 'text-amber-900'}>{l.locationName}: {l.reason}</li>)}
          {run.locations.filter((l) => l.concurrencyUsed).map((l) => <li key={`c${l.locationId}`} className="text-slate-600">{l.locationName} ran {l.concurrencyUsed} at a time (its limit).</li>)}
        </ul>
      )}
      <StripChart run={run} />
      {run.stats?.steps && <StepTable steps={run.stats.steps} />}
      {run.stats?.errors && (
        <div className="text-xs"><div className="font-medium text-slate-700">Errors</div>{run.stats.errors.map((e) => <div key={e.message} className="text-red-700">{e.count}× {e.message}</div>)}</div>
      )}
    </div>
  );
}

const pc = (p?: Percentiles) => (p ? [p.min, p.avg, p.p95, p.max] : [undefined, undefined, undefined, undefined]);
function StatsRow({ label, s, bold, status, extra }: { label: string; s?: MonitorStats; bold?: boolean; status?: string; extra?: React.ReactNode }) {
  return (
    <tr className={bold ? 'font-medium bg-slate-50' : ''}>
      <td className="px-2 py-1.5 whitespace-nowrap">{label}{extra}</td>
      <td className="px-2">{status ? <Badge status={status} /> : null}</td>
      <td className="px-2 whitespace-nowrap">{s ? `${s.passed}/${s.count}` : '–'}</td>
      {pc(s?.load).map((v, i) => <td key={`l${i}`} className={`px-2 tabular-nums ${i === 2 ? 'font-semibold' : ''}`}>{msText(v)}</td>)}
      {pc(s?.finish).map((v, i) => <td key={`f${i}`} className={`px-2 tabular-nums ${i === 2 ? 'font-semibold' : ''}`}>{msText(v)}</td>)}
    </tr>
  );
}
function LocationRow({ l, total }: { l: MonitorLocationRun; total: number }) {
  return <StatsRow label={l.locationName} s={l.stats} status={l.status} extra={<>{l.region ? <span className="text-slate-500"> · {l.region}</span> : null}{l.status === 'running' ? <span className="text-slate-500"> · {l.iterations.length}/{total}</span> : null}</>} />;
}

/**
 * Finish time of every iteration, one row per location (a strip plot): the
 * spread and the slow outliers show at a glance. Passed iterations are dots,
 * failed ones are red crosses; the tick is the location's p95.
 */
function StripChart({ run }: { run: MonitorRun }) {
  const rows = run.locations.filter((l) => l.iterations.length);
  const max = useMemo(() => Math.max(1, ...rows.flatMap((l) => l.iterations.map((x) => x.finishMs ?? 0))), [run]);
  if (!rows.length) return null;
  const W = 720, left = 120, right = 16, rowH = 28, top = 8, H = top + rows.length * rowH + 22;
  const x = (v: number) => left + (v / max) * (W - left - right);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  return (
    <figure className="card p-4" data-testid="monitor-chart">
      <figcaption className="text-xs text-slate-600 mb-1">Finish time of each iteration, per location. Dots passed, <span className="text-red-700">✗</span> failed, | p95.</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Finish time of each iteration by location">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={top} y2={H - 18} stroke="var(--color-slate-200)" strokeWidth={1} />
            <text x={x(t)} y={H - 4} fontSize={10} textAnchor="middle" fill="var(--color-slate-500)">{msText(t)}</text>
          </g>
        ))}
        {rows.map((l, r) => {
          const cy = top + r * rowH + rowH / 2;
          return (
            <g key={l.locationId}>
              <text x={left - 8} y={cy + 4} fontSize={11} textAnchor="end" fill="var(--color-slate-700)">{l.locationName.slice(0, 18)}</text>
              {l.iterations.map((it) => {
                const cx = x(it.finishMs ?? 0);
                const jitter = ((it.i * 7919) % 11 - 5) * 1.2;
                const tip = `#${it.i + 1} ${it.ok ? 'passed' : 'failed'} · load ${msText(it.loadMs)} · finish ${msText(it.finishMs)}${it.status ? ` · HTTP ${it.status}` : ''}${it.error ? ` · ${it.error}` : ''}`;
                return it.ok
                  ? <circle key={it.i} cx={cx} cy={cy + jitter} r={4} fill="var(--color-indigo-600)" fillOpacity={0.75} stroke="var(--color-white)" strokeWidth={1}><title>{tip}</title></circle>
                  : <text key={it.i} x={cx} y={cy + jitter + 4} fontSize={12} textAnchor="middle" fill="var(--color-red-700)">✗<title>{tip}</title></text>;
              })}
              {l.stats?.finish && <line x1={x(l.stats.finish.p95)} x2={x(l.stats.finish.p95)} y1={cy - 10} y2={cy + 10} stroke="var(--color-slate-900)" strokeWidth={2}><title>{`p95 ${msText(l.stats.finish.p95)}`}</title></line>}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

function StepTable({ steps }: { steps: NonNullable<MonitorStats['steps']> }) {
  return (
    <div className="card overflow-x-auto">
      <table className="w-full text-xs">
        <caption className="text-left px-2 py-1.5 font-medium text-slate-700">Time per step (passed iterations, all locations)</caption>
        <thead className="text-slate-500 text-left"><tr><th className="px-2 font-medium">Step</th><th className="px-2 font-medium">min</th><th className="px-2 font-medium">avg</th><th className="px-2 font-medium">p95</th><th className="px-2 font-medium">max</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {steps.map((s) => <tr key={s.index}><td className="px-2 py-1">{s.index + 1}. {s.name}</td><td className="px-2 tabular-nums">{msText(s.min)}</td><td className="px-2 tabular-nums">{msText(s.avg)}</td><td className="px-2 tabular-nums font-semibold">{msText(s.p95)}</td><td className="px-2 tabular-nums">{msText(s.max)}</td></tr>)}
        </tbody>
      </table>
    </div>
  );
}

/** Finish p95 of the last runs, oldest to newest, as a small line: is it getting slower? */
function Trend({ workspace, monitorId, tick }: { workspace: Workspace; monitorId: string; tick: number }) {
  const [runs, setRuns] = useState<MonitorRunSummary[]>([]);
  useEffect(() => { monitorsApi.runs(workspace.id, monitorId, 30).then(setRuns).catch(() => {}); }, [monitorId, Math.floor(tick / 10)]);
  const pts = runs.filter((r) => r.stats?.finish).reverse();
  if (pts.length < 2) return null;
  const vals = pts.map((r) => r.stats!.finish!.p95);
  const max = Math.max(...vals), min = Math.min(...vals);
  const W = 300, H = 40;
  const px = (i: number) => (i / (pts.length - 1)) * (W - 8) + 4;
  const py = (v: number) => H - 6 - ((v - min) / Math.max(1, max - min)) * (H - 12);
  return (
    <div className="text-2xs text-slate-500" data-testid="monitor-trend">
      <div>Finish p95, last {pts.length} runs: {msText(vals[vals.length - 1])} now (range {msText(min)} to {msText(max)})</div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-10" role="img" aria-label="Finish p95 over recent runs">
        <polyline points={pts.map((_, i) => `${px(i)},${py(vals[i])}`).join(' ')} fill="none" stroke="var(--color-indigo-600)" strokeWidth={2} strokeLinejoin="round" />
        {pts.map((r, i) => <circle key={r.id} cx={px(i)} cy={py(vals[i])} r={r.status === 'passed' ? 2.5 : 4} fill={r.status === 'passed' ? 'var(--color-indigo-600)' : 'var(--color-red-700)'} stroke="var(--color-white)" strokeWidth={1}><title>{`${new Date(r.queuedAt).toLocaleString()} · p95 ${msText(vals[i])} · ${r.status}`}</title></circle>)}
      </svg>
    </div>
  );
}
