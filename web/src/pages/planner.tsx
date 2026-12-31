import { Icon, type IconName } from '../icons';
import { useEffect, useMemo, useState } from 'react';
import { CASE_TYPE_INFO, CASE_TYPES, DOC_KINDS, PRIORITIES } from '@planner/types';
import {
  plannerApi,
  api, type WriterJob, type CaseType, type DocKind, type DomainPack, type Limit, type PlanCase, type PlannerOverview, type PlanWithCoverage, type Requirement, type SourceDocSummary, type Workspace,
} from '../api';
import { Btn, Field, Modal } from '../panels';
import { MenuButton, MenuItem, PageHeader } from '../nav';
import { ago } from './tests';
import { McpPlannerCard } from '../mcp';
import { useFeatures } from '../features';

/**
 * QA planner: add the documents a tester would read (requirements, developer
 * notes, policies), choose the kind of system it is, and get a risk-based test
 * plan with sanity, smoke, end-to-end, functional, regression, boundary,
 * negative, security and compliance cases. Cases become healwright tests.
 */
type Tab = 'plans' | 'docs' | 'knowledge';

const TYPE_STYLE: Record<CaseType, string> = {
  sanity: 'bg-sky-100 text-sky-800', smoke: 'bg-orange-100 text-orange-800', e2e: 'bg-violet-100 text-violet-800', functional: 'bg-slate-100 text-slate-700',
  regression: 'bg-amber-100 text-amber-800', boundary: 'bg-teal-100 text-teal-800', negative: 'bg-rose-100 text-rose-800', security: 'bg-red-100 text-red-800', compliance: 'bg-emerald-100 text-emerald-800',
};
const PRIO_STYLE: Record<string, string> = { P0: 'bg-red-600 text-white', P1: 'bg-orange-500 text-white', P2: 'bg-slate-500 text-white', P3: 'bg-slate-300 text-slate-700' };
const RISK_STYLE: Record<string, string> = { high: 'bg-red-100 text-red-800', medium: 'bg-amber-100 text-amber-800', low: 'bg-emerald-100 text-emerald-800' };
const ORIGIN_ICON: Record<string, IconName> = { pdf: 'pdf', text: 'text', confluence: 'wiki', mcp: 'mcp' };

export function TypeBadge({ type }: { type: CaseType }) {
  return <span className={`text-3xs font-semibold px-1.5 py-0.5 rounded-md whitespace-nowrap ${TYPE_STYLE[type]}`} title={CASE_TYPE_INFO[type].blurb}>{CASE_TYPE_INFO[type].label}</span>;
}
const Prio = ({ p }: { p: string }) => <span className={`text-3xs font-bold px-1.5 py-0.5 rounded-md ${PRIO_STYLE[p]}`}>{p}</span>;

export function PlannerPage({ workspace, canEdit, onOpenTest, onTestsChanged, onError }: {
  workspace: Workspace; canEdit: boolean;
  onOpenTest: (id: string) => void;
  onTestsChanged: () => void;
  onError: (msg: string) => void;
}) {
  const [data, setData] = useState<PlannerOverview | null>(null);
  const [tab, setTab] = useState<Tab>('plans');
  const [planId, setPlanId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = () => plannerApi.overview(workspace.id).then((d) => { setData(d); return d; }).catch((e) => { onError(e.message); return null; });
  useEffect(() => {
    setData(null); setPlanId(null); setCreating(false);
    void load().then((d) => { if (d) { setTab(d.docs.length || d.plans.length ? 'plans' : 'docs'); setPlanId(d.plans[0]?.id ?? null); } });
  }, [workspace.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data) return <div className="flex-1 p-6 text-sm text-slate-500" data-testid="planner-page">Loading…</div>;
  const tabs: Array<[Tab, string, number]> = [['plans', 'Test plans', data.plans.length], ['docs', 'Documents', data.docs.length], ['knowledge', 'Knowledge packs', data.domains.length]];
  return (
    <div className="page" data-testid="planner-page">
      <div className="page-body">
        <PageHeader page="planner">
          <span data-testid="planner-ai" className={`text-xs px-2 py-1 rounded-md border ${data.ai.enabled ? 'bg-violet-50 border-violet-200 text-violet-800' : 'bg-slate-100 border-slate-200 text-slate-600'}`}
            title={data.ai.enabled ? 'Plans are written by the AI from your documents' : 'Choose an AI model on the AI model page to have the AI write plans. Without it you get a rule-based draft.'}>
            {data.ai.enabled ? `AI planner: ${data.ai.model}` : 'AI off: rule-based drafts'}
          </span>
          {canEdit && <Btn title="Turn your documents into a list of test cases" variant="primary" data-testid="new-plan" onClick={() => { setTab('plans'); setCreating(true); }}>+ New test plan</Btn>}
        </PageHeader>
        <div role="tablist" className="tabs">
          {tabs.map(([t, label, n]) => (
            <button title={{ plans: 'Your test plans and their cases', docs: 'What the planner reads: requirements, notes, web pages', knowledge: 'What healwright knows about kinds of systems, such as online shops' }[t]} key={t} role="tab" aria-selected={tab === t} data-testid={`planner-tab-${t}`} onClick={() => setTab(t)}
              className="tab">
              {label} <span className="text-3xs text-slate-500">{n}</span>
            </button>
          ))}
        </div>
        {tab === 'docs' && <DocsTab ws={workspace.id} data={data} canEdit={canEdit} reload={load} onError={onError} onPlan={() => { setTab('plans'); setCreating(true); }} />}
        {tab === 'knowledge' && <KnowledgeTab ws={workspace.id} packs={data.domains} canEdit={canEdit} reload={load} onError={onError} />}
        {tab === 'plans' && (creating
          ? <NewPlanForm ws={workspace.id} data={data} onCancel={() => setCreating(false)} onError={onError}
              onCreated={(p) => { setCreating(false); setPlanId(p.id); void load(); }} />
          : <PlansTab ws={workspace.id} data={data} planId={planId} setPlanId={setPlanId} canEdit={canEdit} reload={load}
              onNew={() => setCreating(true)} onAddDocs={() => setTab('docs')} onOpenTest={onOpenTest} onTestsChanged={onTestsChanged} onError={onError} />)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
function readAsBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsDataURL(f);
  });
}

function DocsTab({ ws, data, canEdit, reload, onError, onPlan }: { ws: string; data: PlannerOverview; canEdit: boolean; reload: () => Promise<unknown>; onError: (m: string) => void; onPlan: () => void }) {
  const features = useFeatures();
  const [mode, setMode] = useState<'file' | 'confluence' | 'paste'>('file');
  const [kind, setKind] = useState<DocKind>('requirements');
  const [busy, setBusy] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [cf, setCf] = useState({ url: '', email: '', token: '' });
  const [open, setOpen] = useState<string | null>(null);
  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try { await fn(); await reload(); } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  };
  const upload = (files: FileList | null) => {
    if (!files?.length) return;
    void run('Reading…', async () => {
      for (const f of Array.from(files)) {
        if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') await plannerApi.addPdf(ws, f.name, kind, await readAsBase64(f));
        else await plannerApi.addText(ws, f.name.replace(/\.(txt|md|markdown|html?)$/i, ''), kind, await f.text(), f.name);
      }
    });
  };
  return (
    <div className="space-y-3">
      {canEdit && features('mcp') && <McpPlannerCard workspaceId={ws} canEdit={canEdit} aiEnabled={data.ai.enabled} onAdded={() => void reload()} />}
      {canEdit && (
        <div className="card p-4 space-y-3" data-testid="add-doc">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium mr-2">Add a document</span>
            {([['file', 'Upload PDF or text file'], ['confluence', 'Confluence page'], ['paste', 'Paste text']] as const).map(([m, l]) => (
              <button title={{ file: 'Read a file from your computer', confluence: 'Read a page from your Confluence', paste: 'Type or paste the text yourself' }[m]} key={m} onClick={() => setMode(m)} aria-pressed={mode === m} data-testid={`doc-mode-${m}`}
                className={`text-xs px-2 py-1 rounded-md border ${mode === m ? 'bg-indigo-50 border-indigo-300 text-indigo-800' : 'bg-white border-slate-300'}`}>{l}</button>
            ))}
            <label title="Tells the planner how to read the document" className="ml-auto flex max-w-full flex-wrap items-center gap-1 text-xs text-slate-600">What is it?
              <select className="inp !w-auto" aria-label="Document type" value={kind} onChange={(e) => setKind(e.target.value as DocKind)}>
                {Object.entries(DOC_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </label>
          </div>
          {mode === 'file' && (
            <label title="Choose one or more files to read" className="block border-2 border-dashed border-slate-300 rounded-lg p-5 text-center text-sm text-slate-600 hover:bg-slate-50 cursor-pointer"
              onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); upload(e.dataTransfer.files); }}>
              <input type="file" className="hidden" multiple accept=".pdf,.txt,.md,.markdown,.html,.htm,application/pdf,text/plain,text/markdown" data-testid="doc-file" onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
              Drop PDFs, Markdown or text files here, or <span className="text-indigo-700 underline">choose files</span>
              <span className="block text-xs text-slate-500 mt-1">Requirements (BRD, PRD, user stories), developer implementation notes, policies. PDFs up to 10 MB with a text layer.</span>
            </label>
          )}
          {mode === 'confluence' && (
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
              <Field title="Copy it from the address bar in Confluence" label="Page URL"><input className="inp" data-testid="cf-url" placeholder="https://your-site.atlassian.net/wiki/spaces/ENG/pages/123456/Checkout+spec" value={cf.url} onChange={(e) => setCf({ ...cf, url: e.target.value })} /></Field>
              <Field title="The Atlassian account the token belongs to" label="Atlassian email (Cloud; leave empty for a Data Center personal token)"><input className="inp" data-testid="cf-email" value={cf.email} onChange={(e) => setCf({ ...cf, email: e.target.value })} /></Field>
              <Field title="Made in your Atlassian account settings" label="API token / personal access token (used once, not stored)"><input className="inp" type="password" data-testid="cf-token" value={cf.token} onChange={(e) => setCf({ ...cf, token: e.target.value })} /></Field>
              <div className="flex items-end"><Btn title="Read this page and add it to the documents" variant="primary" data-testid="cf-import" disabled={!cf.url || !!busy || !data.confluence}
                onClick={() => void run('Importing…', async () => { await plannerApi.addConfluence(ws, { url: cf.url, email: cf.email || undefined, token: cf.token || undefined, kind }); setCf({ url: '', email: cf.email, token: '' }); })}>Import page</Btn>
                {!data.confluence && <span className="text-xs text-slate-500 ml-2">Confluence import is off on this server.</span>}</div>
            </div>
          )}
          {mode === 'paste' && (
            <div className="space-y-2">
              <input title="What this document is called in the list" className="inp" placeholder="Title, e.g. Checkout v3 user stories" aria-label="Document title" data-testid="paste-title" value={title} onChange={(e) => setTitle(e.target.value)} />
              <textarea title="The text the planner reads" className="inp h-36 font-mono text-xs" placeholder="Paste requirements, acceptance criteria, release notes or a developer's design notes…" aria-label="Document text" data-testid="paste-text" value={text} onChange={(e) => setText(e.target.value)} />
              <Btn title="Add this text to the documents" variant="primary" data-testid="paste-add" disabled={!title.trim() || !text.trim() || !!busy}
                onClick={() => void run('Saving…', async () => { await plannerApi.addText(ws, title, kind, text); setTitle(''); setText(''); })}>Add document</Btn>
            </div>
          )}
          {busy && <div className="text-xs text-indigo-700" role="status">{busy}</div>}
        </div>
      )}
      {data.docs.length === 0 ? (
        <div className="empty" data-testid="docs-empty">
          <div className="empty-icon"><Icon name="wiki" size={20} /></div>
          <p className="font-medium">Start with the documents a tester would read</p>
          <p className="text-sm text-slate-500 max-w-xl mx-auto">The planner finds every testable statement (“must”, “shall”, acceptance criteria), every limit worth testing at its edges, and wording too vague to test. Then it writes the plan like a QA lead would.</p>
        </div>
      ) : (
        <div className="card divide-y divide-slate-100" data-testid="docs-list">
          {data.docs.map((d) => (
            <div key={d.id} data-testid="doc-row">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span aria-hidden><Icon name={ORIGIN_ICON[d.origin] ?? 'text'} /></span>
                <button title="Show what was found in this document" className="flex-1 basis-52 min-w-0 text-left" onClick={() => setOpen(open === d.id ? null : d.id)} aria-expanded={open === d.id}>
                  <span className="font-medium text-sm">{d.title}</span>
                  <span className="block text-xs text-slate-500 truncate">{d.preview.replace(/\n+/g, ' · ')}</span>
                </button>
                <span className="text-3xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 whitespace-nowrap">{DOC_KINDS[d.kind].split(' (')[0]}</span>
                <span className="text-xs text-slate-500 whitespace-nowrap" title="Testable statements and limits found">{d.requirementCount} req · {d.limitCount} limits</span>
                <span className="text-xs text-slate-500 w-20 text-right">{ago(d.createdAt)}</span>
                {canEdit && <button title="Remove this document" className="text-xs text-slate-500 hover:text-red-700" aria-label={`Delete ${d.title}`} onClick={() => { if (confirm(`Delete "${d.title}"?`)) void run('Deleting…', () => plannerApi.deleteDoc(ws, d.id)); }}><Icon name="close" /></button>}
              </div>
              {open === d.id && <DocDetail ws={ws} doc={d} />}
            </div>
          ))}
        </div>
      )}
      {data.docs.length > 0 && canEdit && <div className="text-right"><Btn title="Start a plan with every document here" variant="primary" onClick={onPlan}>Write a test plan from these →</Btn></div>}
    </div>
  );
}

function DocDetail({ ws, doc }: { ws: string; doc: SourceDocSummary }) {
  const [d, setD] = useState<{ requirements: Requirement[]; limits: Limit[]; text: string } | null>(null);
  useEffect(() => { void plannerApi.doc(ws, doc.id).then(setD).catch(() => {}); }, [ws, doc.id]);
  if (!d) return <div className="px-10 pb-3 text-xs text-slate-500">Reading…</div>;
  return (
    <div className="px-3 @xl:px-10 pb-3 grid grid-cols-1 @md:grid-cols-2 gap-4 text-xs" data-testid="doc-detail">
      <div>
        <div className="font-semibold text-slate-700 mb-1">Testable statements ({d.requirements.length})</div>
        <ul className="space-y-1 max-h-64 overflow-auto">
          {d.requirements.map((r) => <li key={r.id}><span className="text-slate-500 mr-1">{r.id.replace(/^D-/, '')}</span>{r.text}{r.vague && <span className="ml-1 text-amber-700" title="Too vague to test as written"><Icon name="warn" /> {r.vague}</span>}</li>)}
          {!d.requirements.length && <li className="text-slate-500">None found. Requirements are sentences with “must”, “shall”, “should”, acceptance criteria (Given/When/Then) or ids like REQ-12.</li>}
        </ul>
      </div>
      <div>
        <div className="font-semibold text-slate-700 mb-1">Limits for boundary tests ({d.limits.length})</div>
        <ul className="space-y-1 max-h-64 overflow-auto">
          {d.limits.map((l, i) => <li key={i}><b>{l.field}</b>: {l.min !== undefined && `${l.minInclusive ? '≥' : '>'} ${l.min}`}{l.min !== undefined && l.max !== undefined && ' and '}{l.max !== undefined && `${l.maxInclusive ? '≤' : '<'} ${l.max}`} {l.unit}</li>)}
          {!d.limits.length && <li className="text-slate-500">No numeric limits found.</li>}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Knowledge packs
// ---------------------------------------------------------------------------
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

function KnowledgeTab({ ws, packs, canEdit, reload, onError }: { ws: string; packs: DomainPack[]; canEdit: boolean; reload: () => Promise<unknown>; onError: (m: string) => void }) {
  const [open, setOpen] = useState<DomainPack | null>(null);
  const [editing, setEditing] = useState<Partial<DomainPack> | null>(null);
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600">What an experienced tester already knows about each kind of system: its workflows, rules, regulations, typical risks and the cases every such system needs. Picked packs are added to the plan, so the standard checks are not forgotten when the spec is silent.</p>
      <div className="grid grid-cols-1 @md:grid-cols-2 @xl:grid-cols-3 gap-3" data-testid="packs">
        {packs.map((p) => (
          <button title="See what healwright knows about this kind of system" key={p.id} data-testid="pack-card" onClick={() => setOpen(p)} className="text-left card p-4 hover:border-indigo-300 space-y-1">
            <div className="flex items-center gap-2"><span className="text-xl" aria-hidden>{p.icon}</span><span className="font-medium text-sm">{p.name}</span>{!p.builtIn && <span className="ml-auto text-3xs px-1.5 rounded-md bg-indigo-100 text-indigo-800">custom</span>}</div>
            <p className="text-xs text-slate-500 line-clamp-2">{p.summary}</p>
            <p className="text-3xs text-slate-500">{p.workflows.length} workflows · {p.rules.length} rules · {p.risks.length} risks · {p.cases.length} standard cases</p>
          </button>
        ))}
        {canEdit && <button title="Describe your own system so that plans fit it" data-testid="new-pack" onClick={() => setEditing({ icon: '📘', name: '', summary: '' })} className="border-2 border-dashed border-slate-300 rounded-lg p-3 text-sm text-slate-600 hover:bg-white">+ Your own system<br /><span className="text-xs text-slate-500">e.g. your claims, booking or MES system</span></button>}
      </div>
      {open && (
        <Modal title={`${open.icon} ${open.name}`} onClose={() => setOpen(null)}>
          <p className="text-sm text-slate-600">{open.summary}</p>
          <div className="grid grid-cols-1 @md:grid-cols-2 gap-3 text-xs">
            {([['Workflows', open.workflows], ['Business rules', open.rules], ['Regulations and standards', open.regulations], ['Limits to probe', open.boundaries], ['Entities', open.entities]] as const).map(([h, xs]) => xs.length > 0 && (
              <div key={h}><div className="font-semibold text-slate-700">{h}</div><ul className="list-disc pl-4">{xs.map((x) => <li key={x}>{x}</li>)}</ul></div>
            ))}
          </div>
          <div className="text-xs"><div className="font-semibold text-slate-700">Typical risks</div>
            <div className="table-scroll"><table className="w-full"><tbody>{open.risks.map((r) => <tr key={r.area + r.description} className="border-t border-slate-100"><td className="py-1 pr-2 font-medium">{r.area}</td><td className="pr-2">{r.description}</td><td className="whitespace-nowrap text-slate-500">L{r.likelihood} × I{r.impact}</td></tr>)}</tbody></table></div>
          </div>
          <div className="text-xs"><div className="font-semibold text-slate-700">Standard cases</div>
            <ul className="space-y-0.5">{open.cases.map((c) => <li key={c.title} className="flex gap-2 items-center"><TypeBadge type={c.type} />{c.title}</li>)}</ul>
          </div>
          <div className="flex justify-end gap-2">
            {canEdit && !open.builtIn && <Btn title="Remove this knowledge pack" variant="remove" onClick={() => void plannerApi.deletePack(ws, open.id).then(reload).then(() => setOpen(null)).catch((e) => onError(e.message))}>Delete</Btn>}
            {canEdit && <Btn title={open.builtIn ? 'Make your own version of it' : 'Change this knowledge pack'} onClick={() => { setEditing(open.builtIn ? { ...open, id: undefined, name: `${open.name} (our version)`, builtIn: false } : open); setOpen(null); }}>{open.builtIn ? 'Copy and adapt' : 'Edit'}</Btn>}
            <Btn onClick={() => setOpen(null)}>Close</Btn>
          </div>
        </Modal>
      )}
      {editing && <PackEditor ws={ws} pack={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} onError={onError} />}
    </div>
  );
}

function PackEditor({ ws, pack, onClose, onSaved, onError }: { ws: string; pack: Partial<DomainPack>; onClose: () => void; onSaved: () => void; onError: (m: string) => void }) {
  const [f, setF] = useState({
    name: pack.name ?? '', icon: pack.icon ?? '📘', summary: pack.summary ?? '',
    workflows: (pack.workflows ?? []).join('\n'), rules: (pack.rules ?? []).join('\n'), regulations: (pack.regulations ?? []).join('\n'),
    boundaries: (pack.boundaries ?? []).join('\n'), keywords: (pack.keywords ?? []).join(', '),
    risks: (pack.risks ?? []).map((r) => `${r.area} | ${r.description} | ${r.likelihood} | ${r.impact}`).join('\n'),
    cases: (pack.cases ?? []).map((c) => `${c.type} | ${c.title}`).join('\n'),
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = () => {
    const body: Partial<DomainPack> = {
      name: f.name, icon: f.icon, summary: f.summary, workflows: lines(f.workflows), rules: lines(f.rules), regulations: lines(f.regulations), boundaries: lines(f.boundaries),
      keywords: f.keywords.split(',').map((k) => k.trim()).filter(Boolean),
      risks: lines(f.risks).map((l) => { const [area, description, li, im] = l.split('|').map((x) => x.trim()); return { area, description: description || area, likelihood: Number(li) || 3, impact: Number(im) || 3 }; }),
      cases: lines(f.cases).map((l) => { const [t, ...rest] = l.split('|').map((x) => x.trim()); const type = (CASE_TYPES as readonly string[]).includes(t) ? t as CaseType : 'functional'; return { type, title: rest.join(' | ') || t }; }),
    };
    plannerApi.savePack(ws, body, pack.id && !pack.builtIn ? pack.id : undefined).then(onSaved).catch((e) => onError(e.message));
  };
  return (
    <Modal title={pack.id && !pack.builtIn ? `Edit ${pack.name}` : 'New knowledge pack'} onClose={onClose}>
      <div className="grid grid-cols-[4rem_1fr] gap-2">
        <Field title="One small picture shown next to the name" label="Icon"><input className="inp" value={f.icon} onChange={set('icon')} /></Field>
        <Field title="The kind of system this describes" label="Name"><input className="inp" data-testid="pack-name" value={f.name} onChange={set('name')} placeholder="e.g. Insurance claims" /></Field>
      </div>
      <Field title="One sentence for the list" label="Summary"><input className="inp" value={f.summary} onChange={set('summary')} /></Field>
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
        <Field title="What people do with the system, one per line" label="Workflows (one per line)"><textarea className="inp h-20" data-testid="pack-workflows" value={f.workflows} onChange={set('workflows')} /></Field>
        <Field title="What must always be true, one per line" label="Business rules (one per line)"><textarea className="inp h-20" value={f.rules} onChange={set('rules')} /></Field>
        <Field title="Laws and standards it has to follow, one per line" label="Regulations / standards"><textarea className="inp h-16" value={f.regulations} onChange={set('regulations')} /></Field>
        <Field title="Limits worth testing, one per line" label="Limits to probe"><textarea className="inp h-16" value={f.boundaries} onChange={set('boundaries')} /></Field>
      </div>
      <Field title="What could go wrong, one per line" label="Risks: area | description | likelihood 1-5 | impact 1-5"><textarea className="inp h-16 font-mono text-xs" data-testid="pack-risks" value={f.risks} onChange={set('risks')} /></Field>
      <Field title="Cases every plan should have, one per line" label={`Standard cases: type | title (types: ${CASE_TYPES.join(', ')})`}><textarea className="inp h-16 font-mono text-xs" data-testid="pack-cases" value={f.cases} onChange={set('cases')} /></Field>
      <Field title="Words in a document that point to this kind of system" label="Keywords that identify documents about this system (comma separated)"><input className="inp" value={f.keywords} onChange={set('keywords')} /></Field>
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Use it in the next plans" variant="primary" data-testid="pack-save" disabled={!f.name.trim()} onClick={save}>Save pack</Btn></div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// New plan
// ---------------------------------------------------------------------------
function NewPlanForm({ ws, data, onCancel, onCreated, onError }: { ws: string; data: PlannerOverview; onCancel: () => void; onCreated: (p: PlanWithCoverage) => void; onError: (m: string) => void }) {
  const [docIds, setDocIds] = useState<string[]>(data.docs.map((d) => d.id));
  const [domainIds, setDomainIds] = useState<string[]>([]);
  const [suggested, setSuggested] = useState<string[]>([]);
  const [types, setTypes] = useState<CaseType[]>([...CASE_TYPES]);
  const [f, setF] = useState({ name: '', focus: '', release: '', appUrl: '', maxCases: 60 });
  const [useAi, setUseAi] = useState(data.ai.enabled);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!docIds.length) { setSuggested([]); return; }
    plannerApi.suggest(ws, docIds).then((s) => {
      const ids = s.map((x) => x.id);
      setSuggested(ids);
      setDomainIds((cur) => (cur.length ? cur : [...ids.slice(0, 2), 'web-baseline']));
    }).catch(() => {});
  }, [ws, docIds.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
  const go = async () => {
    setBusy(true);
    try { onCreated(await plannerApi.generate(ws, { ...f, maxCases: Number(f.maxCases) || 60, docIds, domainIds, types, useAi })); }
    catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="card p-4 space-y-4" data-testid="new-plan-form">
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
        <Field title="What your team sees in the list of plans" label="Plan name"><input className="inp" data-testid="plan-name" placeholder="e.g. Release 4.2 test plan" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field title="The version this plan is for" label="Release / sprint (optional)"><input className="inp" value={f.release} onChange={(e) => setF({ ...f, release: e.target.value })} /></Field>
        <Field title="What to test more than the rest" label="What is this round of testing about? (focus)"><input className="inp" data-testid="plan-focus" placeholder="e.g. Split shipments and partial refunds" value={f.focus} onChange={(e) => setF({ ...f, focus: e.target.value })} /></Field>
        <Field title="Where the draft tests will run" label="App URL (new tests start here)"><input className="inp" data-testid="plan-url" placeholder="https://staging.example.com" value={f.appUrl} onChange={(e) => setF({ ...f, appUrl: e.target.value })} /></Field>
      </div>
      <section>
        <h3 className="text-sm font-medium mb-1">1. Documents to read</h3>
        {data.docs.length === 0 && <p className="text-xs text-slate-500">No documents yet. You can still plan from the focus and knowledge packs, but plans are much better with the requirements.</p>}
        <div className="flex flex-wrap gap-2">{data.docs.map((d) => (
          <label title="Use this document for the plan" key={d.id} className={`chip ${docIds.includes(d.id) ? 'chip-on' : ''}`}>
            <input type="checkbox" checked={docIds.includes(d.id)} onChange={() => setDocIds(toggle(docIds, d.id))} /><Icon name={ORIGIN_ICON[d.origin] ?? 'text'} /> {d.title}
          </label>))}</div>
      </section>
      <section>
        <h3 className="text-sm font-medium mb-1">2. What kind of system is it? <span className="text-xs text-slate-500 font-normal">(✦ suggested from your documents)</span></h3>
        <div className="flex flex-wrap gap-2" data-testid="plan-packs">{data.domains.map((p) => (
          <label title="Add what healwright knows about this kind of system" key={p.id} className={`chip ${domainIds.includes(p.id) ? 'chip-on' : ''}`}>
            <input type="checkbox" checked={domainIds.includes(p.id)} onChange={() => setDomainIds(toggle(domainIds, p.id))} />{p.icon} {p.name}{suggested.includes(p.id) && <span className="ml-1 text-indigo-600" title="Suggested from your documents">✦</span>}
          </label>))}</div>
      </section>
      <section>
        <h3 className="text-sm font-medium mb-1">3. Which tests?</h3>
        <div className="flex flex-wrap gap-2">{CASE_TYPES.map((t) => (
          <label key={t} title={CASE_TYPE_INFO[t].blurb} className={`chip ${types.includes(t) ? 'chip-on' : ''}`}>
            <input type="checkbox" checked={types.includes(t)} onChange={() => setTypes(toggle(types, t))} />{CASE_TYPE_INFO[t].label}
          </label>))}
          <label title="The most important cases are kept" className="text-xs text-slate-600 flex items-center gap-1 ml-2">Up to <input type="number" min={5} max={200} className="inp !w-16" value={f.maxCases} onChange={(e) => setF({ ...f, maxCases: Number(e.target.value) })} /> cases</label>
        </div>
      </section>
      <div className="flex items-center gap-3 border-t border-slate-100 pt-3">
        <label className={`text-sm flex items-center gap-2 ${data.ai.enabled ? '' : 'text-slate-500'}`} title={data.ai.enabled ? 'AI writes the cases. Without it, fixed rules draft them' : 'Choose an AI model on the AI model page to use the AI planner'}>
          <input type="checkbox" data-testid="plan-ai" disabled={!data.ai.enabled} checked={useAi && data.ai.enabled} onChange={(e) => setUseAi(e.target.checked)} />
          <Icon name="sparkle" /> Let the AI write the plan {data.ai.enabled ? `(${data.ai.model})` : '(not set up: you get a rule-based draft)'}
        </label>
        <div className="flex-1" />
        <Btn onClick={onCancel}>Cancel</Btn>
        <Btn title="Write the test cases. You review them before anything runs" variant="primary" data-testid="generate-plan" disabled={busy || !types.length || (!docIds.length && !domainIds.length && !f.focus.trim())} onClick={() => void go()}>
          {busy ? (useAi && data.ai.enabled ? 'The AI is reading and planning…' : 'Planning…') : 'Generate test plan'}
        </Btn>
      </div>
      {busy && <div role="status" className="text-xs text-slate-500">{useAi && data.ai.enabled ? 'Reading the documents, ranking risks and writing cases. Large documents can take a minute or two.' : 'Extracting requirements and limits, applying the knowledge packs…'}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------
type PlanView = 'cases' | 'risks' | 'trace' | 'questions' | 'strategy';

function PlansTab({ ws, data, planId, setPlanId, canEdit, reload, onNew, onAddDocs, onOpenTest, onTestsChanged, onError }: {
  ws: string; data: PlannerOverview; planId: string | null; setPlanId: (id: string | null) => void; canEdit: boolean; reload: () => Promise<unknown>;
  onNew: () => void; onAddDocs: () => void; onOpenTest: (id: string) => void; onTestsChanged: () => void; onError: (m: string) => void;
}) {
  const [plan, setPlan] = useState<PlanWithCoverage | null>(null);
  useEffect(() => { if (planId) plannerApi.plan(ws, planId).then(setPlan).catch((e) => onError(e.message)); else setPlan(null); }, [ws, planId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data.plans.length) return (
    <div className="card p-8 text-center space-y-3" data-testid="plans-empty">
      <div className="empty-icon"><Icon name="planner" size={20} /></div>
      <p className="font-medium">Your QA planner</p>
      <ol className="text-sm text-slate-600 inline-block text-left list-decimal pl-5 space-y-0.5">
        <li>Add the requirements, developer notes and policies (PDF, Confluence or text).</li>
        <li>Say what kind of system it is (inventory, billing, compliance, HR, CRM… or your own).</li>
        <li>Get a risk-based plan: sanity, smoke, end-to-end, regression, boundary and more, traced to the requirements.</li>
        <li>Turn the cases into healwright tests with one click.</li>
      </ol>
      <div className="flex justify-center gap-2">{canEdit && <><Btn title="Give the planner something to read" onClick={onAddDocs}>Add documents</Btn><Btn title="Turn your documents into a list of test cases" variant="primary" onClick={onNew}>New test plan</Btn></>}</div>
    </div>
  );
  return (
    <div className="split">
      <div className="split-list w-60 card divide-y divide-slate-100" data-testid="plans-list">
        {data.plans.map((p) => (
          <button title="Open this plan" key={p.id} onClick={() => setPlanId(p.id)} aria-current={p.id === planId ? 'true' : undefined}
            className={`w-full text-left px-3 py-2 ${p.id === planId ? 'bg-indigo-50' : 'hover:bg-slate-50'}`}>
            <span className="block text-sm font-medium truncate">{p.name}</span>
            <span className="block text-2xs text-slate-500">{p.caseCount} cases · {p.highRisks} high risks · {p.generator.kind === 'ai' ? 'AI' : 'rules'}</span>
            <span className="block text-3xs text-slate-500">{ago(p.createdAt)}</span>
          </button>
        ))}
      </div>
      <div className="flex-1 min-w-0">
        {plan ? <PlanDetail ws={ws} plan={plan} setPlan={setPlan} canEdit={canEdit} onOpenTest={onOpenTest} onTestsChanged={onTestsChanged} onError={onError}
          onDeleted={() => { setPlanId(data.plans.find((p) => p.id !== plan.id)?.id ?? null); void reload(); }} reload={reload} /> : <div className="text-sm text-slate-500 p-4">Choose a plan.</div>}
      </div>
    </div>
  );
}

function PlanDetail({ ws, plan, setPlan, canEdit, onOpenTest, onTestsChanged, onError, onDeleted, reload }: {
  ws: string; plan: PlanWithCoverage; setPlan: (p: PlanWithCoverage) => void; canEdit: boolean; onOpenTest: (id: string) => void; onTestsChanged: () => void; onError: (m: string) => void; onDeleted: () => void; reload: () => Promise<unknown>;
}) {
  const [view, setView] = useState<PlanView>('cases');
  const refresh = () => plannerApi.plan(ws, plan.id).then(setPlan);
  const automatable = plan.cases.filter((c) => c.automation === 'automate' && c.status !== 'rejected' && !c.testId).length;
  const linked = plan.coverage.filter((c) => !c.missing);
  const passing = linked.filter((c) => c.outcome === 'passed').length;
  const covered = new Set(plan.cases.flatMap((c) => c.requirementIds));
  const counts = CASE_TYPES.map((t) => [t, plan.cases.filter((c) => c.type === t).length] as const).filter(([, n]) => n > 0);
  const views: Array<[PlanView, string]> = [['cases', `Test cases (${plan.cases.length})`], ['risks', `Risks (${plan.risks.length})`], ['trace', 'Traceability'], ['questions', `Open questions (${plan.questions.length})`], ['strategy', 'Scope & strategy']];
  return (
    <div className="space-y-3" data-testid="plan-detail">
      <div className="card p-4 space-y-2">
        <div className="flex items-start gap-2">
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-slate-800" data-testid="plan-title">{plan.name}</h2>
            <p className="text-2xs text-slate-500">
              {plan.generator.kind === 'ai' ? <span className="text-violet-700" data-testid="plan-generator"><Icon name="sparkle" /> Written by AI ({plan.generator.model})</span> : <span data-testid="plan-generator">Rule-based draft (no AI)</span>}
              {' · '}{new Date(plan.createdAt).toLocaleString()} · {plan.requirements.length} requirements · {plan.limits.length} limits
            </p>
          </div>
          <MenuButton title="Save the plan as a file" label="Export" testid="plan-export">{(close) => (<>
            <MenuItem onClick={() => { close(); void plannerApi.download(ws, plan.id, 'md').catch((e) => onError(e.message)); }}>Markdown (Confluence, wiki)</MenuItem>
            <MenuItem onClick={() => { close(); void plannerApi.download(ws, plan.id, 'csv').catch((e) => onError(e.message)); }}>CSV (TestRail, Xray, Zephyr, Excel)</MenuItem>
            <MenuItem onClick={() => { close(); void plannerApi.download(ws, plan.id, 'spec').catch((e) => onError(e.message)); }}>Playwright skeleton (.spec.ts)</MenuItem>
            <MenuItem onClick={() => { close(); void plannerApi.download(ws, plan.id, 'json').catch((e) => onError(e.message)); }}>JSON</MenuItem>
          </>)}</MenuButton>
          {canEdit && <Btn variant="primary" data-testid="make-tests" disabled={!automatable}
            title="Creates a healwright test for every case marked “automate”, with its steps as a checklist comment to record against"
            onClick={() => void plannerApi.makeTests(ws, plan.id).then(async (r) => { await refresh(); onTestsChanged(); void reload(); if (!r.created) onError('No new tests to create'); }).catch((e) => onError(e.message))}>
            Create {automatable} tests</Btn>}
          {canEdit && <MenuButton title="Delete this plan" label="More" icon="more">{(close) => <MenuItem danger onClick={() => { close(); if (confirm(`Delete "${plan.name}"?`)) void plannerApi.deletePlan(ws, plan.id).then(onDeleted).catch((e) => onError(e.message)); }}>Delete plan</MenuItem>}</MenuButton>}
        </div>
        <p className="text-sm text-slate-700" data-testid="plan-summary">{plan.summary}</p>
        <div className="flex flex-wrap gap-1.5 items-center">
          {counts.map(([t, n]) => <span key={t} className="flex items-center gap-1"><TypeBadge type={t} /><span className="text-xs text-slate-600">{n}</span></span>)}
          <span className="flex-1" />
          <span className="text-xs text-slate-600" title="Requirements with at least one case"><Icon name="attach" /> {plan.requirements.filter((r) => covered.has(r.id)).length}/{plan.requirements.length} requirements covered</span>
          <span className="text-xs text-slate-600" data-testid="plan-coverage" title="Cases turned into healwright tests, and how many of those passed their last run"><Icon name="tests" /> {linked.length} tests · {passing} passing</span>
        </div>
        {plan.notes.length > 0 && <ul className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-1.5 space-y-0.5" data-testid="plan-notes">{plan.notes.map((n) => <li key={n}>ⓘ {n}</li>)}</ul>}
      </div>
      <div role="tablist" className="flex gap-1">
        {views.map(([v, l]) => <button title={`Show the plan as: ${l}`} key={v} role="tab" aria-selected={view === v} data-testid={`plan-view-${v}`} onClick={() => setView(v)} className={`text-xs px-2.5 py-1 rounded-md ${view === v ? 'bg-slate-800 text-white' : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'}`}>{l}</button>)}
      </div>
      {view === 'cases' && <CasesView ws={ws} plan={plan} canEdit={canEdit} refresh={refresh} onOpenTest={onOpenTest} onTestsChanged={onTestsChanged} onError={onError} />}
      {view === 'risks' && <RisksView plan={plan} />}
      {view === 'trace' && <TraceView plan={plan} />}
      {view === 'questions' && (
        <div className="card p-4 space-y-2" data-testid="plan-questions">
          <div className="flex items-center"><p className="text-xs text-slate-500 flex-1">Ambiguities and gaps to raise with the business analyst or developers before testing starts.</p>
            <Btn title="Copy the open questions to send to somebody" onClick={() => void navigator.clipboard?.writeText(plan.questions.map((q, i) => `${i + 1}. ${q}`).join('\n'))}>Copy all</Btn></div>
          <ol className="list-decimal pl-5 text-sm space-y-1">{plan.questions.map((q) => <li key={q}>{q}</li>)}</ol>
          {!plan.questions.length && <p className="text-sm text-slate-500">No open questions.</p>}
        </div>
      )}
      {view === 'strategy' && (
        <div className="card p-4 grid grid-cols-1 @md:grid-cols-2 gap-4 text-sm" data-testid="plan-strategy">
          <div><h4 className="font-medium text-xs text-slate-500 uppercase">In scope</h4><ul className="list-disc pl-5">{plan.scope.inScope.map((s) => <li key={s}>{s}</li>)}</ul></div>
          <div><h4 className="font-medium text-xs text-slate-500 uppercase">Out of scope</h4><ul className="list-disc pl-5">{plan.scope.outOfScope.map((s) => <li key={s}>{s}</li>)}</ul></div>
          <div className="col-span-2"><h4 className="font-medium text-xs text-slate-500 uppercase">Approach</h4><p>{plan.strategy.approach}</p></div>
          <div><h4 className="font-medium text-xs text-slate-500 uppercase">Entry criteria</h4><ul className="list-disc pl-5">{plan.strategy.entryCriteria.map((s) => <li key={s}>{s}</li>)}</ul></div>
          <div><h4 className="font-medium text-xs text-slate-500 uppercase">Exit criteria</h4><ul className="list-disc pl-5">{plan.strategy.exitCriteria.map((s) => <li key={s}>{s}</li>)}</ul></div>
        </div>
      )}
    </div>
  );
}

function CasesView({ ws, plan, canEdit, refresh, onOpenTest, onTestsChanged, onError }: { ws: string; plan: PlanWithCoverage; canEdit: boolean; refresh: () => Promise<unknown>; onOpenTest: (id: string) => void; onTestsChanged: () => void; onError: (m: string) => void }) {
  const [type, setType] = useState<CaseType | 'all'>('all');
  const [prio, setPrio] = useState<string>('all');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const canWrite = useFeatures()('writer');
  const [writing, setWriting] = useState<{ available: boolean; jobs: WriterJob[] }>({ available: false, jobs: [] });
  const running = writing.jobs.find((j) => j.status === 'running');
  const loadWriting = () => (canWrite ? plannerApi.writing(ws).then(setWriting).catch(() => {}) : Promise.resolve());
  useEffect(() => { void loadWriting(); }, [ws, canWrite]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void plannerApi.writing(ws).then((w) => {
      setWriting(w);
      if (w.jobs.find((j) => j.id === running.id)?.status !== 'running') { void refresh(); onTestsChanged(); }
    }).catch(() => {}), 1000);
    return () => clearInterval(timer);
  }, [running?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const cov = useMemo(() => new Map(plan.coverage.map((c) => [c.caseId, c])), [plan.coverage]);
  const rows = plan.cases.filter((c) => (type === 'all' || c.type === type) && (prio === 'all' || c.priority === prio) && `${c.key} ${c.title} ${c.tags.join(' ')}`.toLowerCase().includes(q.trim().toLowerCase()));
  const patch = (c: PlanCase, p: Partial<PlanCase>) => void plannerApi.updateCase(ws, plan.id, c.id, p).then(refresh).catch((e) => onError(e.message));
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <input title="Find a test case by its words" className="inp !w-56" placeholder="Search cases" aria-label="Search cases" value={q} onChange={(e) => setQ(e.target.value)} />
        <select title="Only one kind of test case" className="inp !w-36" aria-label="Test type" data-testid="case-type-filter" value={type} onChange={(e) => setType(e.target.value as CaseType | 'all')}>
          <option value="all">All types</option>{CASE_TYPES.map((t) => <option key={t} value={t}>{CASE_TYPE_INFO[t].label}</option>)}
        </select>
        <select title="Only cases of this priority" className="inp !w-28" aria-label="Priority" value={prio} onChange={(e) => setPrio(e.target.value)}>
          <option value="all">Any priority</option>{PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <span className="text-xs text-slate-500">{rows.length} of {plan.cases.length}</span>
      </div>
      <div className="card divide-y divide-slate-100" data-testid="cases-list">
        {rows.map((c) => {
          const cv = cov.get(c.id);
          return (
            <div key={c.id} data-testid="case-row" className={c.status === 'rejected' ? 'opacity-50' : ''}>
              <button title="Show the steps and the reason for this case" className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-slate-50" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? null : c.id)}>
                <span className="text-2xs text-slate-500 w-12 font-mono">{c.key}</span>
                <span className="w-20"><TypeBadge type={c.type} /></span>
                <Prio p={c.priority} />
                <span className="flex-1 min-w-0 text-sm truncate">{c.title}</span>
                {c.riskIds.length > 0 && <span className="text-3xs text-slate-500 whitespace-nowrap">{c.riskIds.join(' ')}</span>}
                {c.origin === 'ai' && <span className="text-3xs text-violet-600" title="Written by the AI"><Icon name="sparkle" /></span>}
                {c.automation === 'manual' && <span className="text-3xs px-1 rounded-md bg-slate-100 text-slate-600">manual</span>}
                {c.status === 'approved' && <span className="text-3xs text-emerald-700" title="Approved">✓</span>}
                {running?.caseId === c.id && <span className="text-3xs px-1.5 rounded-md bg-violet-100 text-violet-800">AI is writing</span>}
                {cv?.review && <span className="text-3xs px-1.5 rounded-md bg-amber-100 text-amber-800" data-testid="case-to-review">check the AI's test</span>}
                {cv && !cv.review && <span className={`text-3xs px-1.5 rounded-md ${cv.outcome === 'passed' ? 'bg-emerald-100 text-emerald-800' : cv.outcome === 'failed' ? 'bg-red-100 text-red-800' : cv.outcome === 'flaky' ? 'bg-amber-100 text-amber-800' : 'bg-indigo-50 text-indigo-700'}`}>{cv.missing ? 'test deleted' : cv.outcome ?? (cv.empty ? 'test, not recorded' : 'test, not run')}</span>}
              </button>
              {open === c.id && (
                <div className="px-3 pb-3 pl-16 space-y-2 text-sm" data-testid="case-detail">
                  {c.objective && c.objective !== c.title && <p className="text-slate-600">{c.objective}</p>}
                  {c.preconditions.length > 0 && <div className="text-xs"><b>Preconditions:</b> {c.preconditions.join(' · ')}</div>}
                  {c.steps.length > 0 && (
                    <div className="table-scroll"><table className="w-full text-xs border border-slate-200"><thead className="bg-slate-50"><tr><th className="w-6 p-1">#</th><th className="text-left p-1">Action</th><th className="text-left p-1">Expected result</th></tr></thead>
                      <tbody>{c.steps.map((s, i) => <tr key={i} className="border-t border-slate-100 align-top"><td className="p-1 text-center text-slate-500">{i + 1}</td><td className="p-1">{s.action}</td><td className="p-1">{s.expected}</td></tr>)}</tbody></table></div>
                  )}
                  {c.testData && <div className="text-xs"><b>Test data:</b> <span className="font-mono">{c.testData}</span></div>}
                  <div className="text-2xs text-slate-500">{c.requirementIds.length > 0 && <>Requirements: {c.requirementIds.map((id) => <span key={id} title={plan.requirements.find((r) => r.id === id)?.text} className="underline decoration-dotted mr-1">{id}</span>)} </>}{c.tags.length > 0 && <>Tags: {c.tags.join(', ')}</>}</div>
                  <CaseWriting job={writing.jobs.find((j) => j.planId === plan.id && j.caseId === c.id)} review={cv?.review} canEdit={canEdit}
                    onStop={(id) => void plannerApi.stopWriting(ws, id).then(loadWriting).catch((e) => onError(e.message))}
                    onApprove={() => void api.releaseQuarantine(c.testId!).then(async () => { await refresh(); onTestsChanged(); }).catch((e) => onError(e.message))} />
                  <div className="flex flex-wrap gap-2">
                    {canWrite && canEdit && c.status === 'approved' && c.automation === 'automate' && c.steps.length > 0 && (!c.testId || cv?.missing || cv?.empty) && (
                      <Btn data-testid="write-case" disabled={!!running || !writing.available || !plan.inputs.appUrl}
                        title={!writing.available ? 'Needs an AI model. An owner can choose one on the AI model page.' : !plan.inputs.appUrl ? 'The plan has no app address' : running ? 'The AI is already writing a test' : `Carries out these steps on ${plan.inputs.appUrl} and saves them as a test for you to check`}
                        onClick={() => void plannerApi.writeCase(ws, plan.id, c.id).then(loadWriting).catch((e) => onError(e.message))}><Icon name="sparkle" /> Write it with AI</Btn>)}
                    {c.testId && !cv?.missing ? <Btn title="See its steps in the Recorder" variant="primary" data-testid="open-case-test" onClick={() => onOpenTest(c.testId!)}>Open test in recorder</Btn>
                      : canEdit && <Btn title="Make a draft test with the steps of this case" variant="primary" data-testid="case-to-test" onClick={() => void plannerApi.caseToTest(ws, plan.id, c.id).then(async (r) => { await refresh(); onTestsChanged(); onOpenTest(r.test.id); }).catch((e) => onError(e.message))}>Create test and record it</Btn>}
                    {canEdit && c.status !== 'approved' && <Btn title="This case is right and should be tested" onClick={() => patch(c, { status: 'approved' })}>Approve</Btn>}
                    {canEdit && c.status !== 'rejected' && <Btn title="Leave this case out" onClick={() => patch(c, { status: 'rejected' })}>Reject</Btn>}
                    {canEdit && <select title="How important this case is" className="inp !w-20 !text-xs" aria-label="Change priority" value={c.priority} onChange={(e) => patch(c, { priority: e.target.value as PlanCase['priority'] })}>{PRIORITIES.map((p) => <option key={p}>{p}</option>)}</select>}
                    {canEdit && <Btn title={c.automation === 'automate' ? 'A person tests this by hand' : 'healwright should run this'} onClick={() => patch(c, { automation: c.automation === 'automate' ? 'manual' : 'automate' })}>{c.automation === 'automate' ? 'Mark manual' : 'Mark automate'}</Btn>}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const WRITTEN: Record<Exclude<WriterJob['status'], 'running'>, [string, string]> = {
  ready: ['Written. Check it before it counts.', 'bg-emerald-50 border-emerald-200 text-emerald-800'],
  unstable: ['Written, but it does not pass every time.', 'bg-amber-50 border-amber-200 text-amber-800'],
  partial: ['Not finished. A person has to complete it.', 'bg-amber-50 border-amber-200 text-amber-800'],
  mismatch: ['The app does not match the plan. This may be a bug.', 'bg-red-50 border-red-200 text-red-800'],
  failed: ['No test was written.', 'bg-red-50 border-red-200 text-red-800'],
  stopped: ['Stopped. Nothing was saved.', 'bg-slate-50 border-slate-200 text-slate-700'],
};

/** What the test-writing agent is doing with a case, or how it ended, and the approval of its test. */
function CaseWriting({ job, review, canEdit, onStop, onApprove }: { job?: WriterJob; review?: string; canEdit: boolean; onStop: (id: string) => void; onApprove: () => void }) {
  if (job?.status === 'running') {
    const p = job.progress;
    return (
      <div className="flex items-center gap-2 text-xs bg-violet-50 border border-violet-200 text-violet-800 rounded-md px-3 py-1.5" data-testid="writing-status" role="status">
        <span className="flex-1 min-w-0 truncate">{p.phase === 'writing' ? `The AI is on step ${p.step} of ${p.of}` : `Replaying the test, ${p.step} of ${p.of}`}{p.last && p.phase === 'writing' ? ` · last: ${p.last}` : ''}</span>
        {canEdit && <Btn title="Stop writing tests" data-testid="stop-writing" onClick={() => onStop(job.id)}>Stop</Btn>}
      </div>
    );
  }
  // Once its test is approved, how it was written is history.
  const ended = job && (review || !job.testId) ? WRITTEN[job.status] : undefined;
  if (!ended && !review) return null;
  return (
    <div className={`text-xs border rounded-md px-3 py-2 space-y-1 ${ended?.[1] ?? 'bg-amber-50 border-amber-200 text-amber-800'}`} data-testid="writing-result">
      <div className="font-medium">{ended?.[0] ?? 'Written by AI and not checked yet.'}</div>
      <p>{(ended && job?.summary) || review}</p>
      {ended && !!job?.notes?.length && <ul className="list-disc pl-4 space-y-0.5">{job.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {review && <p>Until you approve it, its failures do not fail a build. The test's comments list what it checks for each step.</p>}
      {review && canEdit && <Btn title="The steps do what the case asks for" data-testid="approve-written" onClick={onApprove}>I checked it, approve</Btn>}
    </div>
  );
}

function RisksView({ plan }: { plan: PlanWithCoverage }) {
  const cell = (l: number, i: number) => plan.risks.filter((r) => r.likelihood === l && r.impact === i);
  const tone = (s: number) => (s >= 15 ? 'bg-red-100' : s >= 8 ? 'bg-amber-50' : 'bg-emerald-50');
  return (
    <div className="grid grid-cols-[auto_1fr] gap-4 items-start" data-testid="plan-risks">
      <div className="card p-4">
        <div className="text-xs font-medium text-slate-600 mb-1">Risk matrix (likelihood × impact)</div>
        <div className="flex">
          <div className="flex flex-col justify-between text-3xs text-slate-500 pr-1 py-1" style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }}>Likelihood →</div>
          <table className="border-collapse" data-testid="risk-matrix"><tbody>
            {[5, 4, 3, 2, 1].map((l) => (
              <tr key={l}><td className="text-3xs text-slate-500 pr-1">{l}</td>
                {[1, 2, 3, 4, 5].map((i) => <td key={i} className={`w-14 h-11 border border-white text-3xs text-center align-middle ${tone(l * i)}`}>{cell(l, i).map((r) => <span key={r.id} title={`${r.area}: ${r.description}`} className="inline-block px-0.5 font-semibold">{r.id}</span>)}</td>)}
              </tr>
            ))}
            <tr><td /><td colSpan={5} className="text-3xs text-slate-500 text-center pt-1">1 · 2 · 3 · 4 · 5   Impact →</td></tr>
          </tbody></table>
        </div>
      </div>
      <div className="card divide-y divide-slate-100">
        {plan.risks.map((r) => {
          const n = plan.cases.filter((c) => c.riskIds.includes(r.id)).length;
          return (
            <div key={r.id} className="px-3 py-2 flex gap-3 items-start" data-testid="risk-row">
              <span className="text-xs font-mono text-slate-500 w-7">{r.id}</span>
              <span className={`text-3xs px-1.5 py-0.5 rounded-md font-semibold ${RISK_STYLE[r.level]}`}>{r.score}</span>
              <div className="flex-1 min-w-0 text-sm"><b>{r.area}</b>: {r.description}{r.mitigation && <span className="block text-xs text-slate-500">Mitigation: {r.mitigation}</span>}</div>
              <span className={`text-xs whitespace-nowrap ${n ? 'text-slate-600' : 'text-red-700 font-medium'}`}>{n ? `${n} cases` : 'no cases'}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TraceView({ plan }: { plan: PlanWithCoverage }) {
  const docs = [...new Set(plan.requirements.map((r) => r.docTitle))];
  return (
    <div className="card overflow-hidden" data-testid="plan-trace">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 text-slate-600"><tr><th className="text-left p-2 w-20">ID</th><th className="text-left p-2">Requirement</th><th className="text-left p-2 w-56">Covered by</th></tr></thead>
        <tbody>
          {docs.map((d) => [
            <tr key={d} className="bg-slate-50/60"><td colSpan={3} className="px-2 py-1 font-semibold text-slate-600">{d}</td></tr>,
            ...plan.requirements.filter((r) => r.docTitle === d).map((r) => {
              const cs = plan.cases.filter((c) => c.requirementIds.includes(r.id));
              return (
                <tr key={r.id} className="border-t border-slate-100 align-top">
                  <td className="p-2 font-mono text-slate-500">{r.id}</td>
                  <td className="p-2">{r.text}{r.vague && <span className="ml-1 text-amber-700"><Icon name="warn" /> {r.vague}</span>}</td>
                  <td className="p-2">{cs.length ? cs.map((c) => <span key={c.id} className="inline-block mr-1 mb-0.5 font-mono" title={c.title}>{c.key}</span>) : <span className="text-red-700 font-medium">not covered</span>}</td>
                </tr>
              );
            }),
          ])}
          {!plan.requirements.length && <tr><td colSpan={3} className="p-4 text-center text-slate-500">This plan was made without requirement documents.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
