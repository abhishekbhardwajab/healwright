import { useEffect, useState } from 'react';
import { integrationsApi, type AlertKind, type Delivery, type Integration, type IntegrationInput, type ProviderInfo, type Workspace } from './api';
import { Btn, Field, Modal } from './panels';

const when = (ts: number) => new Date(ts).toLocaleString();

interface Catalog { events: Array<{ kind: AlertKind; label: string }>; providers: ProviderInfo[] }

/**
 * Alerts for one workspace: where flaky tests, real failures and AI fixes are
 * reported (Slack, Teams, Jira, webhooks). Owners manage; editors can look.
 */
export function IntegrationsModal({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const owner = workspace.role === 'owner';
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [items, setItems] = useState<Integration[]>([]);
  const [editing, setEditing] = useState<{ kind: string; existing?: Integration } | null>(null);
  const [log, setLog] = useState<{ id: string; rows: Delivery[] } | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => integrationsApi.list(workspace.id).then(setItems).catch((e) => setError(e.message));
  useEffect(() => { void integrationsApi.providers().then(setCatalog).catch((e) => setError(e.message)); void load(); }, [workspace.id]);
  const act = (fn: () => Promise<unknown>) => async () => { setError(null); setNotice(null); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };
  const label = (k: AlertKind) => catalog?.events.find((e) => e.kind === k)?.label ?? k;
  const prov = (kind: string) => catalog?.providers.find((p) => p.kind === kind);

  if (editing && catalog) {
    return <IntegrationForm workspace={workspace} provider={prov(editing.kind)!} existing={editing.existing} catalog={catalog}
      onDone={() => { setEditing(null); void load(); }} onCancel={() => setEditing(null)} />;
  }
  return (
    <Modal title={`Alerts for ${workspace.name}`} onClose={onClose}>
      <p className="text-xs text-slate-600">Send flaky tests, real failures and AI fixes waiting for review to your team's tools. Alerts come from CI result uploads (and studio runs, if you turn that on).</p>
      <div className="space-y-2" data-testid="integrations">
        {items.map((i) => (
          <div key={i.id} className="border border-slate-200 rounded-md p-2 text-sm" data-testid="integration-row">
            <div className="flex items-center gap-2">
              <span className="font-medium">{i.name}</span>
              <span className="text-2xs px-1.5 rounded-md bg-slate-100 text-slate-600">{prov(i.kind)?.label ?? i.kind}</span>
              {!i.enabled && <span className="text-2xs px-1.5 rounded-md bg-amber-100 text-amber-800">off</span>}
              <div className="flex-1" />
              {owner && <Btn title="Send a message now to check that it arrives" data-testid="integration-test" onClick={act(async () => { const d = await integrationsApi.test(workspace.id, i.id); setNotice({ ok: d.ok, text: d.ok ? `Delivered: ${d.detail ?? 'ok'}` : `Not delivered: ${d.detail ?? 'error'}` }); })}>Send test</Btn>}
              <Btn title="See what was sent and whether it arrived" onClick={act(async () => setLog(log?.id === i.id ? null : { id: i.id, rows: await integrationsApi.deliveries(workspace.id, i.id) }))}>Log</Btn>
              {owner && <Btn title={i.enabled ? 'Stop sending for now' : 'Start sending again'} onClick={act(() => integrationsApi.update(workspace.id, i.id, { enabled: !i.enabled }))}>{i.enabled ? 'Turn off' : 'Turn on'}</Btn>}
              {owner && <Btn title="Change where it goes and what is sent" onClick={() => setEditing({ kind: i.kind, existing: i })}>Edit</Btn>}
              {owner && <Btn title="Remove this destination" variant="remove" onClick={act(() => integrationsApi.remove(workspace.id, i.id))}>Delete</Btn>}
            </div>
            <div className="text-2xs text-slate-500 mt-1">
              {i.events.map(label).join(' · ')} — from {(i.filters.sources ?? ['ci']).map((x) => (x === 'ci' ? 'CI' : 'studio runs')).join(' and ')}{i.filters.branches?.length ? ` on ${i.filters.branches.join(', ')}` : ''}{i.cooldownMinutes ? `, at most once per ${i.cooldownMinutes} min per test` : ''}
            </div>
            {i.lastDelivery && (
              <div className={`text-2xs mt-0.5 ${i.lastDelivery.ok ? 'text-emerald-700' : 'text-red-700'}`} data-testid="integration-last">
                Last: {i.lastDelivery.ok ? 'delivered' : 'failed'} {label(i.lastDelivery.kind).toLowerCase()} · {when(i.lastDelivery.at)}{i.lastDelivery.detail ? ` · ${i.lastDelivery.detail}` : ''}
              </div>
            )}
            {log?.id === i.id && (
              <div className="table-scroll"><table className="w-full text-2xs mt-2" data-testid="delivery-log">
                <tbody>
                  {log.rows.map((d) => (
                    <tr key={d.id} className="border-t border-slate-100">
                      <td className="py-0.5 whitespace-nowrap">{when(d.at)}</td>
                      <td>{d.test ? 'test message' : label(d.kind)}</td>
                      <td className={d.ok ? 'text-emerald-700' : 'text-red-700'}>{d.ok ? 'ok' : 'failed'}{d.attempts > 1 ? ` (${d.attempts} tries)` : ''}</td>
                      <td className="text-slate-500">{d.detail}</td>
                    </tr>
                  ))}
                  {!log.rows.length && <tr><td className="text-slate-500">Nothing sent yet.</td></tr>}
                </tbody>
              </table></div>
            )}
          </div>
        ))}
        {!items.length && <p className="text-xs text-slate-500">No alerts set up yet.</p>}
      </div>
      {owner && catalog && (
        <div className="flex gap-2 flex-wrap items-center">
          <span className="text-xs text-slate-600">Add:</span>
          {catalog.providers.map((p) => <Btn key={p.kind} data-testid={`add-${p.kind}`} title={p.description} onClick={() => setEditing({ kind: p.kind })}>+ {p.label}</Btn>)}
        </div>
      )}
      {!owner && <p className="text-2xs text-slate-500">Only workspace owners can change alerts.</p>}
      {notice && <p className={`text-xs ${notice.ok ? 'text-emerald-700' : 'text-red-700'}`} data-testid="integration-notice">{notice.text}</p>}
      {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
      <div className="flex justify-end"><Btn onClick={onClose}>Close</Btn></div>
    </Modal>
  );
}

function IntegrationForm({ workspace, provider, existing, catalog, onDone, onCancel }: { workspace: Workspace; provider: ProviderInfo; existing?: Integration; catalog: Catalog; onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState(existing?.name ?? provider.label);
  const [config, setConfig] = useState<Record<string, string>>(() => Object.fromEntries(provider.fields.filter((f) => !f.secret).map((f) => [f.key, String(existing?.config[f.key] ?? f.default ?? '')])));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [events, setEvents] = useState<AlertKind[]>(existing?.events ?? provider.defaultEvents);
  const [sources, setSources] = useState<Array<'ci' | 'studio'>>(existing?.filters.sources ?? ['ci']);
  const [branches, setBranches] = useState((existing?.filters.branches ?? []).join(', '));
  const [cooldown, setCooldown] = useState(String(existing?.cooldownMinutes ?? 60));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    const body: IntegrationInput = {
      name, events, cooldownMinutes: Number(cooldown),
      filters: { sources, branches: branches.split(',').map((b) => b.trim()).filter(Boolean) },
      config: Object.fromEntries(Object.entries(config).map(([k, v]) => [k, v.trim()])),
      // Blank secret fields keep what is saved.
      secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, v.trim()])),
    };
    try {
      if (existing) await integrationsApi.update(workspace.id, existing.id, body);
      else await integrationsApi.create(workspace.id, { kind: provider.kind, ...body });
      onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  return (
    <Modal title={`${existing ? 'Edit' : 'Add'} ${provider.label} alert`} onClose={onCancel}>
      <p className="text-xs text-slate-600">{provider.description}</p>
      <form className="space-y-2" onSubmit={save} data-testid="integration-form">
        <Field title="What your team calls this" label="Name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} aria-label="Integration name" /></Field>
        {provider.fields.map((f) => (
          <Field key={f.key} label={f.label}>
            {f.secret ? (
              <input title="Stored encrypted and never shown again" className="inp" type="password" autoComplete="off" aria-label={f.label} data-testid={`field-${f.key}`}
                placeholder={existing?.secretHints[f.key] ? `Saved (${existing.secretHints[f.key]}). Leave blank to keep.` : f.placeholder}
                value={secrets[f.key] ?? ''} onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} />
            ) : f.type === 'select' ? (
              <select title={`Choose: ${f.label}`} className="inp" aria-label={f.label} value={config[f.key]} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}>
                {f.options?.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : (
              <input title={`Fill in: ${f.label}`} className="inp" aria-label={f.label} data-testid={`field-${f.key}`} placeholder={f.placeholder} value={config[f.key] ?? ''} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
            )}
            {f.help && <span className="block text-2xs text-slate-500">{f.help}</span>}
          </Field>
        ))}
        <fieldset className="text-xs space-y-1">
          <legend className="text-slate-600 mb-1">Send</legend>
          {provider.supportedEvents.map((k) => (
            <label title="Send a message when this happens" key={k} className="flex items-center gap-1.5"><input type="checkbox" checked={events.includes(k)} onChange={() => setEvents(toggle(events, k))} />{catalog.events.find((e) => e.kind === k)?.label ?? k}</label>
          ))}
        </fieldset>
        <div className="flex gap-4 text-xs items-end">
          <fieldset className="space-y-1 whitespace-nowrap">
            <legend className="text-slate-600 mb-1">From</legend>
            <label title="Tell people about runs in your build system" className="flex items-center gap-1.5"><input type="checkbox" checked={sources.includes('ci')} onChange={() => setSources(toggle(sources, 'ci'))} />CI uploads</label>
            <label title="Tell people about runs started here" className="flex items-center gap-1.5"><input type="checkbox" checked={sources.includes('studio')} onChange={() => setSources(toggle(sources, 'studio'))} />Studio runs</label>
          </fieldset>
          <Field title="Only runs on these branches send something" label="CI branches (blank = all; * wildcard)"><input className="inp" value={branches} placeholder="main, release/*" onChange={(e) => setBranches(e.target.value)} /></Field>
          <Field title="Stay quiet about the same failure for this long" label="Repeat after (minutes)"><input className="inp !w-24" type="number" min={0} value={cooldown} onChange={(e) => setCooldown(e.target.value)} /></Field>
        </div>
        <p className="text-2xs text-slate-500">Secrets are encrypted on the server and never shown again. A failing test is reported again only after the repeat time, or as soon as it breaks again after passing.</p>
        {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Btn type="button" onClick={onCancel}>Cancel</Btn>
          <Btn title="Save this destination" variant="primary" type="submit" disabled={busy} data-testid="integration-save">{existing ? 'Save' : 'Add'}</Btn>
        </div>
      </form>
    </Modal>
  );
}
