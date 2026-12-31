import { Icon } from './icons';
import { PageHeader } from './nav';
import { useEffect, useState } from 'react';
import { envApi, type EnvColor, type EnvPreview, type Environment, type EnvironmentInput, type Role } from './api';
import type { TestListItem } from '@model/testList';
import { Btn, Field } from './panels';

const COLORS: Record<EnvColor, string> = {
  slate: 'bg-slate-100 text-slate-700 border-slate-300',
  blue: 'bg-blue-50 text-blue-800 border-blue-300',
  green: 'bg-emerald-50 text-emerald-800 border-emerald-300',
  amber: 'bg-amber-50 text-amber-800 border-amber-300',
  red: 'bg-red-50 text-red-800 border-red-300',
  violet: 'bg-violet-50 text-violet-800 border-violet-300',
};

export function EnvChip({ env }: { env: Pick<Environment, 'name' | 'color' | 'protected'> }) {
  return <span className={`text-2xs px-1.5 py-0.5 rounded-md border ${COLORS[env.color ?? 'slate']}`}>{env.protected && <><Icon name="lock" /> </>}{env.name}</span>;
}

const toLines = (v: Record<string, string>) => Object.entries(v).map(([k, x]) => `${k}=${x}`).join('\n');
const fromLines = (t: string) => Object.fromEntries(t.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf('='); return i < 0 ? [l, ''] : [l.slice(0, i).trim(), l.slice(i + 1)]; }));

/**
 * Environments page: dev / staging / production profiles for one workspace.
 * The same recorded test runs on any of them without re-recording: the base
 * URL replaces the site it was recorded on, variables fill ${name}, secrets
 * fill masked steps such as passwords.
 */
export function EnvironmentsPage({ workspace, tests }: { workspace: { id: string; name: string; role: Role }; tests: TestListItem[] }) {
  const canEdit = workspace.role !== 'viewer';
  const owner = workspace.role === 'owner';
  const [items, setItems] = useState<Environment[]>([]);
  const [selected, setSelected] = useState<string | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = () => envApi.list(workspace.id).then((l) => { setItems(l); return l; }).catch((e) => { setError(e.message); return [] as Environment[]; });
  useEffect(() => { void load().then((l) => setSelected((s) => s ?? l[0]?.id ?? null)); }, [workspace.id]);
  const current = items.find((e) => e.id === selected);

  const download = async () => {
    try {
      const data = await envApi.exportFile(workspace.id);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: 'healwright.environments.json' });
      a.click(); URL.revokeObjectURL(url);
    } catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="page" data-testid="environments-page">
      <div className="page-body">
        <PageHeader page="environments">
          {canEdit && <Btn data-testid="env-export" onClick={() => void download()} title="healwright.environments.json for `healwright run --env <name>` in CI. Secret values are not included."><Icon name="download" /> File for CI</Btn>}
        </PageHeader>
        <p className="text-sm text-slate-600">
          Run the same recorded tests on dev, staging or production without re-recording. An environment swaps the site the test was recorded on
          for its <b>base URL</b>, fills <code>{'${name}'}</code> <b>variables</b>, and supplies <b>secrets</b> (like a staging password) to masked steps.
          Pick one next to <i><Icon name="play" /> Run test</i>, or in CI with <code>healwright run --env staging</code>.
        </p>
        {error && <div className="text-xs text-red-700" data-testid="env-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-xs text-emerald-700" data-testid="env-notice">{notice}</div>}
        <div className="split">
          <div className="split-list w-64 space-y-2" data-testid="env-list">
            {items.map((e) => (
              <button title={`Open ${e.name} to see or change it`} key={e.id} data-testid="env-row" onClick={() => { setSelected(e.id); setError(null); setNotice(null); }}
                className={`w-full text-left border rounded-md p-2 bg-white ${selected === e.id ? 'border-indigo-500 ring-1 ring-indigo-200' : 'border-slate-200 hover:border-slate-300'}`}>
                <div className="flex items-center gap-2"><EnvChip env={e} />{e.isDefault && <span className="text-2xs text-slate-500">default</span>}</div>
                <div className="text-2xs text-slate-500 truncate mt-1">{e.baseUrl ?? 'recorded site'}</div>
                <div className="text-2xs text-slate-500">{Object.keys(e.variables).length} variable(s) · {Object.keys(e.secretHints).length} secret(s)</div>
              </button>
            ))}
            {!items.length && <div className="text-xs text-slate-500 border border-dashed border-slate-300 rounded-md p-3">No environments yet. Add <b>staging</b> with its URL to start.</div>}
            {canEdit && <Btn title="Add another place your site runs, such as staging" data-testid="env-add" className="w-full" onClick={() => { setSelected('new'); setError(null); setNotice(null); }}>+ Add environment</Btn>}
          </div>
          <div className="flex-1 min-w-0">
            {selected === 'new' && canEdit && (
              <EnvForm key="new" workspaceId={workspace.id} owner={owner} first={!items.length}
                onSaved={(e) => { setNotice(`Saved ${e.name}`); void load(); setSelected(e.id); }} onError={setError} onCancel={() => setSelected(items[0]?.id ?? null)} />
            )}
            {current && (
              <>
                <EnvForm key={current.id + current.updatedAt} workspaceId={workspace.id} existing={current} owner={owner} readOnly={!canEdit || (!!current.protected && !owner)}
                  onSaved={(e) => { setNotice(`Saved ${e.name}`); void load(); }} onError={setError}
                  onDelete={async () => { try { await envApi.remove(workspace.id, current.id); setNotice(`Deleted ${current.name}`); const l = await load(); setSelected(l[0]?.id ?? null); } catch (e) { setError((e as Error).message); } }} />
                <PreviewBox env={current} tests={tests} />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function EnvForm({ workspaceId, existing, owner, readOnly, first, onSaved, onError, onCancel, onDelete }: {
  workspaceId: string; existing?: Environment; owner: boolean; readOnly?: boolean; first?: boolean;
  onSaved: (e: Environment) => void; onError: (m: string | null) => void; onCancel?: () => void; onDelete?: () => void;
}) {
  const [name, setName] = useState(existing?.name ?? (first ? 'staging' : ''));
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? '');
  const [vars, setVars] = useState(toLines(existing?.variables ?? {}));
  const [color, setColor] = useState<EnvColor>(existing?.color ?? 'blue');
  const [isDefault, setIsDefault] = useState(!!existing?.isDefault);
  const [prot, setProt] = useState(!!existing?.protected);
  const [secretEdits, setSecretEdits] = useState<Record<string, string>>({});
  const [newSecret, setNewSecret] = useState({ name: '', value: '' });
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true); onError(null);
    try {
      const secrets = { ...secretEdits, ...(newSecret.name ? { [newSecret.name.trim()]: newSecret.value } : {}) };
      const body: EnvironmentInput = { name, baseUrl, variables: fromLines(vars), color, isDefault, ...(Object.keys(secrets).length ? { secrets } : {}), ...(owner ? { protected: prot } : {}) };
      const saved = existing ? await envApi.update(workspaceId, existing.id, body) : await envApi.create(workspaceId, body);
      setSecretEdits({}); setNewSecret({ name: '', value: '' });
      onSaved(saved);
    } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };

  const hints = existing?.secretHints ?? {};
  return (
    <div className="card p-4 space-y-3" data-testid="env-form">
      {readOnly && existing?.protected && <div className="text-xs bg-red-50 border border-red-200 text-red-800 rounded-md p-2"><Icon name="lock" /> Protected environment: only workspace owners can change it, and every run must confirm it.</div>}
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
        <Field title="What people pick when they run a test" label="Name"><input data-testid="env-name" className="inp" value={name} disabled={readOnly} placeholder="staging" onChange={(e) => setName(e.target.value)} /></Field>
        <Field title="Runs open this site instead of the recorded one" label="Base URL (the site this environment runs on)"><input data-testid="env-url" className="inp" value={baseUrl} disabled={readOnly} placeholder="https://staging.example.com" onChange={(e) => setBaseUrl(e.target.value)} /></Field>
      </div>
      <Field title="Values that differ per environment, such as a user name" label="Variables: one name=value per line, used as ${name} in steps">
        <textarea data-testid="env-vars" className="inp font-mono text-xs h-20" value={vars} disabled={readOnly} placeholder={'username=qa-bot@example.com\nplan=trial'} onChange={(e) => setVars(e.target.value)} />
      </Field>
      <div>
        <div className="text-xs text-slate-600 mb-1">Secrets: filled into masked steps (passwords). Values are encrypted and never shown again.</div>
        <div className="space-y-1" data-testid="env-secrets">
          {Object.entries(hints).map(([k, h]) => (
            <div key={k} className="flex items-center gap-2 text-xs">
              <code className="w-40 truncate">{k}</code>
              {secretEdits[k] === '' ? <span className="text-red-700">will be removed</span> : <span className="text-slate-500">{h}</span>}
              {!readOnly && <>
                <input title="Type a new value to replace the saved one" className="inp !w-48" type="password" placeholder="new value" value={secretEdits[k] ?? ''} onChange={(e) => setSecretEdits({ ...secretEdits, [k]: e.target.value })} />
                <Btn title="Delete this secret when you save" onClick={() => setSecretEdits({ ...secretEdits, [k]: '' })}>Remove</Btn>
              </>}
            </div>
          ))}
          {!readOnly && (
            <div className="flex items-center gap-2 text-xs">
              <input title="The name steps use for this secret" data-testid="env-secret-name" className="inp !w-40" placeholder="PASSWORD" value={newSecret.name} onChange={(e) => setNewSecret({ ...newSecret, name: e.target.value })} />
              <input title="Stored encrypted. Nobody can read it again here" data-testid="env-secret-value" className="inp !w-48" type="password" placeholder="value" value={newSecret.value} onChange={(e) => setNewSecret({ ...newSecret, value: e.target.value })} />
              <span className="text-slate-500">add a secret</span>
            </div>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-4 text-xs">
        <label title="The colour of its label, to tell environments apart" className="flex items-center gap-1">Colour
          <select className="inp !w-24" value={color} disabled={readOnly} onChange={(e) => setColor(e.target.value as EnvColor)}>
            {(Object.keys(COLORS) as EnvColor[]).map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label title="Runs use this environment unless somebody picks another" className="flex items-center gap-1"><input data-testid="env-default" type="checkbox" checked={isDefault} disabled={readOnly} onChange={(e) => setIsDefault(e.target.checked)} /> Use by default for runs</label>
        <label className={`flex items-center gap-1 ${owner ? '' : 'text-slate-500'}`} title={owner ? 'Ask before a test runs here, so nobody does it by accident' : 'Only workspace owners can protect an environment'}>
          <input data-testid="env-protected" type="checkbox" checked={prot} disabled={!owner || readOnly} onChange={(e) => setProt(e.target.checked)} /> Protected (production): runs must confirm
        </label>
      </div>
      {!readOnly && (
        <div className="flex gap-2 justify-end">
          {onDelete && <Btn title="Remove this environment for everyone" variant="remove" onClick={onDelete}>Delete</Btn>}
          {onCancel && <Btn onClick={onCancel}>Cancel</Btn>}
          <Btn title={existing ? 'Keep the changes for everyone in this workspace' : 'Add it for everyone in this workspace'} data-testid="env-save" variant="primary" disabled={busy || !name.trim()} onClick={() => void save()}>{existing ? 'Save changes' : 'Add environment'}</Btn>
        </div>
      )}
    </div>
  );
}

/** "What changes if I run test X here?": URLs, variables, missing secrets. */
function PreviewBox({ env, tests }: { env: Environment; tests: TestListItem[] }) {
  const [testId, setTestId] = useState('');
  const [p, setP] = useState<EnvPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setP(null); setErr(null); if (testId) envApi.preview(testId, env.id).then(setP).catch((e) => setErr(e.message)); }, [testId, env.id, env.updatedAt]);
  return (
    <div className="card p-4 mt-3 space-y-2 text-xs" data-testid="env-preview">
      <div className="flex items-center gap-2">
        <span className="font-medium text-sm">Check a test against {env.name}</span>
        <select title="See what this test would use here, without running it" data-testid="env-preview-test" className="inp !w-64" value={testId} onChange={(e) => setTestId(e.target.value)}>
          <option value="">choose a test…</option>
          {tests.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </div>
      {err && <div className="text-red-700"><Icon name="warn" /> {err}</div>}
      {p && (
        <>
          <div>Recorded on <code>{p.recordedOn ?? '?'}</code> → runs on <code data-testid="env-preview-runs-on">{p.runsOn ?? '?'}</code></div>
          {p.urls.length > 0 && <ul className="list-disc pl-5 text-slate-600">{p.urls.map((u) => <li key={u.step}>Step {u.step}: {u.from === u.to ? <code>{u.to}</code> : <><code className="line-through text-slate-500">{u.from}</code> → <code>{u.to}</code></>}</li>)}</ul>}
          {p.variables.length > 0 && (
            <div className="table-scroll"><table className="w-full"><tbody>
              {p.variables.map((v) => <tr key={v.name} className="border-t border-slate-100"><td className="py-0.5"><code>{'${' + v.name + '}'}</code></td><td>{v.value ?? <span className="text-red-700">not set</span>}</td><td className="text-slate-500">{v.from}</td></tr>)}
            </tbody></table></div>
          )}
          {p.missingSecrets.length > 0
            ? <div className="text-amber-800" data-testid="env-preview-missing">Needs secret(s) this environment does not have: {p.missingSecrets.join(', ')}. Add them above, or the masked steps will fail.</div>
            : <div className="text-emerald-700">✓ Everything this test needs is set.</div>}
        </>
      )}
    </div>
  );
}

/** Environment picker next to "Run test". Protected environments need a tick first. */
export function EnvRunPicker({ workspaceId, refreshKey, value, confirmed, onChange }: {
  workspaceId: string; refreshKey: number; value: string | undefined; confirmed: boolean;
  onChange: (environment: string | undefined, confirmed: boolean) => void;
}) {
  const [items, setItems] = useState<Environment[]>([]);
  useEffect(() => { envApi.list(workspaceId).then(setItems).catch(() => setItems([])); }, [workspaceId, refreshKey]);
  if (!items.length) return null;
  const def = items.find((e) => e.isDefault);
  // undefined = "workspace default"; '' = recorded site.
  const chosen = value === undefined ? def : items.find((e) => e.id === value);
  return (
    <span className="flex items-center gap-1 mr-1">
      <select data-testid="run-env" className="inp !w-36 !py-0.5 text-xs" value={value ?? (def ? def.id : '')} title="Where to run: the recorded site, or an environment"
        onChange={(e) => onChange(e.target.value, false)}>
        <option value="">recorded site</option>
        {items.map((e) => <option key={e.id} value={e.id}>{e.name}{e.protected ? ' (protected)' : ''}{e.isDefault ? ' (default)' : ''}</option>)}
      </select>
      {chosen?.protected && (
        <label className="text-2xs text-red-700 flex items-center gap-0.5" title={`${chosen.name} is protected: confirm you mean to run against it`}>
          <input data-testid="run-env-confirm" type="checkbox" checked={confirmed} onChange={(e) => onChange(value ?? chosen.id, e.target.checked)} />sure?
        </label>
      )}
    </span>
  );
}
