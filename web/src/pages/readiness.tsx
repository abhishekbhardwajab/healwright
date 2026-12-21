import { useEffect, useState } from 'react';
import { readinessApi, type CriterionResult, type ReadinessCriterion, type ReleaseListItem, type ReleaseView, type SignoffSlot, type Verdict, type Workspace } from '../api';
import { Btn, Field, Modal } from '../panels';
import { PageHeader } from '../nav';
import { ago } from './tests';

const VERDICT: Record<Verdict, { label: string; cls: string; icon: string }> = {
  ready: { label: 'Ready', cls: 'bg-green-100 text-green-800', icon: '✓' },
  'at-risk': { label: 'Ready with risks', cls: 'bg-amber-100 text-amber-900', icon: '!' },
  'not-ready': { label: 'Not ready', cls: 'bg-red-100 text-red-800', icon: '✗' },
};
const STATUS: Record<string, string> = { open: 'Open', approved: 'Approved', rejected: 'Rejected', released: 'Released', cancelled: 'Cancelled' };
const RESULT: Record<CriterionResult['status'], { icon: string; cls: string; label: string }> = {
  pass: { icon: '✓', cls: 'text-green-700', label: 'Met' },
  fail: { icon: '✗', cls: 'text-red-700', label: 'Not met' },
  'no-data': { icon: '?', cls: 'text-amber-700', label: 'No data' },
  waived: { icon: '⤼', cls: 'text-amber-700', label: 'Waived' },
  pending: { icon: '…', cls: 'text-slate-500', label: 'Waiting' },
};

export function VerdictBadge({ verdict }: { verdict: Verdict | null }) {
  if (!verdict) return null;
  const v = VERDICT[verdict];
  return <span data-testid="verdict" className={`text-[11px] px-1.5 py-0.5 rounded font-medium whitespace-nowrap ${v.cls}`}>{v.icon} {v.label}</span>;
}

/**
 * Release readiness for everyone who decides whether to ship: the release's
 * definition of done measured from live results, sign-offs by role, waivers
 * and confirmations with reasons, and a hash-chained audit trail.
 */
export function ReadinessPage({ workspace }: { workspace: Workspace }) {
  const ws = workspace.id;
  const [data, setData] = useState<Awaited<ReturnType<typeof readinessApi.overview>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('release'));
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [verify, setVerify] = useState<Awaited<ReturnType<typeof readinessApi.verify>> | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => { readinessApi.overview(ws).then(setData, (e) => setError(e.message)); }, [ws, tick]);
  const owner = data?.role === 'owner';
  const editor = owner || data?.role === 'editor';

  if (open) return <ReleaseDetail ws={ws} id={open} owner={owner} onBack={() => { setOpen(null); setTick((t) => t + 1); }} />;
  return (
    <div className="space-y-4">
      <PageHeader page="readiness">
        {owner && <Btn onClick={() => setEditing(true)} data-testid="edit-dod">Definition of done</Btn>}
        {editor && <Btn variant="primary" onClick={() => setCreating(true)} data-testid="new-release">+ New release</Btn>}
      </PageHeader>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {data && !data.releases.length && (
        <div className="border border-dashed rounded p-6 text-sm text-slate-600 space-y-2">
          <p className="font-medium text-slate-800">Decide releases on evidence, and keep a record of who decided.</p>
          <p>A release gets the workspace's <b>definition of done</b>: criteria measured from your test runs, CI uploads, AI agent suites and monitors, plus things a person confirms (release notes, a privacy assessment). The people you name sign it off; every approval, waiver and confirmation goes into a tamper-evident audit trail you can export for auditors.</p>
          {editor && <Btn variant="primary" onClick={() => setCreating(true)}>Open the first release</Btn>}
        </div>
      )}
      {data && data.releases.length > 0 && (
        <table className="w-full text-sm" data-testid="releases">
          <thead><tr className="text-left text-xs text-slate-500"><th className="py-1">Release</th><th>Readiness</th><th>Sign-offs</th><th>Status</th><th>Target</th></tr></thead>
          <tbody>
            {data.releases.map((r: ReleaseListItem) => (
              <tr key={r.id} className="border-t hover:bg-slate-50 cursor-pointer" onClick={() => setOpen(r.id)}>
                <td className="py-2"><div className="font-medium text-slate-800">{r.name}</div><div className="text-xs text-slate-500">{r.headline}</div></td>
                <td><VerdictBadge verdict={r.verdict} /></td>
                <td className="text-xs">{r.signoffs.map((s) => <div key={s.role}>{s.decision === 'approve' ? '✓' : s.decision === 'reject' ? '✗' : '○'} {s.role}{s.by ? ` (${s.by})` : ''}</div>)}</td>
                <td className="text-xs">{STATUS[r.status]}</td>
                <td className="text-xs text-slate-500">{r.targetDate ?? '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="flex items-center gap-2 text-xs text-slate-500 border-t pt-3">
        <span>Audit trail:</span>
        <a className="underline" href={readinessApi.auditUrl(ws, 'csv')}>Download CSV</a>
        <a className="underline" href={readinessApi.auditUrl(ws, 'jsonl')}>JSON lines</a>
        <Btn data-testid="verify-audit" onClick={() => readinessApi.verify(ws).then(setVerify, (e) => setError(e.message))}>Verify it has not been changed</Btn>
        {verify && <span data-testid="verify-result" className={verify.ok ? 'text-green-700' : 'text-red-700'}>{verify.ok ? `✓ All ${verify.checked} entries intact` : `✗ Entry ${verify.brokenAt?.seq}: ${verify.brokenAt?.reason}`}</span>}
      </div>
      {creating && <NewRelease ws={ws} onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); setOpen(id); }} />}
      {editing && data && <TemplateDialog ws={ws} members={data.members} criteria={data.template.criteria} signoffs={data.template.signoffs} onClose={() => setEditing(false)} onDone={() => { setEditing(false); setTick((t) => t + 1); }} />}
    </div>
  );
}

function NewRelease({ ws, onClose, onDone }: { ws: string; onClose: () => void; onDone: (id: string) => void }) {
  const [name, setName] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [environment, setEnvironment] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="New release" onClose={onClose}>
      <Field label="Name (version, sprint or feature)"><input data-testid="release-name" className="w-full border rounded px-2 py-1 text-sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="v2.4" /></Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Target date"><input type="date" className="w-full border rounded px-2 py-1 text-sm" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} /></Field>
        <Field label="Environment (optional: only count runs there)"><input className="w-full border rounded px-2 py-1 text-sm" value={environment} onChange={(e) => setEnvironment(e.target.value)} placeholder="staging" /></Field>
      </div>
      <Field label="What is in it"><textarea className="w-full border rounded px-2 py-1 text-sm" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <p className="text-xs text-slate-500">It gets the workspace's definition of done. Owners can change a release's criteria later; that clears any sign-offs.</p>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn variant="primary" data-testid="release-create" disabled={!name.trim()} onClick={() => readinessApi.create(ws, { name, targetDate: targetDate || undefined, environment: environment || undefined, description: description || undefined }).then((r) => onDone(r.id), (e) => setError(e.message))}>Open release</Btn>
      </div>
    </Modal>
  );
}

function ReleaseDetail({ ws, id, owner, onBack }: { ws: string; id: string; owner: boolean; onBack: () => void }) {
  const [r, setR] = useState<ReleaseView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sign, setSign] = useState<{ slot: SignoffSlot; decision: 'approve' | 'reject' } | null>(null);
  const [act, setAct] = useState<{ kind: 'waive' | 'confirm'; c: ReadinessCriterion } | null>(null);
  useEffect(() => { readinessApi.get(ws, id).then(setR, (e) => setError(e.message)); }, [ws, id]);
  const run = (p: Promise<ReleaseView>) => p.then((x) => { setError(null); return readinessApi.get(ws, x.id).then(setR); }, (e) => setError(e.message));
  if (!r) return <div className="space-y-2"><Btn onClick={onBack}>← Releases</Btn>{error && <p className="text-sm text-red-700">{error}</p>}</div>;
  const e = r.evaluation;
  const editable = r.status === 'open' || r.status === 'rejected';
  return (
    <div className="space-y-4" data-testid="release-detail">
      <div className="flex items-center gap-2 flex-wrap">
        <Btn onClick={onBack}>← Releases</Btn>
        <h1 className="text-lg font-semibold text-slate-800 mr-auto">{r.name} <span className="text-sm font-normal text-slate-500">· {STATUS[r.status]}{r.targetDate ? ` · target ${r.targetDate}` : ''}{r.environment ? ` · ${r.environment}` : ''}</span></h1>
        <a className="text-xs underline text-slate-600" href={readinessApi.evidenceUrl(ws, r.id)} data-testid="evidence">Evidence pack (JSON)</a>
        {owner && r.status === 'approved' && <Btn variant="primary" onClick={() => run(readinessApi.setStatus(ws, r.id, 'released'))}>Mark released</Btn>}
        {owner && (r.status === 'approved' || r.status === 'rejected' || r.status === 'cancelled') && <Btn onClick={() => run(readinessApi.setStatus(ws, r.id, 'open'))}>Reopen</Btn>}
        {owner && editable && <Btn onClick={() => run(readinessApi.setStatus(ws, r.id, 'cancelled'))}>Cancel release</Btn>}
      </div>
      {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
      <div className={`rounded p-3 ${VERDICT[(r.snapshot ?? e).verdict].cls}`}>
        <div className="flex items-center gap-2"><VerdictBadge verdict={(r.snapshot ?? e).verdict} /><span className="text-sm font-medium" data-testid="headline">{(r.snapshot ?? e).headline}</span></div>
        {r.snapshot && <p className="text-xs mt-1">Scorecard frozen when the last sign-off approved it ({new Date(r.snapshot.at).toLocaleString()}).{r.changedSinceApproval ? ` Since then the live data says: ${e.headline}` : ' The live data still agrees.'}</p>}
        {r.description && <p className="text-xs mt-1 text-slate-700">{r.description}</p>}
      </div>

      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-1">Definition of done</h2>
        <table className="w-full text-sm" data-testid="criteria">
          <tbody>
            {(r.snapshot && !editable ? r.snapshot.results : e.results).map((res) => {
              const c = r.criteria.find((x) => x.id === res.id)!;
              const st = RESULT[res.status];
              return (
                <tr key={res.id} className="border-t align-top">
                  <td className={`py-2 w-24 text-xs font-medium ${st.cls}`}>{st.icon} {st.label}</td>
                  <td className="py-2">
                    <div className="text-slate-800">{res.label} {!res.blocking && <span className="text-[10px] text-slate-500 border rounded px-1">advisory</span>}</div>
                    <div className="text-xs text-slate-600">{res.display}</div>
                    {res.evidence && <div className="text-[11px] text-slate-400">{res.evidence}</div>}
                  </td>
                  <td className="py-2 text-right whitespace-nowrap space-x-1">
                    {editable && c?.metric === 'manual' && !res.attestation && <Btn onClick={() => setAct({ kind: 'confirm', c })}>Confirm</Btn>}
                    {editable && res.attestation && <Btn onClick={() => run(readinessApi.unconfirm(ws, r.id, res.id))}>Withdraw</Btn>}
                    {editable && owner && (res.status === 'fail' || res.status === 'no-data' || res.status === 'pending') && <Btn onClick={() => setAct({ kind: 'waive', c })}>Waive…</Btn>}
                    {editable && owner && res.waiver && <Btn onClick={() => run(readinessApi.unwaive(ws, r.id, res.id))}>Remove waiver</Btn>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-1">Sign-offs</h2>
        <div className="grid gap-2 md:grid-cols-2" data-testid="signoffs">
          {r.slots.map((s) => (
            <div key={s.id} className="border rounded p-2 text-sm">
              <div className="flex items-center gap-2">
                <span className="font-medium">{s.role}</span>
                <span className="text-xs text-slate-500 mr-auto">{s.users.length ? s.users.map((u) => u.name).join(', ') : 'any editor'}</span>
                {editable && r.canSign.includes(s.id) && <><Btn variant="primary" data-testid={`approve-${s.id}`} onClick={() => setSign({ slot: s, decision: 'approve' })}>Approve</Btn><Btn onClick={() => setSign({ slot: s, decision: 'reject' })}>Reject</Btn></>}
              </div>
              {s.decision ? (
                <p className="text-xs mt-1">{s.decision.decision === 'approve' ? '✓ Approved' : '✗ Rejected'} by {s.decision.userName} {ago(s.decision.at)}{s.decision.acceptedRisk ? ' (accepted the risk)' : ''}{s.decision.comment ? `: “${s.decision.comment}”` : ''}</p>
              ) : <p className="text-xs mt-1 text-slate-500">Waiting</p>}
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-1">Record</h2>
        <ol className="text-xs space-y-1" data-testid="audit">
          {r.audit.slice().reverse().map((a) => (
            <li key={a.seq} className="flex gap-2"><span className="text-slate-400 w-40 shrink-0">{new Date(a.at).toLocaleString()}</span><span>{a.summary}</span><span className="text-slate-300 font-mono ml-auto" title={`hash ${a.hash}`}>#{a.seq} {a.hash.slice(0, 8)}</span></li>
          ))}
        </ol>
      </section>

      {sign && <SignDialog decision={sign.decision} slot={sign.slot} notReady={e.verdict === 'not-ready'} headline={e.headline} onClose={() => setSign(null)}
        onDone={(comment, acceptRisk) => run(readinessApi.signoff(ws, r.id, { slotId: sign.slot.id, decision: sign.decision, comment, acceptRisk })).then(() => setSign(null))} />}
      {act && <ReasonDialog title={act.kind === 'waive' ? `Waive "${act.c.label}"` : `Confirm "${act.c.label}"`} withLink={act.kind === 'confirm'}
        help={act.kind === 'waive' ? 'Why is it acceptable to ship without it? This goes into the record.' : 'What was checked, by whom, and where is the evidence?'}
        onClose={() => setAct(null)}
        onDone={(text, link) => run(act.kind === 'waive' ? readinessApi.waive(ws, r.id, act.c.id, text) : readinessApi.confirm(ws, r.id, act.c.id, text, link)).then(() => setAct(null))} />}
    </div>
  );
}

function SignDialog({ decision, slot, notReady, headline, onClose, onDone }: { decision: 'approve' | 'reject'; slot: SignoffSlot; notReady: boolean; headline: string; onClose: () => void; onDone: (comment: string, acceptRisk?: boolean) => void }) {
  const [comment, setComment] = useState('');
  const [risk, setRisk] = useState(false);
  const needs = decision === 'reject' || notReady;
  return (
    <Modal title={`${decision === 'approve' ? 'Approve' : 'Reject'} as ${slot.role}`} onClose={onClose}>
      {decision === 'approve' && notReady && (
        <div className="bg-red-50 text-red-800 text-sm rounded p-2 space-y-1">
          <p>{headline}</p>
          <label className="flex items-center gap-2"><input type="checkbox" data-testid="accept-risk" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> I accept the risk of shipping with these unmet, and say why below.</label>
        </div>
      )}
      <Field label={needs ? 'Why (required, goes into the record)' : 'Comment (optional)'}><textarea data-testid="signoff-comment" className="w-full border rounded px-2 py-1 text-sm" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn variant={decision === 'approve' ? 'primary' : 'danger'} data-testid="signoff-submit" disabled={(needs && comment.trim().length < 10) || (decision === 'approve' && notReady && !risk)} onClick={() => onDone(comment, decision === 'approve' && notReady ? risk : undefined)}>{decision === 'approve' ? 'Approve' : 'Reject'}</Btn>
      </div>
    </Modal>
  );
}

function ReasonDialog({ title, help, withLink, onClose, onDone }: { title: string; help: string; withLink: boolean; onClose: () => void; onDone: (text: string, link?: string) => void }) {
  const [text, setText] = useState('');
  const [link, setLink] = useState('');
  return (
    <Modal title={title} onClose={onClose}>
      <Field label={help}><textarea data-testid="reason" className="w-full border rounded px-2 py-1 text-sm" rows={3} value={text} onChange={(e) => setText(e.target.value)} /></Field>
      {withLink && <Field label="Link to the evidence (https, optional)"><input className="w-full border rounded px-2 py-1 text-sm" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" /></Field>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn variant="primary" data-testid="reason-submit" disabled={text.trim().length < (withLink ? 1 : 10)} onClick={() => onDone(text, link || undefined)}>Save</Btn>
      </div>
    </Modal>
  );
}

function TemplateDialog({ ws, members, criteria, signoffs, onClose, onDone }: { ws: string; members: Array<{ id: string; name: string }>; criteria: ReadinessCriterion[]; signoffs: SignoffSlot[]; onClose: () => void; onDone: () => void }) {
  const [text, setText] = useState(() => JSON.stringify({ criteria, signoffs }, null, 2));
  const [error, setError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<Record<string, { label: string; help: string }> | null>(null);
  useEffect(() => { readinessApi.info().then((i) => setMetrics(i.metrics), () => undefined); }, []);
  return (
    <Modal title="Definition of done (new releases)" onClose={onClose}>
      <p className="text-xs text-slate-600">Criteria: <code>metric</code>, <code>threshold</code> (shares are 0-1), <code>blocking</code> (false = advisory), optional <code>days</code>, <code>environment</code>, <code>suiteId</code>, <code>scoreKind</code>; <code>manual</code> criteria are confirmed by a person (<code>owner</code> names who). Sign-offs: a <code>role</code> and the <code>userIds</code> who may sign (empty = any editor).</p>
      <textarea data-testid="dod-json" className="w-full border rounded px-2 py-1 font-mono text-xs" rows={18} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      {metrics && <details className="text-xs text-slate-600"><summary>Metrics</summary><ul className="mt-1 space-y-0.5">{Object.entries(metrics).map(([k, m]) => <li key={k}><code>{k}</code>: {m.help}</li>)}</ul></details>}
      <details className="text-xs text-slate-600"><summary>Member ids</summary><ul className="mt-1">{members.map((m) => <li key={m.id}><code>{m.id}</code> {m.name}</li>)}</ul></details>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn variant="primary" data-testid="dod-save" onClick={() => { let body: { criteria: ReadinessCriterion[]; signoffs: SignoffSlot[] }; try { body = JSON.parse(text); } catch (x) { setError(`Not valid JSON: ${(x as Error).message}`); return; } readinessApi.saveTemplate(ws, body).then(onDone, (x) => setError(x.message)); }}>Save</Btn>
      </div>
    </Modal>
  );
}
