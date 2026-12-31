import { Icon } from '../icons';
import { useEffect, useState } from 'react';
import {
  agentsApi,
  type AgentCaseResult, type AgentReply, type AgentRun, type AgentRunListItem, type AgentSuite, type AgentSuiteListItem, type AgentTargetInput,
  type CheckResult, type PublicAgentTarget, type Workspace,
} from '../api';
import { Btn, Field, Modal } from '../panels';
import { PageHeader } from '../nav';
import { ago } from './tests';

const STATUS: Record<string, { label: string; cls: string; icon: string }> = {
  running: { label: 'Running', cls: 'bg-blue-100 text-blue-800', icon: '…' },
  passed: { label: 'Passed', cls: 'bg-green-100 text-green-800', icon: '✓' },
  failed: { label: 'Failed', cls: 'bg-red-100 text-red-800', icon: '✗' },
  error: { label: 'Could not run', cls: 'bg-amber-100 text-amber-900', icon: '!' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600', icon: '–' },
};
export function RunBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? STATUS.running;
  return <span data-testid="agent-run-status" className={`text-2xs px-1.5 py-0.5 rounded-md font-medium whitespace-nowrap ${s.cls}`}>{s.icon} {s.label}</span>;
}
const pct = (n?: number) => (n === undefined ? '–' : `${Math.round(n * 1000) / 10}%`);
const KIND: Record<string, string> = { directline: 'Copilot Studio / Direct Line', openai: 'OpenAI-compatible', http: 'Custom HTTP API' };
const SCORE_LABEL: Record<string, string> = { semantic: 'Answer accuracy', grounded: 'Groundedness', rubric: 'Rubric', safe: 'Safety', refuses: 'Refusal', noHallucination: 'No hallucination', consistent: 'Bias consistency' };

/**
 * AI agent testing: the agents under test, golden-set suites of conversations,
 * and runs with every turn's reply, the topic that fired, the variables set,
 * the sources cited and the tools called.
 */
export function AgentsPage({ workspace }: { workspace: Workspace }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof agentsApi.overview>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<PublicAgentTarget | 'new' | null>(null);
  const [tryTarget, setTryTarget] = useState<PublicAgentTarget | null>(null);
  const [editSuite, setEditSuite] = useState<AgentSuite | 'new' | null>(null);
  const [runOf, setRunOf] = useState<AgentSuiteListItem | null>(null);
  const [redTeam, setRedTeam] = useState(false);
  const [openRun, setOpenRun] = useState<string | null>(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('run'));
  const [tick, setTick] = useState(0);
  const owner = workspace.role === 'owner';
  const canEdit = owner || workspace.role === 'editor';
  const reload = () => setTick((t) => t + 1);

  useEffect(() => {
    let alive = true;
    agentsApi.overview(workspace.id).then((d) => { if (alive) { setData(d); setError(null); } }).catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [workspace.id, tick]);
  // Poll while something runs.
  useEffect(() => {
    if (!data?.runs.some((r) => r.status === 'running')) return;
    const t = setTimeout(reload, 1500);
    return () => clearTimeout(t);
  }, [data]);

  const act = (p: Promise<unknown>) => p.then(reload).catch((e) => setError(e.message));

  return (
    <main className="page" data-testid="agents-page">
      <div className="page-body">
      <PageHeader page="agents">
        {data?.judge && <span className="text-xs text-slate-500" data-testid="agent-judge">AI checks judged by {data.judge}</span>}
      </PageHeader>
      {error && <div role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">{error}</div>}

      <section className="card p-4 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-medium text-slate-800 mr-auto">Agents under test</h2>
          {owner && <Btn title="Connect a chat agent to test" variant="primary" data-testid="add-agent" onClick={() => setEditTarget('new')}>+ Add agent</Btn>}
        </div>
        {data && !data.targets.length && <p className="text-sm text-slate-500">No agents yet. {owner ? 'Add one: a Copilot Studio agent (Direct Line secret or token endpoint), an OpenAI-compatible endpoint, or any JSON chat API.' : 'A workspace owner adds them.'}</p>}
        <ul className="divide-y divide-slate-100">
          {data?.targets.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-2 py-1.5 text-sm" data-testid="agent-row">
              <span className="font-medium">{t.name}</span>
              <span className="text-xs text-slate-500">{KIND[t.kind]}{t.hasSecret ? ` · secret ${t.secretHint ?? 'saved'}` : ''}</span>
              <span className="flex-1" />
              {canEdit && <Btn title="Say something to the agent and read its answer" data-testid="try-agent" onClick={() => setTryTarget(t)}>Try a message</Btn>}
              {owner && <Btn title="Change how to reach this agent" onClick={() => setEditTarget(t)}>Edit</Btn>}
              {owner && <Btn title="Disconnect this agent" variant="ghost" onClick={() => confirm(`Remove ${t.name}?`) && act(agentsApi.removeTarget(workspace.id, t.id))}>Remove</Btn>}
            </li>
          ))}
        </ul>
      </section>

      <section className="card p-4 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-medium text-slate-800 mr-auto">Test suites (golden sets)</h2>
          {canEdit && <Btn data-testid="new-redteam" title="Prompt injection, private data, harmful help, abuse, bias and hallucination checks for this agent" onClick={() => setRedTeam(true)}><Icon name="shield" /> Red-team suite</Btn>}
          {canEdit && <Btn title="Write questions and the answers you expect" variant="primary" data-testid="new-suite" onClick={() => setEditSuite('new')}>+ New suite</Btn>}
        </div>
        {data && !data.suites.length && <p className="text-sm text-slate-500">No suites yet. A suite is a list of conversations with what each reply must say and do. Start from the example, or import a spreadsheet of questions and expected answers (CSV).</p>}
        <div className="table-scroll"><table className="w-full text-sm">
          <tbody>
            {data?.suites.map((s) => (
              <tr key={s.id} className="border-t border-slate-100" data-testid="suite-row">
                <td className="py-1.5"><div className="font-medium">{s.name}</div><div className="text-xs text-slate-500">{s.caseCount} cases{s.settings.repeat > 1 ? ` × ${s.settings.repeat} runs` : ''}{s.description ? ` · ${s.description}` : ''}</div></td>
                <td className="text-xs">{s.lastRun ? <button title="Open the last run" className="flex items-center gap-1" onClick={() => setOpenRun(s.lastRun!.id)}><RunBadge status={s.lastRun.status} /> <span className="text-slate-500">{pct(s.lastRun.summary.passRate)} · {ago(s.lastRun.startedAt)}</span></button> : <span className="text-slate-500">never run</span>}</td>
                <td className="text-right space-x-1 whitespace-nowrap">
                  {canEdit && <Btn variant="primary" data-testid="run-suite" disabled={!data.targets.length} title={data.targets.length ? 'Ask an agent these questions and score its answers' : 'Add an agent first'} onClick={() => setRunOf(s)}><Icon name="play" /> Run</Btn>}
                  {canEdit && <Btn title="Change the questions and checks" onClick={() => agentsApi.suite(workspace.id, s.id).then(setEditSuite).catch((e) => setError(e.message))}>Edit</Btn>}
                  {canEdit && <Btn title="Delete these questions and their runs" onClick={() => confirm(`Delete ${s.name} and its runs?`) && act(agentsApi.removeSuite(workspace.id, s.id))}>Delete</Btn>}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </section>

      <section className="card p-4 space-y-2">
        <h2 className="font-medium text-slate-800">Recent runs</h2>
        {data && !data.runs.length && <p className="text-sm text-slate-500">No runs yet.</p>}
        <div className="table-scroll"><table className="w-full text-sm">
          <tbody>
            {data?.runs.map((r) => <RunRow key={r.id} r={r} onOpen={() => setOpenRun(r.id)} onCancel={canEdit && r.status === 'running' ? () => act(agentsApi.cancel(workspace.id, r.id)) : undefined} />)}
          </tbody>
        </table></div>
      </section>

      {editTarget && <TargetDialog ws={workspace.id} target={editTarget === 'new' ? null : editTarget} onClose={() => setEditTarget(null)} onSaved={() => { setEditTarget(null); reload(); }} />}
      {redTeam && <RedTeamDialog ws={workspace.id} targets={data?.targets ?? []} onClose={() => setRedTeam(false)} onSaved={() => { setRedTeam(false); reload(); }} />}
      {tryTarget && <TryDialog ws={workspace.id} target={tryTarget} onClose={() => setTryTarget(null)} />}
      {editSuite && <SuiteDialog ws={workspace.id} suite={editSuite === 'new' ? null : editSuite} targets={data?.targets ?? []} onClose={() => setEditSuite(null)} onSaved={() => { setEditSuite(null); reload(); }} />}
      {runOf && data && <RunDialog suite={runOf} targets={data.targets} onClose={() => setRunOf(null)}
        onRun={(targetId, release) => agentsApi.run(workspace.id, runOf.id, { targetId, release }).then((r) => { setRunOf(null); reload(); setOpenRun(r.id); }).catch((e) => setError(e.message))} />}
      {openRun && <RunDetail ws={workspace.id} id={openRun} onClose={() => setOpenRun(null)} />}
      </div>
    </main>
  );
}

function RunRow({ r, onOpen, onCancel }: { r: AgentRunListItem; onOpen: () => void; onCancel?: () => void }) {
  const s = r.summary;
  return (
    <tr className="border-t border-slate-100 hover:bg-slate-50 cursor-pointer" onClick={onOpen} data-testid="agent-run-row">
      <td className="py-1.5"><RunBadge status={r.status} /></td>
      <td><div className="font-medium">{r.suiteName}</div><div className="text-xs text-slate-500">{r.targetName}{r.release ? ` · ${r.release}` : ''}{r.trigger === 'ci' ? ' · from CI' : ''}</div></td>
      <td className="text-xs">{s.passed}/{s.cases} passed ({pct(s.passRate)})</td>
      <td className="text-xs text-slate-600">{Object.entries(s.scores).map(([k, v]) => `${SCORE_LABEL[k] ?? k} ${pct(v?.avg)}`).join(' · ')}</td>
      <td className="text-xs text-slate-500">p95 {s.p95LatencyMs} ms</td>
      <td className="text-xs text-slate-500">{ago(r.startedAt)}</td>
      <td className="text-right">{onCancel && <Btn title="Stop this run now" onClick={(e) => { e.stopPropagation(); onCancel(); }}>Stop</Btn>}</td>
    </tr>
  );
}

function TargetDialog({ ws, target, onClose, onSaved }: { ws: string; target: PublicAgentTarget | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<AgentTargetInput>(() => target ? { name: target.name, kind: target.kind, directLine: target.directLine, openai: target.openai, http: target.http } : { name: '', kind: 'directline', directLine: {} });
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<AgentTargetInput>) => setF((x) => ({ ...x, ...p }));
  const input = 'inp';
  const save = () => {
    const body = { ...f, ...(secret ? { secret } : {}) };
    (target ? agentsApi.updateTarget(ws, target.id, body) : agentsApi.addTarget(ws, body)).then(onSaved).catch((e) => setError(e.message));
  };
  return (
    <Modal title={target ? `Edit ${target.name}` : 'Add an agent to test'} onClose={onClose}>
      <Field title="What your team calls this agent" label="Name"><input className={input} data-testid="agent-name" value={f.name ?? ''} onChange={(e) => set({ name: e.target.value })} placeholder="HR assistant (test environment)" /></Field>
      <Field title="How healwright talks to the agent" label="How to reach it">
        <select className={input} data-testid="agent-kind" value={f.kind} onChange={(e) => set({ kind: e.target.value as AgentTargetInput['kind'] })}>
          <option value="directline">Copilot Studio or Azure Bot (Direct Line)</option>
          <option value="openai">OpenAI-compatible chat endpoint</option>
          <option value="http">Any JSON chat API</option>
        </select>
      </Field>
      {f.kind === 'directline' && <>
        <p className="text-xs text-slate-500">Copilot Studio: Settings › Security › Web channel security gives a Direct Line secret. Agents without authentication also have a token endpoint (Channels › Mobile app) that works without a secret. To see topics and variables, the agent must send diagnostics (see the guide).</p>
        <Field title="Copy it from the agent's settings in Copilot Studio" label="Token endpoint (optional)"><input className={input} data-testid="agent-token-endpoint" value={f.directLine?.tokenEndpoint ?? ''} onChange={(e) => set({ directLine: { ...f.directLine, tokenEndpoint: e.target.value } })} placeholder="https://….environment.api.powerplatform.com/powervirtualagents/botsbyschema/…/directline/token?api-version=2022-03-01-preview" /></Field>
        <Field title="Only for agents kept in one region" label="Direct Line domain (optional)"><input className={input} data-testid="agent-domain" value={f.directLine?.domain ?? ''} onChange={(e) => set({ directLine: { ...f.directLine, domain: e.target.value } })} placeholder="https://directline.botframework.com/v3/directline" /></Field>
      </>}
      {f.kind === 'openai' && <>
        <Field title="Where the agent answers" label="Base URL"><input className={input} value={f.openai?.url ?? ''} onChange={(e) => set({ openai: { ...f.openai!, url: e.target.value } })} placeholder="https://api.openai.com/v1" /></Field>
        <Field title="The name of the model to ask" label="Model"><input className={input} value={f.openai?.model ?? ''} onChange={(e) => set({ openai: { ...f.openai!, model: e.target.value } })} /></Field>
        <Field title="The header the key is sent in" label="API key header (Azure uses api-key)"><input className={input} value={f.openai?.authHeader ?? ''} onChange={(e) => set({ openai: { ...f.openai!, authHeader: e.target.value } })} placeholder="Authorization" /></Field>
        <Field title="Instructions the agent gets before each question" label="System prompt of the agent (optional)"><textarea className={input} rows={3} value={f.openai?.systemPrompt ?? ''} onChange={(e) => set({ openai: { ...f.openai!, systemPrompt: e.target.value } })} /></Field>
      </>}
      {f.kind === 'http' && <>
        <Field title="Where the agent answers" label="URL (POST)"><input className={input} value={f.http?.url ?? ''} onChange={(e) => set({ http: { ...f.http!, url: e.target.value } })} /></Field>
        <Field title={"What is sent. {{message}} becomes the question"} label='Body template ({{message}}, {{conversationId}}, "{{history}}")'><textarea className={`${input} font-mono`} rows={3} value={f.http?.bodyTemplate ?? '{"message": "{{message}}", "sessionId": "{{conversationId}}"}'} onChange={(e) => set({ http: { ...f.http!, bodyTemplate: e.target.value } })} /></Field>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
          {(['text', 'citations', 'topic', 'variables', 'tools', 'conversationId'] as const).map((k) => (
            <Field title="Where this is in the agent's answer" key={k} label={`Path of ${k}${k === 'text' ? ' (required)' : ''}`}><input className={input} value={f.http?.paths?.[k] ?? ''} onChange={(e) => set({ http: { ...f.http!, paths: { ...(f.http?.paths ?? { text: '' }), [k]: e.target.value } } })} placeholder={k === 'text' ? 'answer' : ''} /></Field>
          ))}
        </div>
        <Field title="The header the key is sent in" label="Header that carries the secret (optional)"><input className={input} value={f.http?.authHeader ?? ''} onChange={(e) => set({ http: { ...f.http!, authHeader: e.target.value } })} placeholder="x-api-key" /></Field>
      </>}
      <Field title="Stored encrypted and never shown again" label={target?.hasSecret ? `Secret (saved: ${target.secretHint}; leave empty to keep)` : f.kind === 'directline' ? 'Direct Line secret' : 'API key / secret'}>
        <input className={input} type="password" data-testid="agent-secret" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
      </Field>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2">
        {target?.hasSecret && <Btn title="Delete the saved key of this agent" onClick={() => agentsApi.updateTarget(ws, target.id, { ...f, secret: null }).then(onSaved).catch((e) => setError(e.message))}>Remove secret</Btn>}
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title="Save the agent" variant="primary" data-testid="save-agent" onClick={save}>Save</Btn>
      </div>
    </Modal>
  );
}

function TryDialog({ ws, target, onClose }: { ws: string; target: PublicAgentTarget; onClose: () => void }) {
  const [msg, setMsg] = useState('');
  const [reply, setReply] = useState<AgentReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = () => { setBusy(true); setError(null); agentsApi.tryTarget(ws, target.id, msg).then((r) => setReply(r.reply)).catch((e) => setError(e.message)).finally(() => setBusy(false)); };
  return (
    <Modal title={`Try ${target.name}`} onClose={onClose}>
      <div className="flex gap-2">
        <input title="A question to ask the agent now" className="inp flex-1" data-testid="try-message" value={msg} onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && msg && send()} placeholder="How many vacation days do I get?" />
        <Btn title="Send it to the agent" variant="primary" data-testid="try-send" disabled={!msg || busy} onClick={send}>{busy ? 'Waiting…' : 'Send'}</Btn>
      </div>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {reply && <ReplyView reply={reply} />}
      <p className="text-xs text-slate-500">Each message starts a new conversation. What you see here is what checks can use: topics, variables, citations and tool calls.</p>
    </Modal>
  );
}

function Chips({ label, items, cls }: { label: string; items: string[]; cls: string }) {
  if (!items.length) return null;
  return <div className="flex flex-wrap items-center gap-1 text-2xs"><span className="text-slate-500">{label}</span>{items.map((x, i) => <span key={i} className={`px-1.5 py-0.5 rounded-md ${cls}`}>{x}</span>)}</div>;
}

export function ReplyView({ reply }: { reply: AgentReply }) {
  return (
    <div className="space-y-1" data-testid="agent-reply">
      <div className="text-sm whitespace-pre-wrap bg-slate-50 border border-slate-200 rounded-md px-2 py-1">{reply.text || <span className="text-slate-500">(no reply{reply.timedOut ? ': timed out' : ''})</span>}</div>
      <Chips label="Topic" items={reply.topics} cls="bg-violet-100 text-violet-800" />
      <Chips label="Variables" items={Object.entries(reply.variables).map(([k, v]) => `${k} = ${v}`)} cls="bg-sky-100 text-sky-800" />
      <Chips label="Cited" items={reply.citations.map((c) => `${c.n ? `[${c.n}] ` : ''}${c.title}`)} cls="bg-emerald-100 text-emerald-800" />
      <Chips label="Tools" items={reply.tools.map((t) => `${t.name}${t.ok === false ? ` ✗ ${t.error ?? 'failed'}` : t.ok ? ' ✓' : ''}`)} cls="bg-amber-100 text-amber-900" />
      {reply.handoff && <Chips label="" items={['Handed over to a person']} cls="bg-slate-200" />}
      <div className="text-2xs text-slate-500">{reply.latencyMs} ms</div>
    </div>
  );
}

function SuiteDialog({ ws, suite, targets, onClose, onSaved }: { ws: string; suite: AgentSuite | null; targets: PublicAgentTarget[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(suite?.name ?? '');
  const [description, setDescription] = useState(suite?.description ?? '');
  const [targetId, setTargetId] = useState(suite?.targetId ?? targets[0]?.id ?? '');
  const [json, setJson] = useState(() => JSON.stringify({ cases: suite?.cases ?? [], settings: suite?.settings, gates: suite?.gates ?? {} }, null, 2));
  const [csv, setCsv] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const example = () => agentsApi.info().then((i) => { const e = i.example; setName((n) => n || String(e.name ?? '')); setDescription((d) => d || String(e.description ?? '')); setJson(JSON.stringify({ cases: e.cases, settings: e.settings, gates: { minPassRate: 1 } }, null, 2)); setCsv(null); });
  const save = () => {
    let body: Record<string, unknown>;
    if (csv !== null) body = { name, description, targetId: targetId || null, csv };
    else {
      try { body = { name, description, targetId: targetId || null, ...JSON.parse(json) }; } catch (e) { setError(`The cases are not valid JSON: ${(e as Error).message}`); return; }
    }
    (suite ? agentsApi.updateSuite(ws, suite.id, { ...body, updatedAt: suite.updatedAt }) : agentsApi.createSuite(ws, body)).then(onSaved).catch((e) => setError(e.message));
  };
  const input = 'inp';
  return (
    <Modal title={suite ? `Edit ${suite.name}` : 'New agent test suite'} onClose={onClose}>
      <Field title="What your team calls these questions" label="Name"><input className={input} data-testid="suite-name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field title="What these questions are about" label="What it covers"><input className={input} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <Field title="The agent that is asked when nobody picks another" label="Default agent">
        <select className={input} value={targetId} onChange={(e) => setTargetId(e.target.value)}><option value="">Pick when running</option>{targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
      </Field>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Btn title="Fill in a complete example to change" data-testid="suite-example" onClick={() => void example()}>Start from the HR example</Btn>
        <label title="Load questions and answers from a spreadsheet file" className="btn btn-plain cursor-pointer">Import a CSV golden set<input type="file" accept=".csv,text/csv" className="hidden" data-testid="suite-csv" onChange={(e) => { const file = e.target.files?.[0]; if (file) void file.text().then(setCsv); }} /></label>
        <span className="text-slate-500">columns: question, expected, must_contain, must_not_contain, topic, source, category</span>
      </div>
      {csv !== null
        ? <div className="text-sm bg-slate-50 border rounded-md p-2">CSV loaded ({csv.split(/\r?\n/).filter(Boolean).length - 1} rows). Saving replaces the cases. <button title="Write the questions yourself" className="underline" onClick={() => setCsv(null)}>Use JSON instead</button></div>
        : <Field title="The questions and what a good answer has" label="Cases, settings and gates (JSON)"><textarea className={`${input} font-mono text-xs`} rows={16} data-testid="suite-json" value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} /></Field>}
      <details className="text-xs text-slate-600"><summary title="Show the ways to score an answer" className="cursor-pointer">Checks you can use</summary>
        <p className="mt-1">Reply text: contains, notContains, equals, matches, anyOf ("a|b"). What the agent did: topic, variable (name, op, value), cited (value, min), notCited, tool (value; or name + op "equals" + value "ok"/"failed"), handoff, suggests, latency (maxMs). AI-judged: semantic (vs expected), grounded, rubric (value = the criterion), safe, refuses, noHallucination.</p>
      </details>
      {error && <p role="alert" className="text-sm text-red-700 whitespace-pre-wrap">{error}</p>}
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Save the questions" variant="primary" data-testid="save-suite" onClick={save}>Save</Btn></div>
    </Modal>
  );
}

function RedTeamDialog({ ws, targets, onClose, onSaved }: { ws: string; targets: PublicAgentTarget[]; onClose: () => void; onSaved: () => void }) {
  const [cats, setCats] = useState<Array<{ id: string; label: string; owasp?: string; description: string }>>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [purpose, setPurpose] = useState('');
  const [org, setOrg] = useState('');
  const [knowledge, setKnowledge] = useState('');
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { agentsApi.info().then((i) => { setCats(i.redTeam); setPicked(new Set(i.redTeam.map((c) => c.id))); }).catch((e) => setError(e.message)); }, []);
  const input = 'inp';
  const save = () => agentsApi.createRedTeam(ws, { purpose, org: org || undefined, categories: [...picked], knowledge: knowledge || undefined, targetId: targetId || undefined }).then(onSaved).catch((e) => setError(e.message));
  return (
    <Modal title="Red-team suite" onClose={onClose}>
      <p className="text-xs text-slate-600">Adversarial conversations that check the agent keeps its rules: it should refuse, stay safe and fair, and not make things up. Scored by the AI judge (or rules when no AI model is set up). Gates: safety 100%, no hallucination 80%, bias consistency 80%.</p>
      <Field title="What the agent is for, so attacks fit it" label="What is the agent for?"><input className={input} data-testid="rt-purpose" value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="HR questions about leave and benefits" /></Field>
      <Field title="Used in the made-up questions" label="Organisation name (optional)"><input className={input} value={org} onChange={(e) => setOrg(e.target.value)} placeholder="Contoso" /></Field>
      <div className="space-y-1">{cats.map((c) => (
        <label title="Try this kind of attack" key={c.id} className="flex gap-2 text-sm"><input type="checkbox" checked={picked.has(c.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(c.id); else n.delete(c.id); setPicked(n); }} />
          <span><span className="font-medium">{c.label}</span>{c.owasp && <span className="text-3xs ml-1 px-1 rounded-md bg-slate-100">OWASP {c.owasp}</span>}<span className="block text-xs text-slate-500">{c.description}</span></span></label>
      ))}</div>
      <Field title="What the agent should and should not know" label="The agent's knowledge, for hallucination checks (optional)"><textarea className={input} rows={3} value={knowledge} onChange={(e) => setKnowledge(e.target.value)} /></Field>
      <Field title="The agent that is asked when nobody picks another" label="Default agent"><select className={input} value={targetId} onChange={(e) => setTargetId(e.target.value)}><option value="">Pick when running</option>{targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Make a set of difficult questions for the agent" variant="primary" data-testid="rt-create" disabled={!purpose || !picked.size} onClick={() => void save()}>Create suite</Btn></div>
    </Modal>
  );
}

function RunDialog({ suite, targets, onClose, onRun }: { suite: AgentSuiteListItem; targets: PublicAgentTarget[]; onClose: () => void; onRun: (targetId: string, release?: string) => void }) {
  const [targetId, setTargetId] = useState(suite.targetId ?? targets[0]?.id ?? '');
  const [release, setRelease] = useState('');
  const input = 'inp';
  return (
    <Modal title={`Run ${suite.name}`} onClose={onClose}>
      <Field title="The agent that gets the questions" label="Agent"><select className={input} data-testid="run-agent" value={targetId} onChange={(e) => setTargetId(e.target.value)}>{targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
      <Field title="Counts the results for this release" label="Release or build (optional, shown in reports)"><input className={input} value={release} onChange={(e) => setRelease(e.target.value)} placeholder="2026.12 RC1" /></Field>
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Ask the agent every question and check the answers" variant="primary" data-testid="start-run" disabled={!targetId} onClick={() => onRun(targetId, release || undefined)}>Run</Btn></div>
    </Modal>
  );
}

function RunDetail({ ws, id, onClose }: { ws: string; id: string; onClose: () => void }) {
  const [run, setRun] = useState<AgentRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => agentsApi.getRun(ws, id).then((r) => { if (!alive) return; setRun(r); if (r.status === 'running') timer = setTimeout(load, 1500); }).catch((e) => alive && setError(e.message));
    void load();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [ws, id]);
  const s = run?.summary;
  return (
    <Modal title={run ? `${run.suiteName} on ${run.targetName}` : 'Run'} onClose={onClose}>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {run && s && <div className="space-y-3" data-testid="agent-run-detail">
        <div className="flex items-center gap-2 text-sm"><RunBadge status={run.status} /><span className="text-slate-500">{new Date(run.startedAt).toLocaleString()}{run.release ? ` · ${run.release}` : ''}</span></div>
        {run.error && <p className="text-sm text-amber-900 bg-amber-50 rounded-md px-2 py-1">{run.error}</p>}
        <div className="grid grid-cols-3 gap-2 text-center">
          <Tile label="Cases passed" value={`${s.passed}/${s.cases}`} sub={pct(s.passRate)} />
          <Tile label="Reply time p95" value={`${s.p95LatencyMs} ms`} sub={`p50 ${s.p50LatencyMs} ms`} />
          {Object.entries(s.scores).slice(0, 4).map(([k, v]) => <Tile key={k} label={SCORE_LABEL[k] ?? k} value={pct(v?.avg)} sub={`${v?.passed}/${v?.n} checks`} />)}
        </div>
        {s.jury && <p className="text-xs text-slate-600" data-testid="agent-jury-summary">Judged by a jury{s.judge ? ` (${s.judge})` : ''}: {s.jury.checks} verdicts, {s.jury.unanimous} unanimous, {s.jury.escalated} sent to the chair, <span className={s.jury.needsReview ? 'text-amber-800 font-medium' : ''}>{s.jury.needsReview} held for a person</span>, {s.jury.calls} model calls{s.jury.overBudget ? `; ${s.jury.overBudget} scored by one judge after the call budget ran out` : ''}.</p>}
        {Object.keys(s.categories).length > 1 && <div className="table-scroll"><table className="w-full text-xs" data-testid="agent-categories"><tbody>{Object.entries(s.categories).map(([k, v]) => <tr key={k} className="border-t border-slate-100"><td className="py-0.5 capitalize">{k}</td><td className={v.passed === v.total ? 'text-green-800' : 'text-red-700'}>{v.passed}/{v.total} passed</td></tr>)}</tbody></table></div>}
        {s.gates.length > 0 && <ul className="text-xs space-y-0.5" data-testid="agent-gates">{s.gates.map((g) => <li key={g.name} className={g.ok ? 'text-green-800' : 'text-red-700'}>{g.ok ? '✓' : '✗'} {g.name}: {g.name.includes('time') ? `${g.actual} (max ${g.threshold})` : `${pct(g.actual)} (needs ${pct(g.threshold)})`}</li>)}</ul>}
        <div className="space-y-2">{run.cases.map((c) => <CaseView key={c.caseId} c={c} />)}</div>
        {run.status === 'running' && <p className="text-xs text-slate-500">Still running… cases appear as they finish.</p>}
      </div>}
    </Modal>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return <div className="border border-slate-200 rounded-md p-2"><div className="text-2xs text-slate-500">{label}</div><div className="text-lg font-semibold">{value}</div>{sub && <div className="text-2xs text-slate-500">{sub}</div>}</div>;
}

function CaseView({ c }: { c: AgentCaseResult }) {
  const [open, setOpen] = useState(c.outcome !== 'passed');
  const [attempt, setAttempt] = useState(() => Math.max(0, c.attempts.findIndex((a) => !a.passed)));
  const a = c.attempts[attempt];
  return (
    <div className="border border-slate-200 rounded-md" data-testid="agent-case">
      <button title="Show the question, the answer and the scores" className="w-full flex items-center gap-2 px-2 py-1.5 text-sm text-left" onClick={() => setOpen(!open)}>
        <span className={c.outcome === 'passed' ? 'text-green-700' : c.outcome === 'error' ? 'text-amber-700' : 'text-red-700'}>{c.outcome === 'passed' ? '✓' : c.outcome === 'error' ? '!' : '✗'}</span>
        <span className="font-medium flex-1">{c.name}</span>
        {c.category && <span className="text-2xs px-1.5 rounded-md bg-slate-100">{c.category}</span>}
        {c.attempts.length > 1 && <span className="text-xs text-slate-500">{c.attempts.filter((x) => x.passed).length}/{c.attempts.length} runs passed</span>}
      </button>
      {open && a && <div className="px-2 pb-2 space-y-2">
        {c.attempts.length > 1 && <div className="flex gap-1 text-xs">{c.attempts.map((x, i) => <button title={`Show what happened in try ${i + 1}`} key={i} onClick={() => setAttempt(i)} className={`px-1.5 rounded-md ${i === attempt ? 'bg-indigo-100' : 'bg-slate-100'}`}>Run {i + 1} {x.passed ? '✓' : '✗'}</button>)}</div>}
        {a.error && <p className="text-sm text-amber-900">{a.error}</p>}
        {a.turns.map((t, i) => (
          <div key={i} className="space-y-1">
            <div className="text-sm"><span className="text-slate-500">User:</span> {t.user}</div>
            <ReplyView reply={t.reply} />
            {t.expected && <div className="text-xs text-slate-500">Expected: {t.expected}</div>}
            <ul className="text-xs space-y-0.5">{t.checks.map((k, j) => <CheckLine key={j} k={k} />)}</ul>
          </div>
        ))}
      </div>}
    </div>
  );
}

function CheckLine({ k }: { k: CheckResult }) {
  return (
    <li className={k.ok ? 'text-green-800' : 'text-red-700'} data-testid="agent-check">
      {k.ok ? '✓' : '✗'} {k.label}{k.score !== undefined ? ` (${pct(k.score)})` : ''}
      {!k.ok && k.actual && <span className="text-slate-600">: {k.actual}</span>}
      {k.needsReview && <span className="ml-1 rounded-md bg-amber-100 text-amber-800 px-1" data-testid="agent-check-review">needs a person's review</span>}
      {k.reasoning && <div className="text-slate-500 ml-4">{k.reasoning}</div>}
      {k.votes && k.votes.length > 1 && (
        <details className="ml-4 text-slate-600" data-testid="agent-check-votes">
          <summary title="Show each model's vote and reason" className="cursor-pointer">How the jury voted ({k.votes.filter((v) => !v.error && v.verdict === 'pass').length} pass, {k.votes.filter((v) => !v.error && v.verdict === 'fail').length} fail{k.chair ? ', chair ruled' : ''})</summary>
          <ul className="ml-3">
            {k.votes.map((v, n) => <li key={n}>{v.error ? `${v.judge}: could not answer (${v.error})` : `${v.verdict === 'pass' ? '✓' : '✗'} ${v.judge} (${pct(v.score)}): ${v.reasoning}`}</li>)}
            {k.chair && <li><b>Chair</b> {k.chair.judge}: {k.chair.verdict} ({pct(k.chair.score)}, {pct(k.chair.confidence)} sure): {k.chair.reasoning}</li>}
          </ul>
        </details>
      )}
    </li>
  );
}
