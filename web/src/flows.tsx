import type { TestListItem } from '@model/testList';
import { Icon } from './icons';
import { PageHeader } from './nav';
import { useEffect, useState } from 'react';
import type { Action, TestCase } from '@model/actions';
import { describeAction } from '@model/actions';
import { api, flowsApi, type FlowSummary, type Role } from './api';
import { Btn, Field } from './panels';

/**
 * Shared steps page: reusable flows (Log in, Add to cart, Create a customer)
 * that many tests run in place. Fix the flow once and every test that uses it
 * is fixed. Flows can keep their sign-in, so later tests start signed in.
 */
export function FlowsPage({ workspace, tests, draft, refreshKey, onOpenTest, onUse, onChanged }: {
  workspace: { id: string; name: string; role: Role };
  tests: TestListItem[];
  /** The test open in the studio, if any (to insert a flow, or extract steps from). */
  draft?: { id?: string; name: string; actions: Action[] };
  refreshKey: number;
  onOpenTest: (id: string) => void;
  onUse: (flow: FlowSummary, params: Record<string, string>) => void;
  onChanged: () => void;
}) {
  const canEdit = workspace.role !== 'viewer';
  const [data, setData] = useState<{ flows: FlowSummary[]; savedSessions: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = () => flowsApi.list(workspace.id).then(setData).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [workspace.id, refreshKey]);
  const act = (fn: () => Promise<unknown>, ok?: string) => async () => {
    setError(null); setNotice(null);
    try { await fn(); if (ok) setNotice(ok); await load(); onChanged(); } catch (e) { setError((e as Error).message); }
  };
  const normal = tests.filter((t) => t.kind !== 'flow');

  return (
    <div className="page" data-testid="flows-page">
      <div className="page-body">
        <PageHeader page="flows">
          {canEdit && !!data?.savedSessions && <Btn data-testid="flows-forget" onClick={act(() => flowsApi.forgetSessions(workspace.id), 'Saved sign-ins forgotten: the next runs sign in again')} title="After a password change, or to test the sign-in itself">Forget {data.savedSessions} saved sign-in(s)</Btn>}
        </PageHeader>
        <p className="text-sm text-slate-600">
          Record common steps once (<b>Log in</b>, <b>Add a product to the cart</b>) and use them in any test. When the sign-in page changes, fix
          the shared steps once and every test that uses them is fixed. Turn on <b>Reuse sign-in</b> and only the first test of a run signs in:
          the others start already signed in, which makes a suite much faster.
        </p>
        {error && <div className="text-xs text-red-700" data-testid="flows-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-xs text-emerald-700" data-testid="flows-notice">{notice}</div>}

        {canEdit && <ExtractBox tests={normal} draft={draft} onDone={(m) => { setNotice(m); void load(); onChanged(); }} onError={setError} />}

        <div className="space-y-2" data-testid="flow-list">
          {data?.flows.map((f) => (
            <div key={f.id} className="card p-4 text-sm" data-testid="flow-row">
              <div className="flex items-center gap-2">
                <span className="empty-icon !mb-0 !size-8"><Icon name="flows" size={16} /></span>
                <span className="font-medium" data-testid="flow-name">{f.name}</span>
                <span className="text-xs text-slate-500">{f.steps} step(s)</span>
                {f.params.length > 0 && <span className="text-xs text-slate-500">· fills {f.params.map((p) => '${' + p + '}').join(', ')}</span>}
                <div className="flex-1" />
                <Btn title="Change these steps in the Recorder" onClick={() => onOpenTest(f.id)}>Open and edit</Btn>
                {canEdit && <UseButton flow={f} draft={draft} onUse={onUse} />}
              </div>
              <div className="flex flex-wrap items-center gap-4 mt-2 text-xs text-slate-600">
                <label className="flex items-center gap-1" title="After these steps pass, keep the browser's sign-in and let later tests in the same run start from it">
                  <input title="Later tests start signed in instead of signing in again" data-testid="flow-reuse" type="checkbox" disabled={!canEdit} checked={f.reuseSession} onChange={(e) => void act(() => flowsApi.update(f.id, { reuseSession: e.target.checked }))()} /> Reuse sign-in for
                </label>
                <select title="| !f.reuseSession}|How long a saved sign-in may be used" className="inp !w-24 !py-0" disabled={!canEdit || !f.reuseSession} value={f.sessionTtlMinutes ?? 15} onChange={(e) => void act(() => flowsApi.update(f.id, { sessionTtlMinutes: Number(e.target.value) }))()}>
                  {[5, 15, 30, 60, 240].map((m) => <option key={m} value={m}>{m} min</option>)}
                </select>
                <span>Used by: {f.usedBy.length ? f.usedBy.map((u, i) => <span key={u.id}>{i ? ', ' : ''}<button title="Open this test" className="text-indigo-700 underline" onClick={() => onOpenTest(u.id)}>{u.name}</button></span>) : <i>no tests yet</i>}</span>
                <div className="flex-1" />
                {canEdit && <Btn disabled={f.usedBy.length > 0} title={f.usedBy.length ? 'Remove it from the tests that use it first' : 'Make it a normal test again'} onClick={act(() => flowsApi.update(f.id, { shared: false }), `"${f.name}" is a normal test again`)}>Stop sharing</Btn>}
              </div>
            </div>
          ))}
          {data && !data.flows.length && (
            <div className="text-sm text-slate-500 border border-dashed border-slate-300 rounded-md p-4" data-testid="flows-empty">
              No shared steps yet. Pick a test above and the steps that sign in (for example steps 1 to 4), name them <b>Log in</b>, and they become shared steps.
            </div>
          )}
        </div>
        <div className="text-xs text-slate-500">
          Tip: mark a step <b>Always run</b> (Edit step) for clean-up that must happen even when the test fails, like deleting the order it created.
        </div>
      </div>
    </div>
  );
}

function UseButton({ flow, draft, onUse }: { flow: FlowSummary; draft?: { id?: string; name: string }; onUse: (f: FlowSummary, params: Record<string, string>) => void }) {
  const [open, setOpen] = useState(false);
  const [params, setParams] = useState<Record<string, string>>({});
  if (!draft || draft.id === flow.id) return null;
  if (!open) return <Btn title="Insert these steps at the end of the open test" data-testid="flow-use" variant="primary" onClick={() => (flow.params.length ? setOpen(true) : onUse(flow, {}))}>Add to “{draft.name || 'this test'}”</Btn>;
  return (
    <span className="flex items-center gap-1">
      {flow.params.map((p) => <input title={`Value for ${p} in this test. Empty uses the usual one`} key={p} className="inp !w-32" placeholder={`${p} (${flow.variables[p] ?? 'default'})`} value={params[p] ?? ''} onChange={(e) => setParams({ ...params, [p]: e.target.value })} />)}
      <Btn title="Add these shared steps to the test" variant="primary" onClick={() => { onUse(flow, Object.fromEntries(Object.entries(params).filter(([, v]) => v !== ''))); setOpen(false); }}>Add</Btn>
    </span>
  );
}

/** "Steps 1-4 of Checkout become shared steps called Log in." */
function ExtractBox({ tests, draft, onDone, onError }: { tests: TestListItem[]; draft?: { id?: string }; onDone: (m: string) => void; onError: (m: string | null) => void }) {
  const [testId, setTestId] = useState(draft?.id && tests.some((t) => t.id === draft.id) ? draft.id : '');
  const [t, setT] = useState<TestCase | null>(null);
  const version = tests.find((x) => x.id === testId)?.updatedAt;
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(1);
  const [name, setName] = useState('Log in');
  const [reuse, setReuse] = useState(true);
  // The list has no steps, so the chosen test is fetched.
  useEffect(() => {
    let current = true;
    if (t?.id !== testId) setT(null);
    if (version) api.test(testId).then((x) => { if (current) setT(x); }).catch((e) => { if (current) onError((e as Error).message); });
    return () => { current = false; };
  }, [testId, version]);
  useEffect(() => { if (t) { setFrom(1); setTo(Math.min(t.actions.length, 4)); } }, [t?.id]);
  return (
    <div className="card p-4 space-y-2" data-testid="flow-extract">
      <div className="font-medium text-sm">Make shared steps from a test</div>
      <div className="flex flex-wrap items-end gap-2">
        <Field title="The test that has the steps you want to share" label="Test"><select data-testid="extract-test" className="inp !w-56" value={testId} onChange={(e) => setTestId(e.target.value)}><option value="">choose…</option>{tests.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
        <Field title="The first step to share" label="From step"><input data-testid="extract-from" className="inp !w-16" type="number" min={1} max={t?.actions.length ?? 1} value={from} onChange={(e) => setFrom(Number(e.target.value))} /></Field>
        <Field title="The last step to share" label="to step"><input data-testid="extract-to" className="inp !w-16" type="number" min={from} max={t?.actions.length ?? 1} value={to} onChange={(e) => setTo(Number(e.target.value))} /></Field>
        <Field title="What the shared steps are called, such as Log in" label="Name"><input data-testid="extract-name" className="inp !w-44" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <label title="Sign in once and start later tests signed in" className="text-xs flex items-center gap-1.5 pb-1.5"><input type="checkbox" checked={reuse} onChange={(e) => setReuse(e.target.checked)} /> Reuse sign-in</label>
        <Btn title="Turn these steps into one block that many tests can use" data-testid="extract-go" variant="primary" disabled={!t || !name.trim()} onClick={async () => {
          onError(null);
          try { const r = await flowsApi.extract(t!.id, from - 1, to - 1, name, reuse); onDone(`Created "${r.flow.name}" from ${r.steps.length} step(s); "${t!.name}" now uses it`); setTestId(''); }
          catch (e) { onError((e as Error).message); }
        }}>Make shared steps</Btn>
      </div>
      {t && (
        <ol className="text-xs text-slate-600 list-decimal pl-5 max-h-40 overflow-auto [overflow-wrap:anywhere]">
          {t.actions.map((a, i) => <li key={a.id} className={i + 1 >= from && i + 1 <= to ? 'text-indigo-700 font-medium' : ''}>{a.name || describeAction(a)}</li>)}
        </ol>
      )}
    </div>
  );
}
