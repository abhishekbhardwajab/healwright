import { Icon } from './icons';
import { createContext, useContext, useEffect, useState } from 'react';
import { PageHeader } from './nav';
import { mcpApi, type McpCallView, type McpGatherView, type McpServerInput, type McpServerView, type McpServersView, type McpToolChoice, type McpToolInfoView, type McpToolStateName, type Role } from './api';
import { Btn, Field } from './panels';
import type { ApiAssertion, ApiExtract, Execution, McpAction, Action } from '@model/actions';

/**
 * Company MCP servers: the settings page, the MCP tool step editor, run
 * results, and the planner's "context from MCP" card.
 */

// ---------------------------------------------------------------------------
// Tools steps may call, for the step editor (loaded once per workspace)
// ---------------------------------------------------------------------------

const ToolsContext = createContext<{ tools: McpToolChoice[] }>({ tools: [] });

export function McpToolsProvider({ tools, children }: { tools: McpToolChoice[]; children: React.ReactNode }) {
  return <ToolsContext.Provider value={{ tools }}>{children}</ToolsContext.Provider>;
}
export const useMcpTools = () => useContext(ToolsContext).tools;

const STATE: Record<McpToolStateName, { label: string; cls: string; hint: string }> = {
  allowed: { label: 'allowed', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200', hint: 'Approved as it is now' },
  off: { label: 'off', cls: 'bg-slate-50 text-slate-600 border-slate-200', hint: 'Not allowed for tests or the AI' },
  new: { label: 'needs approval', cls: 'bg-amber-50 text-amber-800 border-amber-200', hint: 'Listed by the server, not approved yet' },
  changed: { label: 'changed: review', cls: 'bg-red-50 text-red-800 border-red-200', hint: 'The server changed this tool\'s description, inputs or hints since it was approved. It is blocked until an owner approves it again.' },
  gone: { label: 'gone', cls: 'bg-slate-50 text-slate-500 border-slate-200', hint: 'The server no longer lists this tool' },
};

const API_OPS: ApiAssertion['op'][] = ['equals', 'notEquals', 'contains', 'notContains', 'matches', 'exists', 'notExists', 'lessThan', 'greaterThan', 'length'];

// ---------------------------------------------------------------------------
// Step editor
// ---------------------------------------------------------------------------

export function McpFields({ value: a, onChange }: { value: McpAction; onChange: (patch: Partial<McpAction>) => void }) {
  const tools = useMcpTools();
  const servers = [...new Map(tools.map((t) => [t.server, t.serverName])).entries()];
  const forServer = tools.filter((t) => t.server === a.server);
  const chosen = tools.find((t) => t.server === a.server && t.tool === a.tool);
  const setAssert = (i: number, patch: Partial<ApiAssertion>) => onChange({ asserts: a.asserts.map((c, k) => (k === i ? { ...c, ...patch } : c)) });
  const extract = a.extract ?? [];
  const setExtract = (i: number, patch: Partial<ApiExtract>) => onChange({ extract: extract.map((x, k) => (k === i ? { ...x, ...patch } : x)) });
  const noValue = (op: string) => op === 'exists' || op === 'notExists';
  let argsError = '';
  try { const v = a.arguments?.trim() ? JSON.parse(a.arguments) : {}; if (!v || typeof v !== 'object' || Array.isArray(v)) argsError = 'Arguments must be a JSON object'; } catch (e) { argsError = (e as Error).message; }
  return (
    <div className="space-y-2" data-testid="mcp-fields">
      {!tools.length && <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-2">No MCP tools are allowed in tests yet. An owner connects servers and approves tools on the <a title="Connect servers and choose which tools are allowed" className="underline" href="#/mcp">MCP servers</a> page. You can still type a server key and tool name below (for example for healwright.mcp.json in CI).</div>}
      <div className="flex gap-1">
        {servers.length ? (
          <select title="The server that has the tool" data-testid="mcp-server" className="inp !w-48" value={a.server} onChange={(e) => onChange({ server: e.target.value, tool: tools.find((t) => t.server === e.target.value)?.tool ?? '' })}>
            {!servers.some(([k]) => k === a.server) && <option value={a.server}>{a.server || '(choose)'}</option>}
            {servers.map(([k, n]) => <option key={k} value={k}>{n} ({k})</option>)}
          </select>
        ) : <input title="The key of the server, as in healwright.mcp.json" data-testid="mcp-server" className="inp !w-40 font-mono text-xs" placeholder="orders" value={a.server} onChange={(e) => onChange({ server: e.target.value.toLowerCase() })} />}
        {forServer.length ? (
          <select title="The tool this step calls" data-testid="mcp-tool" className="inp flex-1" value={a.tool} onChange={(e) => onChange({ tool: e.target.value })}>
            {!forServer.some((t) => t.tool === a.tool) && <option value={a.tool}>{a.tool || '(choose a tool)'}</option>}
            {forServer.map((t) => <option key={t.tool} value={t.tool}>{t.title ? `${t.title} (${t.tool})` : t.tool}{t.readOnly ? '' : ' (can change data)'}</option>)}
          </select>
        ) : <input title="The tool's name on the server" data-testid="mcp-tool" className="inp flex-1 font-mono text-xs" placeholder="get_order" value={a.tool} onChange={(e) => onChange({ tool: e.target.value })} />}
      </div>
      {chosen && <p className="text-2xs text-slate-600" data-testid="mcp-tool-description">{chosen.description || 'No description.'}{!chosen.readOnly && <span className="text-amber-700"> This tool may change data.</span>}</p>}
      <Field label="Arguments (JSON). String values take ${variables} and ${secret.NAME}.">
        <textarea title="What to send to the tool, as JSON" data-testid="mcp-arguments" className="inp font-mono text-xs h-20" value={a.arguments ?? ''} placeholder={chosen?.example ?? '{"orderId": "${orderId}"}'} onChange={(e) => onChange({ arguments: e.target.value })} />
        <div className="flex gap-2 items-center">
          {chosen && <button title="Start from an example of what the tool expects" className="text-2xs text-indigo-700 underline" onClick={() => onChange({ arguments: JSON.stringify(JSON.parse(chosen.example), null, 1) })}>Fill in from the tool's inputs</button>}
          {argsError && <span className="text-2xs text-red-700">{argsError}</span>}
        </div>
      </Field>
      <label title="The step passes only when the tool refuses" className="flex items-center gap-1 text-xs"><input type="checkbox" data-testid="mcp-expect-error" checked={!!a.expectError} onChange={(e) => onChange({ expectError: e.target.checked || undefined })} /> The tool should answer with an error (a negative test)</label>
      <Field label="Checks on the result (json = structured result; body = its text; time = ms)">
        <div className="space-y-1">
          {a.asserts.map((c, i) => (
            <div key={i} className="flex gap-1 items-center" data-testid="mcp-check">
              <select title="What to look at in the answer" className="inp !w-24" value={c.kind} onChange={(e) => setAssert(i, { kind: e.target.value as ApiAssertion['kind'] })}>{(['json', 'body', 'time'] as const).map((k) => <option key={k}>{k}</option>)}</select>
              {c.kind === 'json' && <input title="Where the value is in the answer" className="inp !w-40 font-mono text-xs" placeholder="status" value={c.path ?? ''} onChange={(e) => setAssert(i, { path: e.target.value })} />}
              <select title="How to compare it" className="inp !w-32" value={c.op} onChange={(e) => setAssert(i, { op: e.target.value as ApiAssertion['op'] })}>{API_OPS.map((k) => <option key={k}>{k}</option>)}</select>
              {!noValue(c.op) && <input title="The value you expect" className="inp flex-1 font-mono text-xs" placeholder="expected" value={c.expected ?? ''} onChange={(e) => setAssert(i, { expected: e.target.value })} />}
              <button title="Remove this check" className="text-red-600 text-xs" onClick={() => onChange({ asserts: a.asserts.filter((_, k) => k !== i) })} aria-label="Remove"><Icon name="close" /></button>
            </div>
          ))}
          <Btn title="Check something in the tool's answer" data-testid="mcp-add-check" onClick={() => onChange({ asserts: [...a.asserts, { kind: 'json', path: '', op: 'exists' }] })}>+ Check</Btn>
        </div>
      </Field>
      <Field label="Save values for later steps (use them as ${name})">
        <div className="space-y-1">
          {extract.map((x, i) => (
            <div key={i} className="flex gap-1 items-center">
              <input title="The name later steps use" className="inp !w-32 font-mono text-xs" placeholder="userId" value={x.variable} onChange={(e) => setExtract(i, { variable: e.target.value })} />
              <span className="text-xs">from</span>
              <select title="What to take the value from" className="inp !w-24" value={x.from} onChange={(e) => setExtract(i, { from: e.target.value as ApiExtract['from'] })}>{['json', 'body'].map((k) => <option key={k}>{k}</option>)}</select>
              {x.from === 'json' && <input title="Where the value is in the answer" className="inp flex-1 font-mono text-xs" placeholder="id" value={x.path ?? ''} onChange={(e) => setExtract(i, { path: e.target.value })} />}
              <button title="Stop saving this value" className="text-red-600 text-xs" onClick={() => onChange({ extract: extract.filter((_, k) => k !== i) })} aria-label="Remove"><Icon name="close" /></button>
            </div>
          ))}
          <Btn title="Keep a value from the answer for a later step" onClick={() => onChange({ extract: [...extract, { variable: '', from: 'json', path: '' }] })}>+ Save a value</Btn>
        </div>
      </Field>
    </div>
  );
}

/** A new MCP tool step: the first allowed tool, with its example arguments. */
export function newMcpStep(tools: McpToolChoice[], id: string, url: string): Action {
  const t = tools[0];
  return { id, type: 'mcp', server: t?.server ?? '', tool: t?.tool ?? '', arguments: t ? JSON.stringify(JSON.parse(t.example), null, 1) : '{}', asserts: [], timestamp: Date.now(), pageAlias: 'page', metadata: { url } } as Action;
}

// ---------------------------------------------------------------------------
// Run results
// ---------------------------------------------------------------------------

export function McpResults({ execution, actions }: { execution: Execution; actions: Action[] }) {
  return (
    <div className="border border-slate-200 rounded-md p-2 space-y-2" data-testid="mcp-results">
      <div className="font-medium text-slate-800">MCP tool calls</div>
      {execution.steps.filter((s) => s.mcp).map((s) => {
        const r = s.mcp!;
        return (
          <details key={s.actionId} open={s.status === 'failed'} data-testid="mcp-result" className="text-xs">
            <summary title="Show what was sent and what came back" className="cursor-pointer">
              <b>Step {s.index + 1}</b> <code>{r.serverName ?? r.server} · {r.tool}</code>{' '}
              {r.isError !== undefined && <span className={r.isError ? 'text-amber-700' : 'text-emerald-700'}>{r.isError ? 'tool error' : 'ok'}</span>} {r.durationMs !== undefined && <span className="text-slate-500">{r.durationMs} ms</span>}
              {actions[s.index]?.name && <span className="text-slate-500"> · {actions[s.index].name}</span>}
            </summary>
            <div className="ml-4 text-slate-600">Arguments: <code>{r.arguments}</code></div>
            <ul className="ml-4 my-1">{r.checks.map((c, i) => <li key={i} className={c.ok ? 'text-emerald-700' : 'text-red-700'}>{c.ok ? '✓' : '✗'} {c.label}{!c.ok && c.actual !== undefined ? ` (got ${c.actual})` : ''}</li>)}</ul>
            {r.extracted && <div className="ml-4">Saved: {Object.entries(r.extracted).map(([k, v]) => <code key={k} className="mr-2">{k} = {v}</code>)}</div>}
            {r.result !== undefined && <pre className="bg-slate-50 border rounded-md p-1 max-h-40 overflow-auto whitespace-pre-wrap">{r.result}{r.resultTruncated ? '\n…' : ''}</pre>}
          </details>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Settings page
// ---------------------------------------------------------------------------

const EMPTY: McpServerInput = { key: '', name: '', url: '', transport: 'http', auth: { kind: 'bearer' }, secrets: {} };
const ago = (t?: number) => (t ? new Date(t).toLocaleString() : '');

export function McpServersPage({ workspace, onChanged }: { workspace: { id: string; name: string; role: Role }; onChanged?: () => void }) {
  const [view, setView] = useState<McpServersView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<McpServerInput | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => mcpApi.list(workspace.id).then((v) => { setView(v); if (!open && v.servers.length) setOpen(v.servers[0].id); }).catch((e) => setError(e.message));
  useEffect(() => { setError(null); setNotice(null); setView(null); setOpen(null); void load(); }, [workspace.id]);
  const run = async (what: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice(null);
    try { await what(); await load(); onChanged?.(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  if (!view) return <div className="page p-8 text-sm text-slate-500" data-testid="mcp-page">{error ? error : 'Loading…'}</div>;
  const owner = view.role === 'owner';

  return (
    <div className="page" data-testid="mcp-page">
      <div className="page-body">
        <PageHeader page="mcp">
          {owner && view.policy.workspaceServers && !adding && <Btn title="Connect a server and see which tools it has" variant="primary" data-testid="mcp-add" disabled={view.servers.length >= view.policy.limits.servers} onClick={() => setAdding({ ...EMPTY, auth: { kind: 'bearer' }, secrets: {} })}>+ Connect a server</Btn>}
        </PageHeader>
        <p className="text-sm text-slate-600">
          Connect the MCP (Model Context Protocol) servers your company already runs in front of Jira, Confluence, GitHub, a test-data service or a back office.
          Tests call their tools as steps (create a test user, read an order, reset data), and the test planner's AI can read from them.
          Nothing runs until an owner approves each tool. The AI only ever gets tools that only read data, and a tool that changes after approval is blocked until someone looks again.
        </p>
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md p-2" data-testid="mcp-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md p-2" data-testid="mcp-notice">{notice}</div>}

        {owner && view.catalog.length > 0 && (
          <div className="card p-4 text-sm" data-testid="mcp-catalog">
            <div className="font-medium mb-1">Offered by your administrator</div>
            <ul className="space-y-1">{view.catalog.map((c) => (
              <li key={c.id} className="flex items-center gap-2">
                <span className="flex-1"><b>{c.name}</b> <span className="text-xs text-slate-500">({c.transport}{c.description ? ` · ${c.description}` : ''})</span></span>
                {c.added ? <span className="text-xs text-emerald-700">connected</span> : <Btn title="Connect this server" disabled={busy} data-testid={`mcp-catalog-add-${c.id}`} onClick={() => run(async () => { const r = await mcpApi.add(workspace.id, { catalogId: c.id }); setOpen(r.server.id); setNotice(r.error ? `Connected, but: ${r.error}` : `${c.name} connected.`); })}>Connect</Btn>}
              </li>
            ))}</ul>
          </div>
        )}
        {!view.policy.workspaceServers && <div className="text-xs text-slate-600">On this server, workspaces can only use the MCP servers the administrator offers.</div>}

        {adding && <ServerForm value={adding} busy={busy} policy={view.policy} onCancel={() => setAdding(null)} onChange={setAdding}
          onSave={() => run(async () => { const r = await mcpApi.add(workspace.id, adding); setAdding(null); setOpen(r.server.id); if (r.error) setError(`Saved, but the server did not answer: ${r.error}`); else setNotice(`Connected to ${r.server.serverInfo?.name ?? r.server.name}: ${r.server.tools.length} tools. Read-only tools are allowed in tests; approve the others below.`); })} />}

        {!view.servers.length && !adding && <div className="bg-white border border-dashed border-slate-300 rounded-md p-6 text-center text-sm text-slate-500" data-testid="mcp-empty">No MCP servers yet.{owner ? ' Connect one to call its tools from tests and let the AI read from it.' : ' A workspace owner can connect them.'}</div>}

        {view.servers.map((s) => <ServerCard key={s.id} s={s} owner={owner} canCall={view.role !== 'viewer'} open={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)} busy={busy} workspaceId={workspace.id} run={run} setNotice={setNotice} />)}
      </div>
    </div>
  );
}

function ServerForm({ value: v, onChange, onSave, onCancel, busy, policy, existing }: { value: McpServerInput; onChange: (v: McpServerInput) => void; onSave: () => void; onCancel: () => void; busy: boolean; policy: McpServersView['policy']; existing?: McpServerView }) {
  const set = (p: Partial<McpServerInput>) => onChange({ ...v, ...p });
  const auth = v.auth ?? { kind: 'none' };
  const setAuth = (p: Partial<NonNullable<McpServerInput['auth']>>) => set({ auth: { ...auth, ...p } });
  const secret = (k: string, label: string) => (
    <Field title="Stored encrypted and never shown again" label={label}>
      <input className="inp" type="password" autoComplete="off" data-testid={`mcp-secret-${k}`} value={(v.secrets?.[k] as string) ?? ''}
        placeholder={existing?.secretHints[k] ? `saved: ${existing.secretHints[k]} (leave empty to keep)` : ''} onChange={(e) => set({ secrets: { ...v.secrets, [k]: e.target.value } })} />
    </Field>
  );
  return (
    <fieldset className="bg-white border border-indigo-200 rounded-md p-3 space-y-3" disabled={busy} data-testid="mcp-form">
      <div className="font-medium text-sm">{existing ? `Change ${existing.name}` : 'Connect an MCP server'}</div>
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
        <Field title="What your team calls this server" label="Name"><input className="inp" data-testid="mcp-name" value={v.name ?? ''} placeholder="Orders back office" onChange={(e) => set({ name: e.target.value, ...(!existing && !v.key ? {} : {}) })} /></Field>
        <Field title="Short name used in steps and in CI files" label="Key (what steps use, also in healwright.mcp.json)"><input className="inp font-mono" data-testid="mcp-key" value={v.key ?? ''} placeholder="orders" onChange={(e) => set({ key: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })} /></Field>
        {!existing?.catalogId && <>
          <Field title="Where the server answers" label="Server URL"><input className="inp font-mono text-xs" data-testid="mcp-url" value={v.url ?? ''} placeholder="https://mcp.example.com/mcp" onChange={(e) => set({ url: e.target.value })} /></Field>
          <Field title="How to talk to the server. The first one fits most" label="Transport">
            <select className="inp" data-testid="mcp-transport" value={v.transport ?? 'http'} onChange={(e) => set({ transport: e.target.value as 'http' | 'sse' })}>
              <option value="http">Streamable HTTP (current MCP)</option><option value="sse">HTTP + SSE (older servers, …/sse)</option>
            </select>
          </Field>
          <Field title="How healwright proves who it is to the server" label="Sign-in">
            <select className="inp" data-testid="mcp-auth" value={auth.kind} onChange={(e) => set({ auth: { kind: e.target.value as NonNullable<McpServerInput['auth']>['kind'] }, secrets: {} })}>
              <option value="bearer">Bearer token</option><option value="header">API key in a header</option><option value="oauth-client">OAuth client credentials</option><option value="none">None</option>
            </select>
          </Field>
          {auth.kind === 'bearer' && secret('token', 'Token')}
          {auth.kind === 'header' && <>
            <Field title="The header the key is sent in" label="Header name"><input className="inp font-mono" data-testid="mcp-header-name" value={auth.headerName ?? ''} placeholder="X-API-Key" onChange={(e) => setAuth({ headerName: e.target.value })} /></Field>
            {secret('value', 'Header value')}
          </>}
          {auth.kind === 'oauth-client' && <>
            <Field title="Where healwright asks for a token" label="Token URL"><input className="inp font-mono text-xs" value={auth.tokenUrl ?? ''} placeholder="https://login.example.com/oauth2/token" onChange={(e) => setAuth({ tokenUrl: e.target.value })} /></Field>
            <Field title="The id your identity provider gave healwright" label="Client id"><input className="inp" value={auth.clientId ?? ''} onChange={(e) => setAuth({ clientId: e.target.value })} /></Field>
            {secret('clientSecret', 'Client secret')}
            <Field title="What the token may be used for, if the provider asks" label="Scope (optional)"><input className="inp" value={auth.scope ?? ''} onChange={(e) => setAuth({ scope: e.target.value })} /></Field>
          </>}
        </>}
        <Field title="A call that takes longer counts as failed" label={`Tool call time limit (seconds, up to ${policy.limits.maxTimeoutSec})`}><input className="inp" type="number" min={1} max={policy.limits.maxTimeoutSec} value={v.timeoutSec ?? 30} onChange={(e) => set({ timeoutSec: Number(e.target.value) })} /></Field>
      </div>
      <p className="text-2xs text-slate-500">Secrets are encrypted for this workspace and never shown again. They are only sent to this server's address: change the address and they must be entered again.{policy.allowedHosts.length ? ` Private hosts allowed here: ${policy.allowedHosts.join(', ')}.` : ' Servers on a private network need the administrator to allow them (MCP_ALLOWED_HOSTS).'}</p>
      <div className="flex gap-2"><Btn title={existing ? 'Save the connection' : 'Connect and see which tools it has. None can be used until you allow it'} variant="primary" data-testid="mcp-save" onClick={onSave}>{existing ? 'Save' : 'Connect and list tools'}</Btn><Btn onClick={onCancel}>Cancel</Btn></div>
    </fieldset>
  );
}

function ServerCard({ s, owner, canCall, open, onToggle, busy, workspaceId, run, setNotice }: {
  s: McpServerView; owner: boolean; canCall: boolean; open: boolean; onToggle: () => void; busy: boolean; workspaceId: string;
  run: (f: () => Promise<void>) => Promise<void>; setNotice: (s: string | null) => void;
}) {
  const [editing, setEditing] = useState<McpServerInput | null>(null);
  const [trying, setTrying] = useState<string | null>(null);
  const names = [...new Set([...s.tools.map((t) => t.name), ...Object.keys(s.policies)])];
  const changed = names.filter((n) => s.toolStates[n] === 'changed');
  const pending = names.filter((n) => s.toolStates[n] === 'new');
  return (
    <div className="card" data-testid="mcp-server">
      <button title="Show this server's tools and settings" className="w-full flex items-center gap-2 p-3 text-left" onClick={onToggle}>
        <span className={`w-2 h-2 rounded-full ${!s.enabled ? 'bg-slate-300' : s.lastCheck?.ok === false ? 'bg-red-500' : s.lastCheck?.ok ? 'bg-emerald-500' : 'bg-slate-300'}`} />
        <span className="font-medium">{s.name}</span>
        <code className="text-xs text-slate-500">{s.key}</code>
        <span className="text-xs text-slate-500">{s.catalogId ? `from the catalog · ${s.transport}` : s.host}</span>
        {!s.enabled && <span className="text-3xs px-1.5 rounded-md bg-slate-100 text-slate-600">off</span>}
        <span className="ml-auto text-xs text-slate-500">{s.tools.length} tools{changed.length ? <span className="text-red-700"> · {changed.length} changed</span> : ''}{pending.length ? <span className="text-amber-700"> · {pending.length} to approve</span> : ''}</span>
      </button>
      {open && (
        <div className="border-t border-slate-100 p-3 space-y-3 text-sm">
          <div className="text-xs text-slate-600">
            {s.serverInfo && <div>Server: <b>{s.serverInfo.name}</b> {s.serverInfo.version} · MCP {s.serverInfo.protocolVersion}{s.toolsAt ? ` · tools listed ${ago(s.toolsAt)}` : ''}</div>}
            {s.lastCheck && <div className={s.lastCheck.ok ? 'text-emerald-700' : 'text-red-700'} data-testid="mcp-last-check">{s.lastCheck.ok ? '✓' : '✗'} {s.lastCheck.detail}</div>}
            {s.url && <div className="font-mono">{s.url}{s.auth.kind !== 'none' ? ` · sign-in: ${s.auth.kind}${s.auth.headerName ? ` (${s.auth.headerName})` : ''}` : ''}</div>}
          </div>
          {owner && (
            <div className="flex gap-2 flex-wrap">
              <Btn title="Ask the server again which tools it has" disabled={busy} data-testid="mcp-refresh" onClick={() => run(async () => { const r = await mcpApi.refresh(workspaceId, s.id); setNotice(r.lastCheck?.detail ?? 'Refreshed'); })}>Refresh tools</Btn>
              <Btn title="Change the connection" disabled={busy} onClick={() => setEditing({ key: s.key, name: s.name, url: s.url, transport: s.transport === 'sse' ? 'sse' : 'http', auth: s.auth, timeoutSec: s.timeoutSec, secrets: {} })}>Edit</Btn>
              <Btn title={s.enabled ? 'Stop using this server for now' : 'Use this server again'} disabled={busy} onClick={() => run(async () => { await mcpApi.update(workspaceId, s.id, { enabled: !s.enabled }); })}>{s.enabled ? 'Turn off' : 'Turn on'}</Btn>
              <Btn title="Disconnect it. Tests that call it will fail" variant="remove" disabled={busy} onClick={() => { if (confirm(`Remove ${s.name}? Tests that call it will fail.`)) void run(async () => { await mcpApi.remove(workspaceId, s.id); }); }}>Remove</Btn>
            </div>
          )}
          {editing && <ServerForm value={editing} existing={s} busy={busy} policy={{ workspaceServers: true, allowedHosts: [], limits: { servers: 10, maxTimeoutSec: 300 } }} onChange={setEditing} onCancel={() => setEditing(null)}
            onSave={() => run(async () => {
              const b: McpServerInput = { ...editing };
              if (s.catalogId) { delete b.url; delete b.transport; delete b.auth; delete b.secrets; }
              else if (!Object.values(b.secrets ?? {}).some(Boolean)) delete b.secrets;
              await mcpApi.update(workspaceId, s.id, b); setEditing(null); setNotice('Saved. Refresh the tools to check the connection.');
            })} />}
          {changed.length > 0 && <div className="text-xs bg-red-50 border border-red-200 text-red-800 rounded-md p-2"><Icon name="warn" /> {changed.join(', ')} changed on the server since {changed.length > 1 ? 'they were' : 'it was'} approved. Tests and the AI cannot use {changed.length > 1 ? 'them' : 'it'} until an owner compares the old and new definition and approves again.</div>}
          <div className="table-scroll"><table className="w-full text-xs" data-testid="mcp-tools">
            <thead><tr className="text-left text-slate-500"><th className="py-1">Tool</th><th>Kind</th><th>State</th><th className="text-center">Tests</th><th className="text-center">AI</th><th /></tr></thead>
            <tbody>
              {names.map((n) => {
                const t = s.tools.find((x) => x.name === n);
                const p = s.policies[n];
                const st = s.toolStates[n];
                const ro = t?.annotations?.readOnlyHint === true || p?.readOnly === true;
                const set = (b: { tests?: boolean; ai?: boolean; readOnly?: boolean }) => run(async () => { await mcpApi.setTool(workspaceId, s.id, n, { tests: b.tests ?? (st === 'changed' ? false : p?.tests ?? false), ai: b.ai ?? (st === 'changed' ? false : p?.ai ?? false), readOnly: b.readOnly ?? p?.readOnly }); });
                return (
                  <tr key={n} className="border-t border-slate-100 align-top" data-testid={`mcp-tool-${n}`}>
                    <td className="py-1.5 pr-2 max-w-[340px]">
                      <code className="font-medium">{n}</code>{t?.title && <span className="text-slate-500"> · {t.title}</span>}
                      <div className="text-slate-600 line-clamp-2" title={t?.description}>{t?.description}</div>
                      {st === 'changed' && p && t && <ChangedDiff before={p.approved} after={t} />}
                    </td>
                    <td className="pr-2 whitespace-nowrap">{ro ? <span className="text-emerald-700">reads</span> : t?.annotations?.destructiveHint ? <span className="text-red-700">destructive</span> : <span className="text-amber-700">may change data</span>}
                      {owner && t && !t.annotations?.readOnlyHint && <label title="An owner confirms that this tool changes nothing" className="block text-3xs text-slate-500"><input type="checkbox" checked={!!p?.readOnly} disabled={busy} onChange={(e) => void set({ readOnly: e.target.checked, ai: e.target.checked ? undefined : false })} /> only reads data</label>}
                    </td>
                    <td className="pr-2"><span title={STATE[st].hint} className={`px-1.5 py-0.5 rounded-md border text-3xs whitespace-nowrap ${STATE[st].cls}`}>{STATE[st].label}</span></td>
                    <td className="text-center"><input title="Tests may call this tool" type="checkbox" aria-label={`Allow ${n} in tests`} data-testid={`mcp-allow-tests-${n}`} disabled={!owner || busy || !t} checked={st !== 'changed' && !!p?.tests} onChange={(e) => void set({ tests: e.target.checked })} /></td>
                    <td className="text-center"><input type="checkbox" aria-label={`Allow the AI to use ${n}`} data-testid={`mcp-allow-ai-${n}`} disabled={!owner || busy || !t || !ro} title={ro ? 'Let the planner and other AI features read with this tool' : 'The AI only uses tools that only read data'} checked={st !== 'changed' && !!p?.ai} onChange={(e) => void set({ ai: e.target.checked })} /></td>
                    <td className="text-right whitespace-nowrap">{t && canCall && (owner || (st === 'allowed' && p?.tests)) && <button title="Call the tool once and see its answer" className="text-indigo-700 underline" data-testid={`mcp-try-${n}`} onClick={() => setTrying(trying === n ? null : n)}>Try</button>}</td>
                  </tr>
                );
              })}
              {!names.length && <tr><td colSpan={6} className="py-2 text-slate-500">No tools listed yet. {owner ? 'Refresh tools to connect.' : ''}</td></tr>}
            </tbody>
          </table></div>
          {trying && s.tools.find((t) => t.name === trying) && <TryTool workspaceId={workspaceId} server={s} tool={s.tools.find((t) => t.name === trying)!} onClose={() => setTrying(null)} />}
          <details className="text-xs text-slate-600"><summary title="Show the file that lets CI runs reach this server" className="cursor-pointer">Use it in CI (healwright.mcp.json)</summary>
            <pre className="bg-slate-50 border rounded-md p-2 mt-1 overflow-auto">{JSON.stringify({ servers: [s.catalogId ? { key: s.key, '//': 'from the administrator\'s catalog: copy its address or command here' } : { key: s.key, url: s.url, ...(s.transport === 'sse' ? { transport: 'sse' } : {}), ...(s.auth.kind === 'bearer' ? { headers: { Authorization: `Bearer \${${s.key.toUpperCase().replace(/-/g, '_')}_MCP_TOKEN}` } } : s.auth.kind === 'header' ? { headers: { [s.auth.headerName ?? 'X-API-Key']: `\${${s.key.toUpperCase().replace(/-/g, '_')}_MCP_KEY}` } } : {}), tools: names.filter((n) => s.toolStates[n] === 'allowed' && s.policies[n]?.tests) }] }, null, 2)}</pre>
            <p className="mt-1">Then run <code>healwright run tests/ --mcp healwright.mcp.json</code>. Secrets stay in CI variables.</p>
          </details>
        </div>
      )}
    </div>
  );
}

function ChangedDiff({ before, after }: { before: McpToolInfoView; after: McpToolInfoView }) {
  const rows: Array<[string, string, string]> = [];
  if (before.description !== after.description) rows.push(['Description', before.description, after.description]);
  if (JSON.stringify(before.inputSchema) !== JSON.stringify(after.inputSchema)) rows.push(['Inputs', JSON.stringify(before.inputSchema), JSON.stringify(after.inputSchema)]);
  if (JSON.stringify(before.annotations ?? {}) !== JSON.stringify(after.annotations ?? {})) rows.push(['Hints', JSON.stringify(before.annotations ?? {}), JSON.stringify(after.annotations ?? {})]);
  if ((before.title ?? '') !== (after.title ?? '')) rows.push(['Title', before.title ?? '', after.title ?? '']);
  return (
    <div className="mt-1 border border-red-200 rounded-md p-1 bg-white space-y-1" data-testid="mcp-tool-diff">
      {rows.map(([k, a, b]) => <div key={k}><b>{k}</b><div className="text-red-800 line-through break-all">{a.slice(0, 400)}</div><div className="text-emerald-800 break-all">{b.slice(0, 400)}</div></div>)}
      <div className="text-slate-500">Tick Tests or AI again to approve the new definition.</div>
    </div>
  );
}

function TryTool({ workspaceId, server, tool, onClose }: { workspaceId: string; server: McpServerView; tool: McpToolInfoView; onClose: () => void }) {
  const props = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>;
  const [args, setArgs] = useState(JSON.stringify(Object.fromEntries(Object.entries(props).slice(0, 8).map(([k, p]) => [k, p?.type === 'number' || p?.type === 'integer' ? 0 : p?.type === 'boolean' ? false : ''])), null, 1));
  const [res, setRes] = useState<McpCallView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="border border-indigo-200 rounded-md p-2 space-y-2 bg-indigo-50/30" data-testid="mcp-try">
      <div className="flex items-center"><b className="text-xs">Try {tool.name}</b><button title="Close this trial" className="ml-auto text-xs" onClick={onClose} aria-label="Remove"><Icon name="close" /></button></div>
      {tool.annotations?.readOnlyHint !== true && <div className="text-2xs text-amber-800">This tool may change data on {server.name}: it really runs.</div>}
      <textarea title="What to send to the tool, as JSON" className="inp font-mono text-xs h-20" data-testid="mcp-try-args" value={args} onChange={(e) => setArgs(e.target.value)} />
      <Btn title="Really calls the tool" variant="primary" disabled={busy} data-testid="mcp-try-run" onClick={async () => { setBusy(true); setErr(null); setRes(null); try { setRes(await mcpApi.callTool(workspaceId, server.id, tool.name, args)); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } }}>{busy ? 'Calling…' : 'Call'}</Btn>
      {err && <div className="text-xs text-red-700"><Icon name="warn" /> {err}</div>}
      {res && <div className="text-xs" data-testid="mcp-try-result"><span className={res.isError ? 'text-amber-700' : 'text-emerald-700'}>{res.isError ? 'Tool answered with an error' : 'OK'}</span> <span className="text-slate-500">{res.durationMs} ms</span>
        <pre className="bg-white border rounded-md p-1 mt-1 max-h-48 overflow-auto whitespace-pre-wrap">{res.json !== undefined ? JSON.stringify(res.json, null, 2) : res.text}</pre></div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Planner: context from MCP
// ---------------------------------------------------------------------------

export function McpPlannerCard({ workspaceId, canEdit, aiEnabled, onAdded }: { workspaceId: string; canEdit: boolean; aiEnabled: boolean; onAdded: () => void }) {
  const [aiTools, setAiTools] = useState<McpToolChoice[] | null>(null);
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<McpGatherView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { mcpApi.tools(workspaceId, 'ai').then(setAiTools).catch(() => setAiTools([])); }, [workspaceId]);
  if (!aiTools) return null;
  return (
    <div className="card p-4 space-y-2 text-sm" data-testid="mcp-planner">
      <div className="font-medium">Context from your MCP servers</div>
      {!aiTools.length ? <p className="text-xs text-slate-500">Connect your company's MCP servers (Jira, Confluence, a requirements wiki) on the <a title="Connect servers and choose which tools are allowed" className="underline" href="#/mcp">MCP servers</a> page and allow their read-only tools for the AI: the planner can then pull the epic, stories and rules itself.</p> : <>
        <p className="text-xs text-slate-600">The AI reads from {[...new Set(aiTools.map((t) => t.serverName))].join(', ')} using {aiTools.length} read-only tool{aiTools.length === 1 ? '' : 's'} an owner allowed, and saves what it finds as a document for the plan.</p>
        <div className="flex gap-2">
          <input title="What the AI should look for on your servers" className="inp flex-1" data-testid="mcp-gather-goal" placeholder="e.g. Refunds in release 4.2: epic SHOP-1 and its stories" value={goal} disabled={!canEdit || !aiEnabled || busy} onChange={(e) => setGoal(e.target.value)} />
          <Btn title="AI reads through the allowed tools and adds what it finds as a document" variant="primary" data-testid="mcp-gather" disabled={!canEdit || !aiEnabled || busy || !goal.trim()} onClick={async () => {
            setBusy(true); setErr(null); setRes(null);
            try { const r = await mcpApi.gather(workspaceId, { goal }); setRes(r); if (r.doc) onAdded(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
          }}>{busy ? 'Reading…' : 'Gather with AI'}</Btn>
        </div>
        {!aiEnabled && <p className="text-xs text-slate-500">AI is off for this workspace.</p>}
      </>}
      {err && <div className="text-xs text-red-700"><Icon name="warn" /> {err}</div>}
      {res && (
        <div className="text-xs space-y-1" data-testid="mcp-gather-result">
          <div>{res.doc ? <>Saved as <b>{res.doc.title}</b>. </> : 'Nothing to save. '}<span className="text-slate-600">{res.note}</span></div>
          <ul className="space-y-0.5">{res.calls.map((c, i) => <li key={i} className={c.ok ? 'text-slate-700' : 'text-red-700'}>{c.ok ? '✓' : '✗'} <code>{c.server}/{c.tool}</code> {JSON.stringify(c.arguments)} <span className="text-slate-500">· {c.why}</span>{c.flags.length > 0 && <span className="text-amber-700"> · instruction-like text in the result</span>}{!c.ok && <span> · {c.text.slice(0, 160)}</span>}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
