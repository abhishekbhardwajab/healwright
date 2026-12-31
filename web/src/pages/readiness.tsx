import { useEffect, useState } from 'react';
import { readinessApi, reportsApi, integrationsApi, type Audience, type DigestScheduleView, type ShareLinkView, type CriterionResult, type ReadinessCriterion, type ReleaseListItem, type ReleaseView, type SignoffSlot, type Verdict, type Workspace } from '../api';
import { Btn, Field, Modal } from '../panels';
import { PageHeader } from '../nav';
import { useFeatures } from '../features';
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
  return <span data-testid="verdict" className={`text-2xs px-1.5 py-0.5 rounded-md font-medium whitespace-nowrap ${v.cls}`}>{v.icon} {v.label}</span>;
}

/**
 * Release readiness for everyone who decides whether to ship: the release's
 * definition of done measured from live results, sign-offs by role, waivers
 * and confirmations with reasons, and a hash-chained audit trail.
 */
export function ReadinessPage({ workspace }: { workspace: Workspace }) {
  return <div className="page" data-testid="readiness-page"><div className="page-body"><Readiness workspace={workspace} /></div></div>;
}

function Readiness({ workspace }: { workspace: Workspace }) {
  const on = useFeatures();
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
        {owner && <Btn title="Set what must be true before a release goes out" onClick={() => setEditing(true)} data-testid="edit-dod">Definition of done</Btn>}
        {editor && <Btn title="Follow one version until it is approved" variant="primary" onClick={() => setCreating(true)} data-testid="new-release">+ New release</Btn>}
      </PageHeader>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {data && !data.releases.length && (
        <div className="card max-w-[84ch] space-y-3 p-6 text-sm text-slate-600">
          <p className="font-medium text-slate-800">Decide releases on evidence, and keep a record of who decided.</p>
          <p>A release gets the workspace's <b>definition of done</b>: criteria measured from your test runs, CI uploads, AI agent suites and monitors, plus things a person confirms (release notes, a privacy assessment). The people you name sign it off; every approval, waiver and confirmation goes into a tamper-evident audit trail you can export for auditors.</p>
          {editor && <Btn title="Follow one version until it is approved" variant="primary" onClick={() => setCreating(true)}>Open the first release</Btn>}
        </div>
      )}
      {data && data.releases.length > 0 && (
        <div className="table-card"><table className="w-full min-w-[640px] text-sm" data-testid="releases">
          <thead><tr className="text-left"><th >Release</th><th>Readiness</th><th>Sign-offs</th><th>Status</th><th>Target</th></tr></thead>
          <tbody>
            {data.releases.map((r: ReleaseListItem) => (
              <tr key={r.id} className="border-t hover:bg-slate-50 cursor-pointer" onClick={() => setOpen(r.id)}>
                <td><div className="font-medium text-slate-800">{r.name}</div><div className="text-xs text-slate-500">{r.headline}</div></td>
                <td><VerdictBadge verdict={r.verdict} /></td>
                <td className="text-xs">{r.signoffs.map((s) => <div key={s.role}>{s.decision === 'approve' ? '✓' : s.decision === 'reject' ? '✗' : '–'} {s.role}{s.by ? ` (${s.by})` : ''}</div>)}</td>
                <td className="text-xs">{STATUS[r.status]}</td>
                <td className="whitespace-nowrap text-xs text-slate-500">{r.targetDate ?? '–'}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 border-t pt-3">
        <span>Audit trail:</span>
        <a title="Every decision as a spreadsheet" className="underline" href={readinessApi.auditUrl(ws, 'csv')}>Download CSV</a>
        <a title="Every decision as data for another system" className="underline" href={readinessApi.auditUrl(ws, 'jsonl')}>JSON lines</a>
        <Btn title="Check that nobody altered the record of decisions" data-testid="verify-audit" onClick={() => readinessApi.verify(ws).then(setVerify, (e) => setError(e.message))}>Verify it has not been changed</Btn>
        {verify && <span data-testid="verify-result" className={verify.ok ? 'text-green-700' : 'text-red-700'}>{verify.ok ? `✓ All ${verify.checked} entries intact` : `✗ Entry ${verify.brokenAt?.seq}: ${verify.brokenAt?.reason}`}</span>}
      </div>
      {on('digests') && <ReportsPanel ws={ws} owner={owner} editor={editor} />}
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
      <Field title="The version you want to ship" label="Name (version, sprint or feature)"><input data-testid="release-name" className="inp" value={name} onChange={(e) => setName(e.target.value)} placeholder="v2.4" /></Field>
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
        <Field title="The day you want to ship it" label="Target date"><input type="date" className="inp" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} /></Field>
        <Field title="Only runs in this environment count. Empty counts all" label="Environment (optional: only count runs there)"><input className="inp" value={environment} onChange={(e) => setEnvironment(e.target.value)} placeholder="staging" /></Field>
      </div>
      <Field title="What is in this release" label="What is in it"><textarea className="inp" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <p className="text-xs text-slate-500">It gets the workspace's definition of done. Owners can change a release's criteria later; that clears any sign-offs.</p>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title="Start collecting results for this release" variant="primary" data-testid="release-create" disabled={!name.trim()} onClick={() => readinessApi.create(ws, { name, targetDate: targetDate || undefined, environment: environment || undefined, description: description || undefined }).then((r) => onDone(r.id), (e) => setError(e.message))}>Open release</Btn>
      </div>
    </Modal>
  );
}

function ReleaseDetail({ ws, id, owner, onBack }: { ws: string; id: string; owner: boolean; onBack: () => void }) {
  const on = useFeatures();
  const [r, setR] = useState<ReleaseView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sign, setSign] = useState<{ slot: SignoffSlot; decision: 'approve' | 'reject' } | null>(null);
  const [act, setAct] = useState<{ kind: 'waive' | 'confirm'; c: ReadinessCriterion } | null>(null);
  useEffect(() => { readinessApi.get(ws, id).then(setR, (e) => setError(e.message)); }, [ws, id]);
  const run = (p: Promise<ReleaseView>) => p.then((x) => { setError(null); return readinessApi.get(ws, x.id).then(setR); }, (e) => setError(e.message));
  if (!r) return <div className="space-y-2"><Btn title="Back to the list" onClick={onBack}>← Releases</Btn>{error && <p className="text-sm text-red-700">{error}</p>}</div>;
  const e = r.evaluation;
  const editable = r.status === 'open' || r.status === 'rejected';
  return (
    <div className="space-y-4" data-testid="release-detail">
      <div className="flex items-center gap-2 flex-wrap">
        <Btn title="Back to the list" onClick={onBack}>← Releases</Btn>
        <h1 className="text-lg font-semibold text-slate-800 mr-auto">{r.name} <span className="text-sm font-normal text-slate-500">· {STATUS[r.status]}{r.targetDate ? ` · target ${r.targetDate}` : ''}{r.environment ? ` · ${r.environment}` : ''}</span></h1>
        <a title="Everything the decision is based on, in one file" className="text-xs underline text-slate-600" href={readinessApi.evidenceUrl(ws, r.id)} data-testid="evidence">Evidence pack (JSON)</a>
        {on('digests') && <ShareButton ws={ws} body={{ kind: 'release', targetId: r.id }} />}
        {owner && r.status === 'approved' && <Btn title="This version is out" variant="primary" onClick={() => run(readinessApi.setStatus(ws, r.id, 'released'))}>Mark released</Btn>}
        {owner && (r.status === 'approved' || r.status === 'rejected' || r.status === 'cancelled') && <Btn title="Start deciding again" onClick={() => run(readinessApi.setStatus(ws, r.id, 'open'))}>Reopen</Btn>}
        {owner && editable && <Btn title="This version will not go out" onClick={() => run(readinessApi.setStatus(ws, r.id, 'cancelled'))}>Cancel release</Btn>}
      </div>
      {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
      <div className={`rounded-md p-3 ${VERDICT[(r.snapshot ?? e).verdict].cls}`}>
        <div className="flex items-center gap-2"><VerdictBadge verdict={(r.snapshot ?? e).verdict} /><span className="text-sm font-medium" data-testid="headline">{(r.snapshot ?? e).headline}</span></div>
        {r.snapshot && <p className="text-xs mt-1">Scorecard frozen when the last sign-off approved it ({new Date(r.snapshot.at).toLocaleString()}).{r.changedSinceApproval ? ` Since then the live data says: ${e.headline}` : ' The live data still agrees.'}</p>}
        {r.description && <p className="text-xs mt-1 text-slate-700">{r.description}</p>}
      </div>

      <section>
        <h2 className="text-sm font-semibold text-slate-900 mb-1">Definition of done</h2>
        <div className="table-card"><table className="w-full text-sm" data-testid="criteria">
          <tbody>
            {(r.snapshot && !editable ? r.snapshot.results : e.results).map((res) => {
              const c = r.criteria.find((x) => x.id === res.id)!;
              const st = RESULT[res.status];
              return (
                <tr key={res.id} className="border-t border-slate-100 first:border-t-0">
                  <td className={`w-24 text-xs font-medium ${st.cls}`}>{st.icon} {st.label}</td>
                  <td>
                    <div className="text-slate-800">{res.label} {!res.blocking && <span className="text-3xs text-slate-500 border rounded-md px-1">advisory</span>}</div>
                    <div className="text-xs text-slate-600">{res.display}</div>
                    {res.evidence && <div className="text-2xs text-slate-500">{res.evidence}</div>}
                  </td>
                  <td className="text-right whitespace-nowrap space-x-1">
                    {editable && c?.metric === 'manual' && !res.attestation && <Btn title="Say that you checked this yourself" onClick={() => setAct({ kind: 'confirm', c })}>Confirm</Btn>}
                    {editable && res.attestation && <Btn title="Take your confirmation back" onClick={() => run(readinessApi.unconfirm(ws, r.id, res.id))}>Withdraw</Btn>}
                    {editable && owner && (res.status === 'fail' || res.status === 'no-data' || res.status === 'pending') && <Btn title="Go ahead without this, and say why" onClick={() => setAct({ kind: 'waive', c })}>Waive…</Btn>}
                    {editable && owner && res.waiver && <Btn title="This must be met after all" onClick={() => run(readinessApi.unwaive(ws, r.id, res.id))}>Remove waiver</Btn>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      </section>

      <section>
        <h2 className="text-sm font-semibold text-slate-900 mb-1">Sign-offs</h2>
        <div className="grid gap-2 @3xl:grid-cols-2" data-testid="signoffs">
          {r.slots.map((s) => (
            <div key={s.id} className="border rounded-md p-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{s.role}</span>
                <span className="text-xs text-slate-500 mr-auto">{s.users.length ? s.users.map((u) => u.name).join(', ') : 'any editor'}</span>
                {editable && r.canSign.includes(s.id) && <><Btn title="Agree that this version may go out" variant="primary" data-testid={`approve-${s.id}`} onClick={() => setSign({ slot: s, decision: 'approve' })}>Approve</Btn><Btn title="This version must not go out yet" onClick={() => setSign({ slot: s, decision: 'reject' })}>Reject</Btn></>}
              </div>
              {s.decision ? (
                <p className="text-xs mt-1">{s.decision.decision === 'approve' ? '✓ Approved' : '✗ Rejected'} by {s.decision.userName} {ago(s.decision.at)}{s.decision.acceptedRisk ? ' (accepted the risk)' : ''}{s.decision.comment ? `: “${s.decision.comment}”` : ''}</p>
              ) : <p className="text-xs mt-1 text-slate-500">Waiting</p>}
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold text-slate-900 mb-1">Record</h2>
        <ol className="text-xs space-y-1" data-testid="audit">
          {r.audit.slice().reverse().map((a) => (
            <li key={a.seq} className="flex flex-wrap gap-x-2"><span className="text-slate-500 w-40 shrink-0">{new Date(a.at).toLocaleString()}</span><span>{a.summary}</span><span className="text-slate-300 font-mono ml-auto" title={`hash ${a.hash}`}>#{a.seq} {a.hash.slice(0, 8)}</span></li>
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
        <div className="bg-red-50 text-red-800 text-sm rounded-md p-2 space-y-1">
          <p>{headline}</p>
          <label title="Needed to approve while a rule is not met" className="flex items-center gap-2"><input type="checkbox" data-testid="accept-risk" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> I accept the risk of shipping with these unmet, and say why below.</label>
        </div>
      )}
      <Field title="Kept with your decision, for anyone who asks later" label={needs ? 'Why (required, goes into the record)' : 'Comment (optional)'}><textarea data-testid="signoff-comment" className="inp" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title="Your name, the time and the results are kept with it" variant={decision === 'approve' ? 'primary' : 'danger'} data-testid="signoff-submit" disabled={(needs && comment.trim().length < 10) || (decision === 'approve' && notReady && !risk)} onClick={() => onDone(comment, decision === 'approve' && notReady ? risk : undefined)}>{decision === 'approve' ? 'Approve' : 'Reject'}</Btn>
      </div>
    </Modal>
  );
}

function ReasonDialog({ title, help, withLink, onClose, onDone }: { title: string; help: string; withLink: boolean; onClose: () => void; onDone: (text: string, link?: string) => void }) {
  const [text, setText] = useState('');
  const [link, setLink] = useState('');
  return (
    <Modal title={title} onClose={onClose}>
      <Field title="Kept with your name and the time" label={help}><textarea data-testid="reason" className="inp" rows={3} value={text} onChange={(e) => setText(e.target.value)} /></Field>
      {withLink && <Field title="Where people can read more" label="Link to the evidence (https, optional)"><input className="inp" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" /></Field>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title="Your name and the time are kept with it" variant="primary" data-testid="reason-submit" disabled={text.trim().length < (withLink ? 1 : 10)} onClick={() => onDone(text, link || undefined)}>Save</Btn>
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
      <textarea title="The rules as JSON" data-testid="dod-json" className="inp font-mono" rows={18} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      {metrics && <details className="text-xs text-slate-600"><summary title="What a rule can measure">Metrics</summary><ul className="mt-1 space-y-0.5">{Object.entries(metrics).map(([k, m]) => <li key={k}><code>{k}</code>: {m.help}</li>)}</ul></details>}
      <details className="text-xs text-slate-600"><summary title="Who can be asked to approve">Member ids</summary><ul className="mt-1">{members.map((m) => <li key={m.id}><code>{m.id}</code> {m.name}</li>)}</ul></details>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title="Use these rules for new releases" variant="primary" data-testid="dod-save" onClick={() => { let body: { criteria: ReadinessCriterion[]; signoffs: SignoffSlot[] }; try { body = JSON.parse(text); } catch (x) { setError(`Not valid JSON: ${(x as Error).message}`); return; } readinessApi.saveTemplate(ws, body).then(onDone, (x) => setError(x.message)); }}>Save</Btn>
      </div>
    </Modal>
  );
}

/** Creates a read-only link (editors) and shows it once to copy. */
function ShareButton({ ws, body }: { ws: string; body: { kind: 'release' | 'digest'; targetId?: string; audience?: Audience; days?: number } }) {
  const [out, setOut] = useState<{ url: string; relative: boolean; expiresAt: number } | null>(null);
  const [days, setDays] = useState(14);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Btn title="Let somebody without an account read this" data-testid="share" onClick={() => { setOut(null); setOpen(true); }}>Share read-only link…</Btn>
      {open && (
        <Modal title="Read-only link" onClose={() => setOpen(false)}>
          <p className="text-sm text-slate-600">Anyone with the link can read this report without signing in, until it expires or you withdraw it. Views are counted and the link is in the audit trail.</p>
          {!out && <div className="flex items-end gap-2"><Field title="After this the link stops working" label="Expires after (days)"><input type="number" min={1} max={90} className="inp w-24" value={days} onChange={(e) => setDays(Number(e.target.value))} /></Field>
            <Btn title="Make the link" variant="primary" data-testid="share-create" onClick={() => reportsApi.share(ws, { ...body, expiresInDays: days }).then((x) => setOut({ url: x.relative ? location.origin + x.url : x.url, relative: x.relative, expiresAt: x.expiresAt }), (e) => setError(e.message))}>Create link</Btn></div>}
          {out && <div className="space-y-1"><input title="Anyone with this link can read the report" data-testid="share-url" readOnly className="inp font-mono" value={out.url} onFocus={(e) => e.target.select()} />
            <p className="text-xs text-slate-500">Copy it now: it is shown only once. Expires {new Date(out.expiresAt).toLocaleDateString()}.{out.relative ? ' Set PUBLIC_URL so links use the address people reach the studio at.' : ''}</p></div>}
          {error && <p className="text-sm text-red-700">{error}</p>}
        </Modal>
      )}
    </>
  );
}

const AUDIENCE_LABEL: Record<Audience, string> = { exec: 'Executive', product: 'Product', compliance: 'Compliance', qa: 'QA' };
const TONE_CLS: Record<string, string> = { good: 'text-green-700', warn: 'text-amber-700', bad: 'text-red-700', info: 'text-slate-600' };
const TONE_ICON: Record<string, string> = { good: '✓', warn: '!', bad: '✗', info: 'i' };

/** Digests for each audience: preview, print, share, and schedules that post to Slack/Teams/email. */
function ReportsPanel({ ws, owner, editor }: { ws: string; owner: boolean; editor: boolean }) {
  const [audience, setAudience] = useState<Audience>('exec');
  const [days, setDays] = useState(7);
  const [digest, setDigest] = useState<Awaited<ReturnType<typeof reportsApi.digest>> | null>(null);
  const [schedules, setSchedules] = useState<DigestScheduleView[]>([]);
  const [links, setLinks] = useState<ShareLinkView[]>([]);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => { reportsApi.digest(ws, audience, days).then(setDigest, (e) => setMsg(e.message)); }, [ws, audience, days, tick]);
  useEffect(() => { reportsApi.schedules(ws).then(setSchedules, () => undefined); if (editor) reportsApi.links(ws).then(setLinks, () => undefined); }, [ws, editor, tick]);
  return (
    <section className="border-t pt-5 space-y-3" data-testid="reports">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="text-sm font-semibold text-slate-900 mr-auto">Stakeholder digests</h2>
        <div className="seg">{(Object.keys(AUDIENCE_LABEL) as Audience[]).map((a) => <button title={`The report in words for: ${AUDIENCE_LABEL[a]}`} key={a} data-testid={`aud-${a}`} onClick={() => setAudience(a)} aria-pressed={a === audience}>{AUDIENCE_LABEL[a]}</button>)}</div>
        <select title="How far back the report looks" className="inp !w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 14, 30].map((d) => <option key={d} value={d}>last {d} days</option>)}</select>
        <a title="A version to print or save as PDF" className="text-xs underline text-slate-600" href={reportsApi.printUrl(ws, audience, days)} target="_blank" rel="noreferrer">Print / PDF</a>
        {editor && <ShareButton ws={ws} body={{ kind: 'digest', audience, days }} />}
      </div>
      {digest && (
        <div className="card p-4" data-testid="digest">
          <div className="text-xs text-slate-500">{digest.title}</div>
          <p className={`text-sm font-medium ${TONE_CLS[digest.tone]}`}>{TONE_ICON[digest.tone]} {digest.headline}</p>
          {digest.sections.map((s) => (
            <div key={s.heading} className="mt-2"><div className={`text-xs font-semibold ${TONE_CLS[s.tone]}`}>{TONE_ICON[s.tone]} {s.heading}</div>
              <ul className="list-disc pl-5 text-xs text-slate-700">{s.lines.map((l, i) => <li key={i}>{l}</li>)}</ul></div>
          ))}
        </div>
      )}
      {msg && <p className="text-xs text-slate-600" role="status">{msg}</p>}
      <div className="flex items-center gap-2"><h3 className="text-xs font-semibold text-slate-600 mr-auto">Sent on a schedule</h3>{owner && <Btn title="Send this report by itself, for example every Monday" data-testid="add-digest" onClick={() => setAdding(true)}>+ Schedule a digest</Btn>}</div>
      {schedules.length === 0 ? <p className="text-xs text-slate-500">None yet. Owners can send any audience's digest to Slack, Teams, email or a webhook on a schedule, with a read-only link to the full report.</p> : (
        <div className="table-scroll"><table className="w-full text-xs"><tbody>{schedules.map((s) => (
          <tr key={s.id} className="border-t"><td className="py-1">{s.name}</td><td>{AUDIENCE_LABEL[s.audience]}</td><td>{s.when} ({s.timezone})</td><td>{s.integrations.map((i) => i.name).join(', ')}</td>
            <td className="text-slate-500">{s.lastSent ? `${s.lastSent.ok ? '✓' : '✗'} ${new Date(s.lastSent.at).toLocaleString()}: ${s.lastSent.detail}` : 'not sent yet'}</td>
            <td className="text-right space-x-1">{editor && <Btn title="Send the report right away" onClick={() => reportsApi.sendNow(ws, s.id).then((r) => { setMsg(r.ok ? `Sent: ${r.detail}` : `Not sent: ${r.detail}`); setTick((t) => t + 1); }, (e) => setMsg(e.message))}>Send now</Btn>}{owner && <Btn title="Stop sending this report" onClick={() => reportsApi.removeSchedule(ws, s.id).then(() => setTick((t) => t + 1))}>Remove</Btn>}</td></tr>
        ))}</tbody></table></div>
      )}
      {editor && links.length > 0 && (
        <>
          <h3 className="text-xs font-semibold text-slate-600">Read-only links</h3>
          <div className="table-scroll"><table className="w-full text-xs" data-testid="share-links"><tbody>{links.slice(0, 30).map((l) => (
            <tr key={l.id} className="border-t"><td className="py-1">{l.label}</td><td>{l.createdByName}</td><td>{l.active ? `expires ${new Date(l.expiresAt).toLocaleDateString()}` : l.revokedAt ? 'withdrawn' : 'expired'}</td><td>{l.views} view{l.views === 1 ? '' : 's'}</td>
              <td className="text-right">{l.active && <Btn title="Stop this link from working" onClick={() => reportsApi.revoke(ws, l.id).then(() => setTick((t) => t + 1))}>Withdraw</Btn>}</td></tr>
          ))}</tbody></table></div>
        </>
      )}
      {adding && <ScheduleDialog ws={ws} onClose={() => setAdding(false)} onDone={() => { setAdding(false); setTick((t) => t + 1); }} />}
    </section>
  );
}

function ScheduleDialog({ ws, onClose, onDone }: { ws: string; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('Weekly executive digest');
  const [audience, setAudience] = useState<Audience>('exec');
  const [cron, setCron] = useState('0 8 * * 1');
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [ids, setIds] = useState<string[]>([]);
  const [integrations, setIntegrations] = useState<Array<{ id: string; name: string; kind: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { integrationsApi.list(ws).then((l) => setIntegrations(l.map((i) => ({ id: i.id, name: i.name, kind: i.kind }))), () => undefined); }, [ws]);
  return (
    <Modal title="Schedule a digest" onClose={onClose}>
      <Field title="What your team calls this report" label="Name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <div className="grid grid-cols-1 @md:grid-cols-2 @xl:grid-cols-3 gap-2">
        <Field title="Who reads it decides how it is written" label="Audience"><select className="inp" value={audience} onChange={(e) => setAudience(e.target.value as Audience)}>{(Object.keys(AUDIENCE_LABEL) as Audience[]).map((a) => <option key={a} value={a}>{AUDIENCE_LABEL[a]}</option>)}</select></Field>
        <Field title="Minute, hour, day, month and weekday, as cron writes them" label="When (cron)"><input className="inp font-mono" value={cron} onChange={(e) => setCron(e.target.value)} /></Field>
        <Field title="The clock the schedule follows, such as Europe/Paris" label="Time zone"><input className="inp" value={timezone} onChange={(e) => setTimezone(e.target.value)} /></Field>
      </div>
      <p className="text-xs text-slate-500">"0 8 * * 1" is Mondays at 08:00. Each message has a read-only link to the full report that expires after 14 days.</p>
      <Field label="Send to">{integrations.length ? integrations.map((i) => <label title={`Send the report to ${i.name}`} key={i.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={ids.includes(i.id)} onChange={(e) => setIds(e.target.checked ? [...ids, i.id] : ids.filter((x) => x !== i.id))} />{i.name} <span className="text-xs text-slate-500">{i.kind}</span></label>) : <p className="text-sm text-slate-500">Add a Slack, Teams, email or webhook integration first (Alerts).</p>}</Field>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Send the report on this schedule from now on" variant="primary" disabled={!ids.length} onClick={() => reportsApi.createSchedule(ws, { name, audience, cron, timezone, days: 7, integrationIds: ids, includeLink: true, linkDays: 14 }).then(onDone, (e) => setError(e.message))}>Save</Btn></div>
    </Modal>
  );
}
