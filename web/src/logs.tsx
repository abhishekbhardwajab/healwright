import { Icon } from './icons';
import { useEffect, useMemo, useState } from 'react';
import type { Execution } from '@model/actions';
import type { FindingStatus, KnownLogError, LogDecisionAction, LogFinding, LogLevel, PublicLogSource } from '@logs/types';
import { PageHeader } from './nav';
import { logsApi, type LogConnectorInfo, type LogStatusFilter, type Role } from './api';
import { Btn } from './panels';

const ACTION_LABEL: Record<LogDecisionAction, string> = { link: 'Known bug (Jira)', ignore: 'Ignore (noise)', pass: 'Pass through (expected)' };
const ACTION_HINT: Record<LogDecisionAction, string> = {
  link: 'A known bug: every run that hits it says so, and Jira alerts comment on this issue instead of filing another',
  ignore: 'Noise: hidden from runs and never the cause of a failure',
  pass: 'Expected: still shown on runs, but not a problem and never the cause of a failure',
};
const STATUS_STYLE: Record<FindingStatus, string> = {
  new: 'bg-red-600 text-white', linked: 'bg-violet-600 text-white', passed: 'bg-slate-200 text-slate-700', ignored: 'bg-slate-100 text-slate-500',
};
const STATUS_LABEL: Record<FindingStatus, string> = { new: 'new', linked: 'known bug', passed: 'expected', ignored: 'ignored' };
const LEVEL_STYLE: Record<LogLevel, string> = { fatal: 'text-red-800 font-semibold', error: 'text-red-700', warn: 'text-amber-700', info: 'text-slate-600', debug: 'text-slate-500' };
const ORIGIN: Record<string, string> = { manual: 'chosen by a person', 'bug-report': 'learned from a filed bug', 'jira-alert': 'learned from a Jira alert', file: 'from healwright.logs.json' };
const ago = (t: number) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };

/** Buttons to decide what an error means. Used on the Server logs page and on a run. */
function DecideButtons({ ws, fp, current, suggestion, onDone, onError, compact }: {
  ws: string; fp: string; current?: LogDecisionAction; suggestion?: { action: LogDecisionAction; issueKey?: string };
  onDone: (k: KnownLogError) => void; onError: (e: string) => void; compact?: boolean;
}) {
  const [linking, setLinking] = useState(false);
  const [key, setKey] = useState(suggestion?.issueKey ?? '');
  const [found, setFound] = useState<Array<{ key: string; summary: string; status?: string; url: string }> | null>(null);
  const go = (action: LogDecisionAction | null, issueKey?: string) => logsApi.decide(ws, fp, { action, ...(issueKey ? { issueKey } : {}) }).then((k) => { setLinking(false); onDone(k); }, (e: Error) => onError(e.message));
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="log-decide">
      {suggestion && !current && (
        <Btn data-testid="log-accept-suggestion" variant="primary" onClick={() => void go(suggestion.action, suggestion.issueKey)} title="Apply the suggestion">
          ✓ {suggestion.action === 'link' ? `Link to ${suggestion.issueKey}` : ACTION_LABEL[suggestion.action]}
        </Btn>
      )}
      {linking ? (
        <span className="flex items-center gap-1">
          <input title="The issue this error belongs to" data-testid="log-issue-key" className="inp !w-28 !py-0.5 text-xs" placeholder="SHOP-123" value={key} onChange={(e) => setKey(e.target.value.toUpperCase())} />
          <Btn title="This error is a known bug. Later runs link to it" data-testid="log-link-save" variant="primary" disabled={!key} onClick={() => void go('link', key)}>Link</Btn>
          <Btn data-testid="log-jira-search" title="Search open Jira issues for this error's words" onClick={() => logsApi.jiraSearch(ws, fp).then((r) => setFound(r.issues), (e: Error) => onError(e.message))}>Find in Jira</Btn>
          <Btn onClick={() => { setLinking(false); setFound(null); }}>Cancel</Btn>
        </span>
      ) : (
        <>
          <Btn data-testid="log-link" title={ACTION_HINT.link} className={current === 'link' ? '!border-violet-500' : ''} onClick={() => setLinking(true)}><Icon name="link" /> {compact ? 'Link' : ACTION_LABEL.link}</Btn>
          <Btn data-testid="log-ignore" title={ACTION_HINT.ignore} className={current === 'ignore' ? '!border-violet-500' : ''} onClick={() => void go('ignore')}><Icon name="hide" /> {compact ? 'Ignore' : ACTION_LABEL.ignore}</Btn>
          <Btn data-testid="log-pass" title={ACTION_HINT.pass} className={current === 'pass' ? '!border-violet-500' : ''} onClick={() => void go('pass')}><Icon name="pass" /> {compact ? 'Pass' : ACTION_LABEL.pass}</Btn>
          {current && <Btn data-testid="log-clear" title="Forget the decision: the error counts as new again" onClick={() => void go(null)}>Clear</Btn>}
        </>
      )}
      {found && (
        <ul className="w-full text-xs mt-1 space-y-0.5" data-testid="log-jira-results">
          {!found.length && <li className="text-slate-500">No open issue mentions this error. Type a key, or file a bug from the run.</li>}
          {found.map((i) => (
            <li key={i.key} className="flex items-center gap-2">
              <button title={`This error belongs to ${i.key}`} className="underline text-indigo-700" onClick={() => void go('link', i.key)}>{i.key}</button>
              <span className="truncate">{i.summary}</span><span className="text-slate-500">{i.status}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Server logs of one run: errors next to their step, with what the team decided. Shown under a run's results. */
export function ServerLogsCard({ execution, stepNames }: { execution: Execution; stepNames: string[] }) {
  const logs = execution.serverLogs!;
  const [findings, setFindings] = useState<LogFinding[]>(logs.findings);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => setFindings(logs.findings), [logs]);
  const ws = execution.workspaceId;
  const fresh = findings.filter((f) => f.status === 'new').length;
  const failedSources = logs.sources.filter((s) => !s.ok);
  const apply = (fp: string, k: KnownLogError) => setFindings((fs) => fs.map((f) => f.fingerprint !== fp ? f : {
    ...f, status: !k.decision ? 'new' : k.decision.action === 'link' ? 'linked' : k.decision.action === 'ignore' ? 'ignored' : 'passed',
    issueKey: k.decision?.issueKey, needsReview: false, suggestion: undefined, decidedBy: k.decision?.origin,
  }));
  return (
    <div className="border border-slate-200 rounded-md p-2 space-y-2" data-testid="server-logs">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-slate-800"><Icon name="logs" /> Server logs</span>
        <span className="text-xs text-slate-500" data-testid="server-logs-summary">
          {findings.length ? `${findings.length} error${findings.length === 1 ? '' : 's'}${fresh ? `, ${fresh} new` : ''}` : 'No errors'}
          {logs.ignored ? `, ${logs.ignored} ignored` : ''} · {logs.sources.map((s) => s.name).join(', ')} · {new Date(logs.window.from).toLocaleTimeString()}–{new Date(logs.window.to).toLocaleTimeString()}
        </span>
        <a title="See every error and what was decided" className="ml-auto text-xs underline text-indigo-700" href="#/logs">All known errors</a>
      </div>
      {failedSources.map((s) => <div key={s.id} className="text-xs text-amber-800 bg-amber-50 rounded-md px-2 py-1"><Icon name="warn" /> {s.name}: {s.detail}</div>)}
      {error && <div className="text-xs text-red-700" role="alert">{error}</div>}
      <ul className="space-y-1">
        {findings.map((f) => (
          <li key={f.fingerprint} className="text-xs border-t border-slate-100 pt-1" data-testid="server-log">
            <div className="flex items-center gap-2 flex-wrap">
              <span className={`text-3xs uppercase rounded-md px-1.5 py-0.5 ${STATUS_STYLE[f.status]}`} data-testid="server-log-status">{f.status === 'linked' ? `known bug ${f.issueKey}` : STATUS_LABEL[f.status]}</span>
              {f.needsReview && <span className="text-3xs rounded-md px-1 bg-amber-100 text-amber-800" title={ORIGIN[f.decidedBy ?? 'manual']}>learned, review</span>}
              <span className="text-slate-500">{f.step !== undefined ? `Step ${f.step + 1}${stepNames[f.step] ? ` · ${stepNames[f.step]}` : ''}` : 'Outside a step'}</span>
              <span className={LEVEL_STYLE[f.level]}>{f.level.toUpperCase()}</span>
              {f.service && <code className="text-slate-600">{f.service}</code>}
              {f.count > 1 && <span className="text-slate-500">×{f.count}</span>}
              {f.issueUrl && <a title="Open this issue in a new tab" className="underline text-violet-700" href={f.issueUrl} target="_blank" rel="noreferrer">{f.issueKey}</a>}
              {ws && <button title={open === f.fingerprint ? 'Close' : 'Say whether this is a known bug, noise or expected'} className="ml-auto text-indigo-700 underline" onClick={() => setOpen(open === f.fingerprint ? null : f.fingerprint)}>{open === f.fingerprint ? 'Close' : 'Decide'}</button>}
            </div>
            <pre className="whitespace-pre-wrap break-words text-2xs text-slate-800 bg-slate-50 rounded-md p-1 mt-0.5 max-h-32 overflow-auto">{f.message}</pre>
            <div className="text-2xs text-slate-500">{new Date(f.ts).toLocaleTimeString()} · {f.sourceName}{f.host ? ` · ${f.host}` : ''}{f.traceId ? ` · trace ${f.traceId}` : ''}</div>
            {f.suggestion && f.status === 'new' && <div className="text-2xs text-indigo-800" data-testid="server-log-suggestion"><Icon name="idea" /> {f.suggestion.why}</div>}
            {open === f.fingerprint && ws && (
              <DecideButtons ws={ws} fp={f.fingerprint} compact suggestion={f.status === 'new' ? f.suggestion : undefined}
                current={f.status === 'linked' ? 'link' : f.status === 'passed' ? 'pass' : f.status === 'ignored' ? 'ignore' : undefined}
                onDone={(k) => { setError(''); apply(f.fingerprint, k); setOpen(null); }} onError={setError} />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

const FILTERS: Array<{ id: LogStatusFilter; label: string; hint: string }> = [
  { id: 'new', label: 'New', hint: 'Errors nobody has decided about yet' },
  { id: 'review', label: 'To review', hint: 'Decided by healwright, waiting for a person to agree' },
  { id: 'link', label: 'Known bugs', hint: 'Errors that belong to a Jira issue' },
  { id: 'ignore', label: 'Ignored', hint: 'Errors that do not matter' },
  { id: 'pass', label: 'Passed through', hint: 'Errors that are expected' },
  { id: 'all', label: 'All', hint: 'Every error seen so far' },
];

/**
 * Server logs page: the logging tools this workspace reads during runs, and
 * every error seen so far with what the team decided about it.
 */
export function LogsPage({ workspace, refreshKey }: { workspace: { id: string; name: string; role: Role }; refreshKey?: number }) {
  const [tab, setTab] = useState<'errors' | 'sources'>('errors');
  const canEdit = workspace.role !== 'viewer';
  return (
    <div className="page" data-testid="logs-page">
      <div className="page-body">
      <PageHeader page="logs">
        <div className="seg" role="tablist">
          <button title="Errors your servers logged, and what the team decided" role="tab" aria-selected={tab === 'errors'} data-testid="logs-tab-errors" onClick={() => setTab('errors')}>Known errors</button>
          {canEdit && <button title="Where healwright reads your server logs" role="tab" aria-selected={tab === 'sources'} data-testid="logs-tab-sources" onClick={() => setTab('sources')}>Log sources</button>}
        </div>
      </PageHeader>
      {tab === 'errors' ? <KnownErrors ws={workspace.id} canEdit={canEdit} refreshKey={refreshKey} onSources={() => setTab('sources')} /> : <Sources ws={workspace.id} isOwner={workspace.role === 'owner'} />}
      </div>
    </div>
  );
}

function KnownErrors({ ws, canEdit, refreshKey, onSources }: { ws: string; canEdit: boolean; refreshKey?: number; onSources: () => void }) {
  const [filter, setFilter] = useState<LogStatusFilter>('new');
  const [q, setQ] = useState('');
  const [data, setData] = useState<{ counts: Record<LogStatusFilter, number>; items: KnownLogError[] } | null>(null);
  const [error, setError] = useState('');
  const load = () => logsApi.errors(ws, filter, q).then(setData, (e: Error) => setError(e.message));
  useEffect(() => { void load(); }, [ws, filter, q, refreshKey]);
  const download = async () => {
    const body = await logsApi.export(ws);
    const blob = new Blob([JSON.stringify({ sources: [], ...body }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'healwright.logs.json'; a.click(); URL.revokeObjectURL(a.href);
  };
  return (
    <div className="space-y-3">
      <div className="max-w-[84ch] text-sm text-slate-600">
        After every run, healwright reads the errors your servers logged while it ran and puts each one next to the step it happened in.
        Decide once what an error means: <b>known bug</b> (linked to a Jira issue), <b>ignore</b> (noise) or <b>pass through</b> (expected).
        The next run that hits the same error follows that decision automatically. Filing a bug from a run teaches it too; those decisions wait here for review.
      </div>
      <div className="flex items-center gap-1 flex-wrap">
        <div className="seg" role="group" aria-label="Which errors to show">
          {FILTERS.map((f) => (
            <button title={f.hint} key={f.id} data-testid={`logs-filter-${f.id}`} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}{data ? ` (${data.counts[f.id] ?? 0})` : ''}
            </button>
          ))}
        </div>
        <input title="Find an error by its text, service or issue" className="inp !w-56 ml-2" placeholder="Search message, service or issue" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search known errors" />
        <Btn className="ml-auto" onClick={() => void download()} title="The decided errors as healwright.logs.json's known list, so CLI runs follow the same decisions"><Icon name="download" /> Decisions for the CLI</Btn>
      </div>
      {error && <div className="text-xs text-red-700" role="alert">{error}</div>}
      {data && !data.counts.all && (
        <div className="text-sm text-slate-600 border border-dashed rounded-md p-4" data-testid="logs-empty">
          No server errors seen yet. {canEdit ? <>Connect <button title="Connect the tool your server logs are in" className="underline text-indigo-700" onClick={onSources}>a log source</button> (Splunk, Grafana Loki, Datadog, Elasticsearch or any JSON API) and run a test.</> : 'An editor can connect a log source.'}
        </div>
      )}
      <ul className="space-y-2">
        {data?.items.map((k) => (
          <li key={k.fingerprint} className="border border-slate-200 rounded-md p-2 bg-white text-xs space-y-1" data-testid="known-error">
            <div className="flex items-center gap-2 flex-wrap">
              {k.decision ? (
                <span className="text-3xs uppercase rounded-md px-1.5 py-0.5 bg-violet-600 text-white" data-testid="known-error-decision">{k.decision.action === 'link' ? `known bug ${k.decision.issueKey}` : k.decision.action === 'ignore' ? 'ignored' : 'passed through'}</span>
              ) : <span className="text-3xs uppercase rounded-md px-1.5 py-0.5 bg-red-600 text-white">new</span>}
              {k.decision && !k.decision.reviewed && <span className="text-3xs rounded-md px-1 bg-amber-100 text-amber-800">{ORIGIN[k.decision.origin]}: review</span>}
              <span className={LEVEL_STYLE[k.level]}>{k.level.toUpperCase()}</span>
              {k.service && <code>{k.service}</code>}
              <span className="text-slate-500">seen in {k.failedRuns} failed and {k.passedRuns} passed run{k.failedRuns + k.passedRuns === 1 ? '' : 's'}, last {ago(k.lastSeen)}</span>
              {k.decision?.issueUrl && <a title="Open this issue in a new tab" className="underline text-violet-700" href={k.decision.issueUrl} target="_blank" rel="noreferrer">{k.decision.issueKey}</a>}
            </div>
            <pre className="whitespace-pre-wrap break-words bg-slate-50 rounded-md p-1 text-2xs">{k.sample}</pre>
            <div className="text-2xs text-slate-500">Pattern: <code>{k.pattern}</code></div>
            {k.tests.length > 0 && <div className="text-2xs text-slate-500">Tests: {k.tests.slice(0, 6).map((t) => t.name).join(', ')}{k.tests.length > 6 ? ` and ${k.tests.length - 6} more` : ''}</div>}
            {k.decision?.note && <div className="text-2xs text-slate-600">Note: {k.decision.note}</div>}
            {canEdit && (
              <div className="flex items-center gap-1 flex-wrap">
                <DecideButtons ws={ws} fp={k.fingerprint} current={k.decision?.action} onDone={() => void load()} onError={setError} />
                {k.decision && !k.decision.reviewed && <Btn title="Agree with this decision so it stays" data-testid="log-confirm" variant="primary" onClick={() => logsApi.confirm(ws, k.fingerprint).then(load, (e: Error) => setError(e.message))}>✓ Looks right</Btn>}
                <Btn className="ml-auto" title="Remove it from this list (it comes back if it happens again)" onClick={() => logsApi.forget(ws, k.fingerprint).then(load, (e: Error) => setError(e.message))}>Forget</Btn>
              </div>
            )}
            {k.history.length > 0 && (
              <details className="text-2xs text-slate-500"><summary title="Show who decided what, and when" className="cursor-pointer">Earlier decisions ({k.history.length})</summary>
                <ul className="pl-4 list-disc">{k.history.map((h, i) => <li key={i}>{new Date(h.at).toLocaleString()}: {h.action}{h.issueKey ? ` ${h.issueKey}` : ''} ({ORIGIN[h.origin]})</li>)}</ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Sources({ ws, isOwner }: { ws: string; isOwner: boolean }) {
  const [connectors, setConnectors] = useState<LogConnectorInfo[]>([]);
  const [levels, setLevels] = useState<LogLevel[]>([]);
  const [sources, setSources] = useState<PublicLogSource[]>([]);
  const [editing, setEditing] = useState<PublicLogSource | { kind: string; id?: undefined } | null>(null);
  const [error, setError] = useState('');
  const [tested, setTested] = useState<Record<string, Awaited<ReturnType<typeof logsApi.testSource>>>>({});
  const load = () => logsApi.sources(ws).then(setSources, (e: Error) => setError(e.message));
  useEffect(() => { void logsApi.connectors().then((c) => { setConnectors(c.connectors); setLevels(c.levels); }); void load(); }, [ws]);
  const label = (kind: string) => connectors.find((c) => c.kind === kind)?.label ?? kind;
  return (
    <div className="space-y-3" data-testid="log-sources">
      {error && <div className="text-xs text-red-700" role="alert">{error}</div>}
      {!sources.length && <p className="text-sm text-slate-600">No log sources yet. {isOwner ? 'Add one below.' : 'A workspace owner can add one.'}</p>}
      <ul className="space-y-2">
        {sources.map((s) => (
          <li key={s.id} className="border border-slate-200 rounded-md p-2 bg-white text-xs space-y-1" data-testid="log-source">
            <div className="flex items-center gap-2 flex-wrap">
              <b className="text-sm">{s.name}</b><span className="text-slate-500">{label(s.kind)}</span>
              {!s.enabled && <span className="px-1 rounded-md bg-slate-200">off</span>}
              <span className="text-slate-500">{s.minLevel}+ · {s.environments.length ? `only ${s.environments.join(', ')}` : 'every environment'} · window −{s.padBeforeSec}s/+{s.padAfterSec}s</span>
              {s.lastCheck && <span className={s.lastCheck.ok ? 'text-emerald-700' : 'text-red-700'} title={new Date(s.lastCheck.at).toLocaleString()}>{s.lastCheck.ok ? '✓' : '✗'} {s.lastCheck.detail}</span>}
              {isOwner && (
                <span className="ml-auto flex gap-1">
                  <Btn title="Check that healwright can read from it" data-testid="log-source-test" onClick={() => logsApi.testSource(ws, s.id).then((r) => { setTested((t) => ({ ...t, [s.id]: r })); void load(); }, (e: Error) => setError(e.message))}>Test</Btn>
                  <Btn title="Change the connection" onClick={() => setEditing(s)}>Edit</Btn>
                  <Btn title="Stop reading from it" variant="remove" onClick={() => logsApi.removeSource(ws, s.id).then(load, (e: Error) => setError(e.message))}>Remove</Btn>
                </span>
              )}
            </div>
            {s.query && <div><code className="text-2xs">{s.query}</code></div>}
            {tested[s.id] && (
              <div className={`rounded-md p-1 ${tested[s.id].ok ? 'bg-emerald-50' : 'bg-red-50'}`} data-testid="log-source-tested">
                {tested[s.id].detail}
                {tested[s.id].sample.map((x, i) => <div key={i} className="font-mono text-2xs truncate">{new Date(x.ts).toLocaleTimeString()} {x.level.toUpperCase()} {x.service ? `${x.service}: ` : ''}{x.message}</div>)}
              </div>
            )}
          </li>
        ))}
      </ul>
      {isOwner && !editing && (
        <div className="flex gap-1 flex-wrap items-center">
          <span className="text-xs text-slate-600">Add:</span>
          {connectors.map((c) => <Btn key={c.kind} data-testid={`log-add-${c.kind}`} title={c.description} onClick={() => setEditing({ kind: c.kind })}>+ {c.label}</Btn>)}
        </div>
      )}
      {editing && (
        <SourceForm ws={ws} connector={connectors.find((c) => c.kind === editing.kind)!} levels={levels} source={editing.id ? editing as PublicLogSource : undefined}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />
      )}
    </div>
  );
}

function SourceForm({ ws, connector, levels, source, onClose, onSaved }: { ws: string; connector: LogConnectorInfo; levels: LogLevel[]; source?: PublicLogSource; onClose: () => void; onSaved: () => void }) {
  const init = useMemo(() => Object.fromEntries(connector.fields.filter((f) => !f.secret).map((f) => [f.key, String(source?.config[f.key] ?? f.default ?? '')])), [connector, source]);
  const [name, setName] = useState(source?.name ?? connector.label);
  const [config, setConfig] = useState<Record<string, string>>(init);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [query, setQuery] = useState(source?.query ?? '');
  const [minLevel, setMinLevel] = useState<LogLevel>(source?.minLevel ?? 'error');
  const [envs, setEnvs] = useState((source?.environments ?? []).join(', '));
  const [pad, setPad] = useState({ before: source?.padBeforeSec ?? 5, after: source?.padAfterSec ?? 5 });
  const [enabled, setEnabled] = useState(source?.enabled ?? true);
  const [error, setError] = useState('');
  const save = async () => {
    const body = {
      kind: connector.kind, name, query, minLevel, enabled, environments: envs.split(',').map((e) => e.trim()).filter(Boolean), padBeforeSec: pad.before, padAfterSec: pad.after,
      config: Object.fromEntries(Object.entries(config).map(([k, v]) => [k, v === '' ? null : v])),
      secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== '')),
    };
    try { if (source) await logsApi.updateSource(ws, source.id, body); else await logsApi.addSource(ws, body); onSaved(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="border border-indigo-200 bg-indigo-50/40 rounded-md p-3 space-y-2 text-xs" data-testid="log-source-form">
      <div className="font-medium text-sm">{source ? `Edit ${source.name}` : `Add ${connector.label}`}</div>
      <p className="text-slate-600">{connector.description}</p>
      <label title="What your team calls this log system" className="block">Name <input className="inp" value={name} onChange={(e) => setName(e.target.value)} data-testid="log-source-name" /></label>
      {connector.fields.map((f) => (
        <label key={f.key} className="block">{f.label}{f.required ? ' *' : ''}
          {f.secret ? (
            <input title="Stored encrypted and never shown again" className="inp" type="password" autoComplete="off" data-testid={`log-field-${f.key}`} placeholder={source?.secretHints[f.key] ? `saved (${source.secretHints[f.key]}); type to replace` : ''} value={secrets[f.key] ?? ''} onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} />
          ) : f.type === 'select' ? (
            <select title={`Choose: ${f.label}`} className="inp" data-testid={`log-field-${f.key}`} value={config[f.key] ?? ''} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}>{f.options!.map((o) => <option key={o}>{o}</option>)}</select>
          ) : (
            <input title={`Fill in: ${f.label}`} className="inp" data-testid={`log-field-${f.key}`} placeholder={f.placeholder} value={config[f.key] ?? ''} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
          )}
          {f.help && <span className="block text-2xs text-slate-500">{f.help}</span>}
        </label>
      ))}
      <label title="Which log lines belong to the system you test" className="block">Query <input className="inp font-mono" data-testid="log-source-query" placeholder={connector.queryPlaceholder} value={query} onChange={(e) => setQuery(e.target.value)} />
        <span className="block text-2xs text-slate-500">{connector.queryHelp}</span></label>
      <div className="flex gap-3 flex-wrap">
        <label title="Anything less serious is left out">Lowest level <select className="inp !w-24" value={minLevel} onChange={(e) => setMinLevel(e.target.value as LogLevel)}>{levels.map((l) => <option key={l}>{l}</option>)}</select></label>
        <label title="Only read logs for runs in these environments">Only environments <input className="inp !w-40" placeholder="staging, qa (empty = all)" value={envs} onChange={(e) => setEnvs(e.target.value)} /></label>
        <label title="Also read logs from just before a run">Read from (s before run) <input className="inp !w-16" type="number" min={0} max={600} value={pad.before} onChange={(e) => setPad({ ...pad, before: Number(e.target.value) })} /></label>
        <label title="Also read logs from just after a run">to (s after run) <input className="inp !w-16" type="number" min={0} max={600} value={pad.after} onChange={(e) => setPad({ ...pad, after: Number(e.target.value) })} /></label>
        <label title="Switch off to stop reading these logs" className="flex items-center gap-1"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> On</label>
      </div>
      <p className="text-2xs text-slate-500">Secrets are encrypted and never shown again. Changing the address of a source means entering its secrets again.</p>
      {error && <div className="text-red-700" role="alert">{error}</div>}
      <div className="flex gap-1"><Btn title="Save the connection" variant="primary" data-testid="log-source-save" onClick={() => void save()}>Save</Btn><Btn onClick={onClose}>Cancel</Btn></div>
    </div>
  );
}
