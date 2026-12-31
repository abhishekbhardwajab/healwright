import type { TestListItem } from '@model/testList';
import { Icon } from './icons';
import { useEffect, useMemo, useState } from 'react';
import { describeAction, type Action, type ActionType, type Execution, type StepResult, type TestCase } from '@model/actions';
import type { ErrorKind, ExceptionPolicy, ExceptionRule, HandledException, RecoveryStep } from '@exceptions/types';
import { PageHeader } from './nav';
import { api, exceptionsApi, type ExceptionCatalog, type ExplainResult, type Role } from './api';
import { Btn } from './panels';

let seq = 0;
const newId = () => `exc-${Date.now().toString(36)}-${++seq}`;

const ACTION_LABEL: Record<ExceptionRule['action'], string> = {
  retry: 'Retry the step', continue: 'Continue (warning only)', fail: 'Fail now, no retries', 'pass-up': 'Pass up to the next level',
};
const RECOVERY_LABEL: Record<RecoveryStep['do'], string> = {
  dismissOverlays: 'Close popups and banners', click: 'Click an element if present', pressKey: 'Press a key', reload: 'Reload the page',
  goBack: 'Go back', navigate: 'Open a URL', waitForLoad: 'Wait for the page to load', wait: 'Wait', runFlow: 'Run shared steps',
};
const STEP_TYPES: ActionType[] = ['navigate', 'click', 'fill', 'select', 'check', 'press', 'hover', 'assert', 'wait', 'api', 'mcp', 'snapshot', 'useFlow', 'tap', 'swipe', 'dragTo', 'setInputFiles', 'reload', 'goBack'];
const LEVELS = [
  { id: 'step', label: 'Step', hint: 'Rules on one step' },
  { id: 'group', label: 'Group', hint: 'Rules on a shared-steps step, and the shared steps\' own rules' },
  { id: 'test', label: 'Test', hint: 'Rules for every step of one test' },
  { id: 'run', label: 'Run', hint: 'Rules given for one run (CLI --exceptions)' },
  { id: 'workspace', label: 'Workspace', hint: 'Rules for every test in this workspace' },
  { id: 'builtin', label: 'Built-in', hint: 'healwright\'s own handlers' },
  { id: 'default', label: 'Default', hint: 'Retry the step once (step retries)' },
];

/** Ready-made rules people add most. */
const TEMPLATES: Array<{ id: string; label: string; rule: Omit<ExceptionRule, 'id'> }> = [
  { id: 'optional', label: 'Optional element: continue', rule: { name: 'Optional element: continue if missing', match: { kinds: ['element-not-found'], target: '' }, action: 'continue' } },
  { id: 'popup', label: 'Close a popup, then retry', rule: { name: 'Close the promo popup and retry', match: { kinds: ['element-blocked', 'element-not-ready'] }, action: 'retry', retries: 2, recovery: [{ do: 'click', selector: 'role=button[name="Close"]' }, { do: 'dismissOverlays' }] } },
  { id: 'signin', label: 'Signed out: sign in again', rule: { name: 'Signed out: run Log in, then retry', match: { url: '/login', kinds: ['element-not-found', 'element-not-ready'] }, action: 'retry', retries: 1, recovery: [{ do: 'runFlow', flowId: '' }] } },
  { id: 'backoff', label: 'Network errors: back off and retry', rule: { name: 'Network error: retry with back-off', match: { kinds: ['network', 'server-error'] }, action: 'retry', retries: 3, delayMs: 2000 } },
  { id: 'reload', label: 'Stuck page: reload and retry', rule: { name: 'Stuck page: reload and retry', match: { kinds: ['timeout'] }, action: 'retry', retries: 1, recovery: [{ do: 'reload' }, { do: 'waitForLoad', state: 'networkidle' }] } },
  { id: 'failfast', label: 'Server error: fail at once', rule: { name: 'Server error: fail at once with a screenshot', match: { kinds: ['server-error'] }, action: 'fail', screenshot: true } },
];

/**
 * Exceptions page: what happens when a step fails, at every level. Rules are
 * tried from the most specific (the step) to the most general (the workspace),
 * then healwright's built-in handlers, then the default retry. The first rule
 * that matches decides: retry (after recovery steps), continue, fail at once,
 * or pass the error up.
 */
export function ExceptionsPage({ workspace, tests, currentTestId, onSaved, onOpenTest }: {
  workspace: { id: string; name: string; role: Role };
  tests: TestListItem[];
  currentTestId?: string;
  onSaved: (t: TestCase) => void;
  onOpenTest: (id: string) => void;
}) {
  const canEdit = workspace.role !== 'viewer';
  const [catalog, setCatalog] = useState<ExceptionCatalog | null>(null);
  const [scope, setScope] = useState<'workspace' | 'test'>('workspace');
  const [policy, setPolicy] = useState<ExceptionPolicy>({ rules: [] });
  const [dirty, setDirty] = useState(false);
  const [testId, setTestId] = useState(currentTestId ?? '');
  const [stepIdx, setStepIdx] = useState<number | ''>('');
  const test = tests.find((t) => t.id === testId);
  const [testDraft, setTestDraft] = useState<TestCase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const flows = tests.filter((t) => t.kind === 'flow');

  useEffect(() => { exceptionsApi.catalog().then(setCatalog).catch((e) => setError((e as Error).message)); }, []);
  useEffect(() => { exceptionsApi.get(workspace.id).then((p) => { setPolicy(p); setDirty(false); }).catch((e) => setError((e as Error).message)); }, [workspace.id]);
  useEffect(() => {
    let current = true;
    setStepIdx(''); setDirty(false);
    if (!test) setTestDraft(null);
    else api.test(testId).then((t) => { if (current) setTestDraft(t); }).catch((e) => { if (current) setError((e as Error).message); });
    return () => { current = false; };
  }, [testId, test?.updatedAt]);
  useEffect(() => { setNotice(null); setError(null); }, [scope, testId]);

  const saveWorkspace = async () => {
    setError(null);
    try { const p = await exceptionsApi.save(workspace.id, policy); setPolicy(p); setDirty(false); setNotice('Saved. Every run in this workspace uses these rules, in the studio and (with the downloaded file) in CI.'); }
    catch (e) { setError((e as Error).message); }
  };
  const saveTest = async () => {
    if (!testDraft) return;
    setError(null);
    try {
      const t = await api.updateTest(testDraft.id, { exceptions: testDraft.exceptions ?? null as never, actions: testDraft.actions });
      onSaved(t); setTestDraft(structuredClone(t)); setDirty(false);
      setNotice('Saved with the test. The rules travel with it: exported files and CI runs use them too.');
    } catch (e) { setError((e as Error).message); }
  };
  const download = () => {
    const blob = new Blob([JSON.stringify({ rules: policy.rules, builtins: policy.builtins, unexpectedDialogs: policy.unexpectedDialogs, maxHandledPerRun: policy.maxHandledPerRun }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'healwright.exceptions.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const step = testDraft && stepIdx !== '' ? testDraft.actions[stepIdx] : undefined;
  const testRules = step ? step.onError ?? [] : testDraft?.exceptions ?? [];
  const setTestRules = (rules: ExceptionRule[]) => {
    if (!testDraft) return;
    const r = rules.length ? rules : undefined;
    if (step) setTestDraft({ ...testDraft, actions: testDraft.actions.map((a, i) => (i === stepIdx ? { ...a, onError: r } as Action : a)) });
    else setTestDraft({ ...testDraft, exceptions: r });
    setDirty(true);
  };
  const isFlowish = scope === 'test' && (step ? step.type === 'useFlow' : testDraft?.kind === 'flow');

  return (
    <div className="page" data-testid="exceptions-page">
      <div className="page-body">
        <PageHeader page="exceptions">
          {scope === 'workspace' && <Btn data-testid="exc-download" onClick={download} title="Use it in CI: healwright run --exceptions healwright.exceptions.json">Download for CI</Btn>}
        </PageHeader>
        <p className="text-sm text-slate-600">
          When a step fails, healwright works out what kind of error it is and asks each level in turn, from the most specific to the most general.
          The first rule that matches decides: <b>retry</b> (after recovery steps such as closing a popup or signing in again), <b>continue</b> with a warning,
          <b> fail</b> at once, or <b>pass it up</b> to the next level.
        </p>
        <ol className="flex flex-wrap items-center gap-1 text-xs" data-testid="exc-levels" aria-label="Order the levels are tried in">
          {LEVELS.map((l, i) => (
            <li key={l.id} className="flex items-center gap-1">
              <span title={l.hint} className={`px-2 py-1 rounded-md border ${(scope === 'workspace' && l.id === 'workspace') || (scope === 'test' && (step ? (step.type === 'useFlow' ? l.id === 'group' : l.id === 'step') : l.id === 'test')) ? 'bg-slate-900 text-white border-slate-900' : 'bg-white border-slate-300 text-slate-700'}`}>{l.label}</span>
              {i < LEVELS.length - 1 && <span aria-hidden className="text-slate-500">→</span>}
            </li>
          ))}
        </ol>
        <div className="tabs" role="tablist">
          {(['workspace', 'test'] as const).map((s) => (
            <button title={s === 'workspace' ? 'Rules for every test in this workspace' : 'Rules for one test or one of its steps'} key={s} role="tab" aria-selected={scope === s} data-testid={`exc-tab-${s}`} onClick={() => setScope(s)}
              className="tab">
              {s === 'workspace' ? `Workspace rules (${policy.rules.length})` : 'Test and step rules'}
            </button>
          ))}
        </div>
        {error && <div className="text-xs text-red-700" data-testid="exc-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-xs text-emerald-700" data-testid="exc-notice">{notice}</div>}

        {scope === 'workspace' && catalog && (
          <div className="space-y-3">
            <RuleList rules={policy.rules} onChange={(rules) => { setPolicy({ ...policy, rules }); setDirty(true); }} canEdit={canEdit} catalog={catalog} flows={flows} allowFlowScope />
            <section className="card p-4 space-y-2" data-testid="exc-builtins">
              <h2 className="text-sm font-semibold text-slate-800">Built-in handlers</h2>
              <p className="text-xs text-slate-500">Tried after every rule above, before the default retry.</p>
              <div className="table-scroll"><table className="w-full text-xs">
                <tbody>
                  {catalog.builtins.map((b) => {
                    const on = policy.builtins?.[b.id] ?? b.defaultOn;
                    return (
                      <tr key={b.id} className="border-t border-slate-100 align-top" data-testid="exc-builtin">
                        <td className="py-1.5 w-8"><input title={b.description} type="checkbox" aria-label={b.name} data-testid={`builtin-${b.id.replace('builtin:', '')}`} disabled={!canEdit} checked={on}
                          onChange={(e) => { setPolicy({ ...policy, builtins: { ...policy.builtins, [b.id]: e.target.checked } }); setDirty(true); }} /></td>
                        <td className="py-1.5 pr-3 font-medium w-72">{b.name}{!b.defaultOn && <span className="ml-1 text-3xs text-slate-500">(off by default)</span>}</td>
                        <td className="py-1.5 text-slate-600">{b.description}<span className="ml-1 text-slate-500">({b.platforms.join(', ')})</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
              <div className="flex flex-wrap items-center gap-3 text-xs pt-1">
                <label title="How to answer a pop-up message nobody expected" className="flex items-center gap-1">Unexpected alert / confirm dialogs:
                  <select className="inp !w-28 !text-xs" data-testid="exc-dialogs" disabled={!canEdit} value={policy.unexpectedDialogs ?? 'dismiss'} onChange={(e) => { setPolicy({ ...policy, unexpectedDialogs: e.target.value as 'dismiss' | 'accept' }); setDirty(true); }}>
                    <option value="dismiss">dismiss</option><option value="accept">accept</option>
                  </select>
                </label>
                <label className="flex items-center gap-1" title="After this many retried or continued errors, every further error in the run fails (stops endless loops)">Most errors handled per run:
                  <input type="number" className="inp !w-20 !text-xs" min={0} max={catalog.limits.maxHandledPerRun} disabled={!canEdit} value={policy.maxHandledPerRun ?? catalog.limits.defaultHandledPerRun}
                    onChange={(e) => { setPolicy({ ...policy, maxHandledPerRun: Number(e.target.value) }); setDirty(true); }} />
                </label>
              </div>
            </section>
            {canEdit && <div className="flex justify-end"><Btn title="Keep these rules for every test in this workspace" data-testid="exc-save" variant="primary" disabled={!dirty} onClick={() => void saveWorkspace()}>Save workspace rules</Btn></div>}
          </div>
        )}

        {scope === 'test' && catalog && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm">Test</span>
              <select title="The test to set rules for" data-testid="exc-test" className="inp !w-72" value={testId} onChange={(e) => setTestId(e.target.value)}>
                <option value="">choose a test…</option>
                {tests.map((t) => <option key={t.id} value={t.id}>{t.kind === 'flow' ? 'Shared steps: ' : ''}{t.name}{t.exceptions?.length || t.hasStepRules ? ' (has rules)' : ''}</option>)}
              </select>
              {testDraft && (
                <>
                  <span className="text-sm">Rules for</span>
                  <select title="Set rules for the whole test or for one step" data-testid="exc-step" className="inp !w-80" value={stepIdx} onChange={(e) => setStepIdx(e.target.value === '' ? '' : Number(e.target.value))}>
                    <option value="">the whole test ({testDraft.exceptions?.length ?? 0})</option>
                    {testDraft.actions.map((a, i) => <option key={a.id} value={i}>Step {i + 1}: {(a.name || describeAction(a)).slice(0, 60)}{a.onError?.length ? ` (${a.onError.length})` : ''}</option>)}
                  </select>
                  <Btn title="Open it in the Recorder" onClick={() => onOpenTest(testDraft.id)}>Open the test</Btn>
                </>
              )}
            </div>
            {testDraft && (
              <>
                <p className="text-xs text-slate-500" data-testid="exc-scope-help">
                  {step ? (step.type === 'useFlow'
                    ? `Group rules: they apply to every step inside "${step.flowName}" in this test. Set "applies to: the whole shared steps" to retry the group as one.`
                    : 'Step rules: tried first, only for this step.')
                    : testDraft.kind === 'flow' ? 'Rules of these shared steps: they apply to their steps in every test that uses them.' : 'Test rules: tried for every step of this test, after the step\'s own rules and before the workspace rules.'}
                </p>
                <RuleList rules={testRules} onChange={setTestRules} canEdit={canEdit} catalog={catalog} flows={flows.filter((f) => f.id !== testDraft.id)} allowFlowScope={isFlowish} />
                {canEdit && <div className="flex justify-end"><Btn title="Keep these rules with this test" data-testid="exc-save-test" variant="primary" disabled={!dirty} onClick={() => void saveTest()}>Save with the test</Btn></div>}
                <LastRunExceptions testId={testDraft.id} test={testDraft} refreshKey={testDraft.updatedAt} />
              </>
            )}
          </div>
        )}
        {catalog && <TryIt workspaceId={workspace.id} catalog={catalog} policy={scope === 'workspace' && dirty ? policy : undefined} test={scope === 'test' ? testDraft ?? undefined : undefined} stepIdx={scope === 'test' && stepIdx !== '' ? stepIdx : undefined} />}
      </div>
    </div>
  );
}

/** Editable list of rules for one level. */
function RuleList({ rules, onChange, canEdit, catalog, flows, allowFlowScope }: {
  rules: ExceptionRule[]; onChange: (r: ExceptionRule[]) => void; canEdit: boolean; catalog: ExceptionCatalog; flows: TestListItem[]; allowFlowScope?: boolean;
}) {
  const edit = (i: number, patch: Partial<ExceptionRule>) => onChange(rules.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const move = (i: number, d: number) => { const j = i + d; if (j < 0 || j >= rules.length) return; const next = [...rules]; [next[i], next[j]] = [next[j], next[i]]; onChange(next); };
  return (
    <section className="space-y-2" data-testid="exc-rules">
      {rules.map((r, i) => (
        <RuleCard key={r.id} rule={r} index={i} count={rules.length} canEdit={canEdit} catalog={catalog} flows={flows} allowFlowScope={allowFlowScope}
          onChange={(p) => edit(i, p)} onRemove={() => onChange(rules.filter((_, k) => k !== i))} onMove={(d) => move(i, d)} />
      ))}
      {!rules.length && <div className="bg-white border border-dashed border-slate-300 rounded-md p-3 text-xs text-slate-500" data-testid="exc-empty">No rules at this level: errors go on to the next level. Add one, or start from a template.</div>}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <Btn title="Say which error to look for and what to do then" data-testid="exc-add" onClick={() => onChange([...rules, { id: newId(), name: 'New rule', match: {}, action: 'retry', retries: 1 }])}>+ Add rule</Btn>
          {TEMPLATES.map((t) => <Btn title={`Add a ready-made rule: ${t.label}`} key={t.id} data-testid={`exc-template-${t.id}`} onClick={() => onChange([...rules, { ...structuredClone(t.rule), id: newId() }])}>+ {t.label}</Btn>)}
        </div>
      )}
    </section>
  );
}

function RuleCard({ rule: r, index, count, canEdit, catalog, flows, allowFlowScope, onChange, onRemove, onMove }: {
  rule: ExceptionRule; index: number; count: number; canEdit: boolean; catalog: ExceptionCatalog; flows: TestListItem[]; allowFlowScope?: boolean;
  onChange: (p: Partial<ExceptionRule>) => void; onRemove: () => void; onMove: (d: number) => void;
}) {
  const m = r.match;
  const setMatch = (p: Partial<ExceptionRule['match']>) => onChange({ match: Object.fromEntries(Object.entries({ ...m, ...p }).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))) });
  const toggleKind = (k: ErrorKind) => setMatch({ kinds: m.kinds?.includes(k) ? m.kinds.filter((x) => x !== k) : [...(m.kinds ?? []), k] });
  const rec = r.recovery ?? [];
  const setRec = (next: RecoveryStep[]) => onChange({ recovery: next.length ? next : undefined });
  return (
    <div className={`bg-white border rounded-md p-3 space-y-2 text-xs ${r.disabled ? 'opacity-60 border-slate-200' : 'border-slate-300'}`} data-testid="exc-rule">
      <div className="flex items-center gap-2">
        <input title="Switch this rule on or off" type="checkbox" aria-label="Rule on" disabled={!canEdit} checked={!r.disabled} onChange={(e) => onChange({ disabled: !e.target.checked || undefined })} />
        <span className="text-slate-500 font-mono">{index + 1}</span>
        <input title="What this rule is called in results" data-testid="exc-name" className="inp !text-sm font-medium flex-1" disabled={!canEdit} value={r.name} onChange={(e) => onChange({ name: e.target.value })} />
        {canEdit && <>
          <button className="px-1 text-slate-500 disabled:opacity-30" title="Try earlier" disabled={index === 0} onClick={() => onMove(-1)}>↑</button>
          <button className="px-1 text-slate-500 disabled:opacity-30" title="Try later" disabled={index === count - 1} onClick={() => onMove(1)}>↓</button>
          <button className="px-1 text-red-600" title="Remove" data-testid="exc-remove" onClick={onRemove} aria-label="Remove"><Icon name="close" /></button>
        </>}
      </div>
      <div className="grid @3xl:grid-cols-2 gap-3">
        <fieldset className="space-y-1.5">
          <legend className="font-semibold text-slate-700">When</legend>
          <div className="flex flex-wrap gap-1" data-testid="exc-kinds">
            {catalog.kinds.map((k) => (
              <button key={k.kind} type="button" disabled={!canEdit} title={k.hint} aria-pressed={!!m.kinds?.includes(k.kind)} data-kind={k.kind} onClick={() => toggleKind(k.kind)}
                className={`px-1.5 py-0.5 rounded-md border text-2xs ${m.kinds?.includes(k.kind) ? 'bg-slate-900 text-white border-slate-900' : 'bg-white border-slate-300 text-slate-600'}`}>{k.label}</button>
            ))}
          </div>
          {!m.kinds?.length && <div className="text-2xs text-slate-500">No kind picked: any kind of error.</div>}
          <label title="Only errors with this text" className="flex items-center gap-1"><span className="w-20">Error text</span><input data-testid="exc-message" className="inp font-mono !text-xs" disabled={!canEdit} placeholder='contains… or /regex/i' value={m.message ?? ''} onChange={(e) => setMatch({ message: e.target.value })} /></label>
          <label title="Only steps on this element" className="flex items-center gap-1"><span className="w-20">Element</span><input data-testid="exc-target" className="inp !text-xs" disabled={!canEdit} placeholder="name or selector contains…" value={m.target ?? ''} onChange={(e) => setMatch({ target: e.target.value })} /></label>
          <label title="Only on pages with this address" className="flex items-center gap-1"><span className="w-20">Page URL</span><input className="inp font-mono !text-xs" disabled={!canEdit} placeholder="/checkout or /regex/" value={m.url ?? ''} onChange={(e) => setMatch({ url: e.target.value })} /></label>
          <label title="Only these kinds of steps. Hold Ctrl or Cmd to pick several" className="flex items-center gap-1"><span className="w-20">Step types</span>
            <select multiple className="inp !text-xs h-16" disabled={!canEdit} value={m.stepTypes ?? []} onChange={(e) => setMatch({ stepTypes: [...e.target.selectedOptions].map((o) => o.value as ActionType) })}>
              {STEP_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
          {allowFlowScope && (
            <label title="Handle one step, or repeat the whole group" className="flex items-center gap-1"><span className="w-20">Applies to</span>
              <select data-testid="exc-applies" className="inp !text-xs" disabled={!canEdit} value={r.appliesTo ?? 'step'} onChange={(e) => onChange({ appliesTo: e.target.value === 'flow' ? 'flow' : undefined })}>
                <option value="step">each step inside</option><option value="flow">the whole shared steps (retry the group)</option>
              </select>
            </label>
          )}
        </fieldset>
        <fieldset className="space-y-1.5">
          <legend className="font-semibold text-slate-700">Then</legend>
          <select title="What to do when the error happens" data-testid="exc-action" className="inp !text-xs" disabled={!canEdit} value={r.action} onChange={(e) => onChange({ action: e.target.value as ExceptionRule['action'], ...(e.target.value === 'retry' ? { retries: r.retries ?? 1 } : {}) })}>
            {Object.entries(ACTION_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          {r.action === 'retry' && (
            <div className="flex flex-wrap items-center gap-2">
              <label title="How often to try again" className="flex items-center gap-1">up to <input data-testid="exc-retries" type="number" min={1} max={catalog.limits.maxRetries} className="inp !w-14 !text-xs" disabled={!canEdit} value={r.retries ?? 1} onChange={(e) => onChange({ retries: Number(e.target.value) })} /> times</label>
              <label className="flex items-center gap-1" title="Doubles on each retry">waiting <input type="number" min={0} step={250} className="inp !w-20 !text-xs" disabled={!canEdit} value={r.delayMs ?? 0} onChange={(e) => onChange({ delayMs: Number(e.target.value) || undefined })} /> ms</label>
              <label title="What to do when every try failed" className="flex items-center gap-1">then <select className="inp !w-32 !text-xs" disabled={!canEdit} value={r.whenExhausted ?? 'fail'} onChange={(e) => onChange({ whenExhausted: e.target.value === 'fail' ? undefined : e.target.value as 'continue' })}>
                <option value="fail">fail</option><option value="continue">continue</option><option value="pass-up">pass up</option></select></label>
            </div>
          )}
          <div className="space-y-1" data-testid="exc-recovery">
            <div className="text-slate-600">{r.action === 'retry' ? 'Before retrying:' : 'First:'}</div>
            {rec.map((s, k) => (
              <div key={k} className="flex items-center gap-1">
                <span className="w-44">{RECOVERY_LABEL[s.do]}</span>
                {s.do === 'click' && <input title="The element to click before trying again" className="inp font-mono !text-xs" disabled={!canEdit} value={s.selector} placeholder='text=No thanks' onChange={(e) => setRec(rec.map((x, j) => (j === k ? { do: 'click', selector: e.target.value } : x)))} />}
                {s.do === 'pressKey' && <input title="The key to press before trying again" className="inp !w-28 !text-xs" disabled={!canEdit} value={s.key} onChange={(e) => setRec(rec.map((x, j) => (j === k ? { do: 'pressKey', key: e.target.value } : x)))} />}
                {s.do === 'navigate' && <input title="The page to open before trying again" className="inp font-mono !text-xs" disabled={!canEdit} value={s.url} onChange={(e) => setRec(rec.map((x, j) => (j === k ? { do: 'navigate', url: e.target.value } : x)))} />}
                {s.do === 'wait' && <><input title="How long to wait, in milliseconds" type="number" className="inp !w-20 !text-xs" disabled={!canEdit} value={s.ms} onChange={(e) => setRec(rec.map((x, j) => (j === k ? { do: 'wait', ms: Number(e.target.value) } : x)))} /> ms</>}
                {s.do === 'waitForLoad' && <select title="What to wait for before trying again" className="inp !w-36 !text-xs" disabled={!canEdit} value={s.state ?? 'load'} onChange={(e) => setRec(rec.map((x, j) => (j === k ? { do: 'waitForLoad', state: e.target.value as 'load' } : x)))}><option value="load">load</option><option value="domcontentloaded">DOM ready</option><option value="networkidle">network idle</option></select>}
                {s.do === 'runFlow' && (
                  <select title="The shared steps to run before trying again" data-testid="exc-flow" className="inp !text-xs" disabled={!canEdit} value={s.flowId} onChange={(e) => setRec(rec.map((x, j) => (j === k ? { do: 'runFlow', flowId: e.target.value, flowName: flows.find((f) => f.id === e.target.value)?.name } : x)))}>
                    <option value="">pick shared steps…</option>
                    {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                  </select>
                )}
                {canEdit && <button className="text-red-600 px-1" title="Remove" onClick={() => setRec(rec.filter((_, j) => j !== k))} aria-label="Remove"><Icon name="close" /></button>}
              </div>
            ))}
            {canEdit && rec.length < catalog.limits.recoveryPerRule && (
              <select title="Something to do before trying again, such as closing a pop-up" data-testid="exc-add-recovery" className="inp !w-56 !text-xs" value="" onChange={(e) => {
                const d = e.target.value as RecoveryStep['do'];
                const fresh: RecoveryStep = d === 'click' ? { do: 'click', selector: '' } : d === 'pressKey' ? { do: 'pressKey', key: 'Escape' } : d === 'navigate' ? { do: 'navigate', url: '' } : d === 'wait' ? { do: 'wait', ms: 1000 } : d === 'runFlow' ? { do: 'runFlow', flowId: flows[0]?.id ?? '' } : d === 'waitForLoad' ? { do: 'waitForLoad', state: 'load' } : { do: d } as RecoveryStep;
                setRec([...rec, fresh]);
              }}>
                <option value="">+ add a recovery step…</option>
                {catalog.recoveries.map((d) => <option key={d} value={d}>{RECOVERY_LABEL[d]}</option>)}
              </select>
            )}
          </div>
          <label title="Keep a picture of the page at the moment it went wrong" className="flex items-center gap-1"><input type="checkbox" disabled={!canEdit} checked={!!r.screenshot} onChange={(e) => onChange({ screenshot: e.target.checked || undefined })} /> Save a screenshot when this rule handles an error</label>
        </fieldset>
      </div>
    </div>
  );
}

/** Paste an error, see which level and rule would handle it. */
function TryIt({ workspaceId, catalog, policy, test, stepIdx }: { workspaceId: string; catalog: ExceptionCatalog; policy?: ExceptionPolicy; test?: TestCase; stepIdx?: number }) {
  const [errorText, setErrorText] = useState('locator.click: Timeout 10000ms exceeded.\n  - <div class="cookie-banner">…</div> intercepts pointer events');
  const [stepType, setStepType] = useState<ActionType>('click');
  const [target, setTarget] = useState('');
  const [res, setRes] = useState<ExplainResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const kindLabel = useMemo(() => Object.fromEntries(catalog.kinds.map((k) => [k.kind, k.label])), [catalog]);
  const go = async () => {
    setErr(null);
    try {
      setRes(await exceptionsApi.explain(workspaceId, { error: errorText, stepType, target, ...(policy ? { policy } : {}), ...(test && !test.id.startsWith('draft') ? { testId: test.id } : {}), ...(stepIdx !== undefined ? { stepIndex: stepIdx } : {}) }));
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <section className="card p-4 space-y-2 text-xs" data-testid="exc-try">
      <h2 className="text-sm font-semibold text-slate-800">Try an error</h2>
      <p className="text-slate-500">Paste an error from a run to see how it is classified and which rule handles it{test ? ` in "${test.name}" (saved version)` : ''}. Nothing runs.</p>
      <textarea title="Paste an error message to see which rule would handle it" data-testid="exc-try-error" className="inp font-mono !text-xs h-16" value={errorText} onChange={(e) => setErrorText(e.target.value)} />
      <div className="flex flex-wrap items-center gap-2">
        {stepIdx === undefined && <label title="The kind of step the error happened in" className="flex items-center gap-1">Step type <select className="inp !w-32 !text-xs" value={stepType} onChange={(e) => setStepType(e.target.value as ActionType)}>{STEP_TYPES.map((t) => <option key={t}>{t}</option>)}</select></label>}
        {stepIdx === undefined && <label title="The name of the element the step was looking for" className="flex items-center gap-1">Element <input className="inp !w-44 !text-xs" value={target} placeholder="e.g. Accept cookies" onChange={(e) => setTarget(e.target.value)} /></label>}
        <Btn title="Show which rule would act and what it would do" data-testid="exc-try-btn" onClick={() => void go()}>Explain</Btn>
      </div>
      {err && <div className="text-red-700"><Icon name="warn" /> {err}</div>}
      {res && (
        <div className="space-y-1" data-testid="exc-try-result">
          <div>Classified as: {res.kinds.map((k) => <span key={k} className="mr-1 px-1.5 rounded-md bg-slate-100">{kindLabel[k] ?? k}</span>)}</div>
          <div data-testid="exc-try-decision" className="font-medium">
            Decided by the {res.decision.level === 'builtin' ? 'built-in' : res.decision.level} level: "{res.decision.ruleName}" → {res.decision.action}
            {res.decision.recovery.length ? ` after: ${res.decision.recovery.map((s) => RECOVERY_LABEL[s.do].toLowerCase()).join(', ')}` : ''}
            {res.decision.passedUp.length ? ` (passed up by: ${res.decision.passedUp.join(', ')})` : ''}
          </div>
          <ol className="list-decimal ml-5 text-slate-600">
            {res.levels.map((l) => (
              <li key={l.level + l.source}>{l.source}: {l.rules.map((r) => <span key={r.id} className={`mr-1 ${r.matches ? (r.id === res.decision.ruleId ? 'text-emerald-700 font-semibold' : 'text-indigo-700') : 'text-slate-500 line-through'}`}>{r.name}</span>)}</li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

/** What the exception chain did in the test's last run. */
function LastRunExceptions({ testId, test, refreshKey }: { testId: string; test: TestCase; refreshKey: number }) {
  const [ex, setEx] = useState<Execution | null>(null);
  useEffect(() => { api.executions(testId).then((list) => setEx(list[0] ?? null)).catch(() => {}); }, [testId, refreshKey]);
  if (!ex) return null;
  const rows: Array<{ label: string; h: HandledException }> = [];
  const walk = (steps: StepResult[], actions: Action[], prefix: string) => steps.forEach((s) => {
    const a = actions[s.index];
    const label = `${prefix}${s.index + 1}${a ? ` ${(a.name || describeAction(a)).slice(0, 50)}` : ''}`;
    for (const h of s.exceptions ?? []) rows.push({ label, h });
    if (s.children && a?.type === 'useFlow') walk(s.children, a.steps ?? [], `${prefix}${s.index + 1}.`);
  });
  walk(ex.steps, test.actions, '');
  return (
    <section className="card p-4 text-xs space-y-1" data-testid="exc-last-run">
      <h2 className="text-sm font-semibold text-slate-800">Last run ({ex.status}, {new Date(ex.startedAt).toLocaleString()})</h2>
      {!rows.length ? <p className="text-slate-500">No errors were handled in the last run.</p> : (
        <div className="table-scroll"><table className="w-full">
          <thead><tr className="text-left text-slate-500"><th>Step</th><th>Error</th><th>Handled by</th><th>Then</th><th>Recovery</th></tr></thead>
          <tbody>
            {rows.map(({ label, h }, i) => (
              <tr key={i} className="border-t border-slate-100 align-top">
                <td className="pr-2 py-1">{label}</td>
                <td className="pr-2 text-red-700" title={h.error}>{h.kinds.join(', ')}</td>
                <td className="pr-2">{h.source}: {h.ruleName}</td>
                <td className="pr-2">{h.outcome}</td>
                <td className="text-slate-600">{h.recovery?.join('; ')}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </section>
  );
}
