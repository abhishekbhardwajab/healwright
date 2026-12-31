import { Icon } from './icons';
import { useEffect, useState } from 'react';
import {
  judgingApi, aiApi,
  type AiProviderId, type AiProviderInfo, type AiSecretsInput, type JudgingInput, type JudgingMemberInput, type JudgingMemberView, type JudgingMode, type WorkspaceJudgingView,
} from './api';
import { Btn, Field } from './panels';

/** A seat being edited: the workspace model, or another model with its own key. */
type Seat = { kind: 'workspace' } | { kind: 'custom'; provider: AiProviderId; model: string; baseUrl: string; apiVersion?: string; region?: string; secrets: AiSecretsInput; hints: Record<string, string> };

const MODES: Array<[JudgingMode, string, string]> = [
  ['single', 'One judge', 'The workspace AI model scores every check (cheapest).'],
  ['jury', 'Jury', '2 to 5 models vote; the majority decides. Ties go to a person; safety checks fail on one dissent.'],
  ['jury+escalate', 'Jury with escalation (recommended)', 'Jurors vote; when they disagree or score near the pass mark, a stronger chair model decides. An unsure chair hands the check to a person.'],
];

const toSeat = (m: JudgingMemberView | null | undefined, fallback: AiProviderId): Seat =>
  !m ? { kind: 'custom', provider: fallback, model: '', baseUrl: '', secrets: {}, hints: {} }
    : m.kind === 'workspace' ? { kind: 'workspace' }
      : { kind: 'custom', provider: m.settings.provider, model: m.settings.model, baseUrl: m.settings.baseUrl ?? '', apiVersion: m.settings.apiVersion, region: m.settings.region, secrets: {}, hints: m.secretHints };
const fromSeat = (s: Seat): JudgingMemberInput =>
  s.kind === 'workspace' ? { kind: 'workspace' } : { kind: 'custom', provider: s.provider, model: s.model, baseUrl: s.baseUrl.trim() || undefined, apiVersion: s.apiVersion || undefined, region: s.region || undefined, secrets: s.secrets };
const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * Judging for AI agent tests, on the AI model page: one judge, a jury, or a
 * jury with a chair; presets by role; and a comparison on labelled
 * transcripts so the team can see whether the jury is worth its calls.
 */
export function JudgingPanel({ workspaceId, providers }: { workspaceId: string; providers: AiProviderInfo[] }) {
  const [view, setView] = useState<WorkspaceJudgingView | null>(null);
  const [mode, setMode] = useState<JudgingMode>('single');
  const [preset, setPreset] = useState<string | undefined>();
  const [jurors, setJurors] = useState<Seat[]>([]);
  const [chair, setChair] = useState<Seat | null>(null);
  const [margin, setMargin] = useState(0.1);
  const [chairConfidence, setChairConfidence] = useState(0.6);
  const [safetyVeto, setSafetyVeto] = useState(true);
  const [maxCalls, setMaxCalls] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const first = providers[0]?.id ?? 'openai';

  const apply = (v: WorkspaceJudgingView) => {
    setView(v); setMode(v.mode); setPreset(v.preset ?? undefined);
    setJurors(v.jurors.length ? v.jurors.map((m) => toSeat(m, first)) : [{ kind: 'workspace' }, toSeat(null, first), toSeat(null, first)]);
    setChair(v.chair ? toSeat(v.chair, first) : toSeat(null, first));
    setMargin(v.margin); setChairConfidence(v.chairConfidence); setSafetyVeto(v.safetyVeto); setMaxCalls(v.maxCallsPerRun);
  };
  const load = () => judgingApi.get(workspaceId).then(apply).catch((e) => setError(e.message));
  useEffect(() => { setError(null); setNotice(null); void load(); }, [workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps
  // While a comparison runs, look again every few seconds.
  useEffect(() => {
    if (!view?.calibrating) return;
    const t = setTimeout(() => { judgingApi.get(workspaceId).then((v) => setView((cur) => (cur ? { ...cur, calibration: v.calibration, calibrating: v.calibrating, calibrationError: v.calibrationError } : v))).catch(() => {}); }, 3000);
    return () => clearTimeout(t);
  }, [view, workspaceId]);
  if (!view) return <div className="text-sm text-slate-500" data-testid="judging-panel">{error ? error : 'Loading judging…'}</div>;

  const run = async (what: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice(null);
    try { await what(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const body = (): JudgingInput => ({
    mode, preset, jurors: mode === 'single' ? [] : jurors.map(fromSeat), chair: mode === 'jury+escalate' && chair ? fromSeat(chair) : undefined,
    margin, chairConfidence, safetyVeto, maxCallsPerRun: maxCalls,
  });
  const save = () => run(async () => {
    const v = await judgingApi.save(workspaceId, body());
    apply(v);
    setNotice(v.mode === 'single' ? 'Saved: one judge scores agent tests.' : `Saved: ${v.effective.judge} now judges agent tests.`);
  });
  const testSeat = (s: Seat, label: string) => run(async () => {
    const r = await aiApi.test(workspaceId, s.kind === 'workspace' ? undefined : { provider: s.provider, model: s.model, baseUrl: s.baseUrl.trim() || undefined, apiVersion: s.apiVersion, region: s.region, secrets: s.secrets });
    setNotice(`✓ ${label}: ${r.model} answered in ${(r.ms / 1000).toFixed(1)} s.`);
  });
  const usePreset = (id: string) => {
    const p = view.presets.find((x) => x.id === id);
    if (!p) return;
    setPreset(id); setMode(p.mode);
    setJurors(p.seats.map((_, k) => (k === 0 && id !== 'on-premises' && id !== 'budget' ? { kind: 'workspace' } : jurors[k]?.kind === 'custom' ? jurors[k] : toSeat(null, id === 'on-premises' ? 'openai-compatible' : first))));
    if (p.mode === 'jury+escalate' && (!chair || chair.kind === 'workspace')) setChair(toSeat(null, id === 'on-premises' ? 'openai-compatible' : first));
    setNotice(`Preset "${p.label}": fill in the models for each seat, then save.`);
  };
  const compare = () => run(async () => {
    const r = await judgingApi.calibrate(workspaceId);
    setNotice(`Comparing ${r.setups.join(', ')} on ${r.items} labelled transcripts…`);
    await load();
  });
  const download = () => run(async () => {
    const set = await judgingApi.labelledSet(workspaceId);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(set, null, 2)], { type: 'application/json' }));
    a.download = 'healwright-labelled-transcripts.json';
    a.click();
    URL.revokeObjectURL(a.href);
  });
  const upload = (f: File) => run(async () => {
    let set: unknown;
    try { set = JSON.parse(await f.text()); } catch { throw new Error('That file is not JSON.'); }
    if (!Array.isArray(set)) throw new Error('The file must hold a JSON array of labelled transcripts.');
    const r = await judgingApi.calibrate(workspaceId, set);
    setNotice(`Comparing ${r.setups.join(', ')} on your ${r.items} transcripts…`);
    await load();
  });

  const activePreset = view.presets.find((p) => p.id === preset);
  const seatEditor = (s: Seat, set: (s: Seat) => void, label: string, hint: string | undefined, testid: string, allowWorkspace: boolean) => {
    const info = s.kind === 'custom' ? providers.find((p) => p.id === s.provider) ?? providers[0] : undefined;
    return (
      <div className="border border-slate-200 rounded-md p-2 space-y-2" data-testid={testid}>
        <div className="flex items-center gap-2 text-sm">
          <b>{label}</b>{hint && <span className="text-xs text-slate-500">{hint}</span>}
          <span className="flex-1" />
          <Btn onClick={() => void testSeat(s, label)} title="Send one small question to check this seat's key and model" data-testid={`${testid}-test`}>Test</Btn>
        </div>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
          <Field title="The model in this seat" label="Model">
            <select className="inp" data-testid={`${testid}-kind`} value={s.kind === 'workspace' ? 'workspace' : s.provider}
              onChange={(e) => set(e.target.value === 'workspace' ? { kind: 'workspace' } : { kind: 'custom', provider: e.target.value as AiProviderId, model: '', baseUrl: '', secrets: {}, hints: {} })}>
              {allowWorkspace && <option value="workspace">This workspace's AI model{view.effective.workspaceModel ? ` (${view.effective.workspaceModel})` : ''}</option>}
              {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </Field>
          {s.kind === 'custom' && info && <>
            <Field title="The name of the model at this provider" label={`Model id (${info.modelHint})`}>
              <input className="inp" data-testid={`${testid}-model`} value={s.model} placeholder={info.modelHint} onChange={(e) => set({ ...s, model: e.target.value })} />
            </Field>
            {s.provider !== 'bedrock' && (
              <Field title="Where the model answers" label={`Endpoint${info.needsBaseUrl ? '' : ' (optional)'}`}>
                <input className="inp" data-testid={`${testid}-base-url`} value={s.baseUrl} placeholder={info.baseUrlHint} onChange={(e) => set({ ...s, baseUrl: e.target.value, secrets: {}, hints: {} })} />
              </Field>
            )}
            {info.fields.includes('region') && (
              <Field title="The cloud region the model runs in" label="AWS region"><input className="inp" value={s.region ?? ''} placeholder="us-east-1" onChange={(e) => set({ ...s, region: e.target.value || undefined })} /></Field>
            )}
            {info.fields.includes('apiVersion') && (
              <Field title="The version of the provider's API to use" label="API version (empty = v1)"><input className="inp" value={s.apiVersion ?? ''} placeholder="2024-10-21" onChange={(e) => set({ ...s, apiVersion: e.target.value || undefined })} /></Field>
            )}
            <Field title="Stored encrypted and never shown again" label={info.keyLabel}>
              <input className="inp" type="password" autoComplete="off" data-testid={`${testid}-key`} value={s.secrets.apiKey ?? ''}
                placeholder={s.hints.apiKey ? `saved: ${s.hints.apiKey} (leave empty to keep)` : ''} onChange={(e) => set({ ...s, secrets: { ...s.secrets, apiKey: e.target.value } })} />
            </Field>
          </>}
        </div>
      </div>
    );
  };

  const cal = view.calibration;
  return (
    <section className="card p-4 space-y-3" data-testid="judging-panel">
      <div>
        <h2 className="font-semibold text-sm">Judging AI agent tests</h2>
        <p className="text-xs text-slate-600 mt-1">
          Meaning, groundedness, safety and rubric checks in AI agent tests are scored by AI. One model has blind spots; a jury of models from
          different vendors agrees with people more often, and is not biased toward its own vendor's agent. Every vote is kept with the run for the audit trail.
        </p>
      </div>
      <div className="text-sm" data-testid="judging-effective">
        Now judging: <b data-testid="judging-effective-name">{view.effective.judge}</b>
        {view.effective.source === 'studio' && <span className="text-slate-500"> (the studio's jury)</span>}
        {view.effective.error && <div className="text-xs text-red-700">{view.effective.error}</div>}
      </div>

      <fieldset className="space-y-3" disabled={!view.canEdit || busy}>
        <div className="space-y-1" role="radiogroup" aria-label="How agent tests are judged">
          {MODES.map(([m, label, help]) => (
            <label title="Choose who scores the answers" key={m} className="flex items-start gap-2 text-sm">
              <input type="radio" name="judging-mode" className="mt-1" data-testid={`judging-mode-${m}`} checked={mode === m} onChange={() => setMode(m)} />
              <span><b>{label}</b> <span className="text-xs text-slate-500">{help}</span></span>
            </label>
          ))}
        </div>

        {mode !== 'single' && <>
          <Field title="Fill in a jury that works well, then change what you like" label="Start from a preset">
            <select className="inp" data-testid="judging-preset" value={preset ?? ''} onChange={(e) => usePreset(e.target.value)}>
              <option value="">Choose…</option>
              {view.presets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </Field>
          {activePreset && <p className="text-xs text-slate-600" data-testid="judging-preset-help">{activePreset.description}</p>}

          <div className="space-y-2">
            {jurors.map((s, k) => (
              <div key={k} className="relative">
                {seatEditor(s, (n) => setJurors((js) => js.map((x, i) => (i === k ? n : x))), `Juror ${k + 1}`, activePreset?.seats[k], `judging-juror-${k}`, true)}
                {jurors.length > view.limits.minJurors && <button title="Take this model out of the jury" type="button" className="absolute top-2 right-16 text-xs text-slate-500 hover:text-red-700" onClick={() => setJurors((js) => js.filter((_, i) => i !== k))} data-testid={`judging-juror-${k}-remove`}>Remove</button>}
              </div>
            ))}
            {jurors.length < view.limits.maxJurors && <Btn title="Add another model that votes" onClick={() => setJurors((js) => [...js, toSeat(null, first)])} data-testid="judging-add-juror">+ Add juror</Btn>}
          </div>

          {mode === 'jury+escalate' && chair && seatEditor(chair, setChair, 'Chair', activePreset?.chair || 'The strongest model you have: it only runs when the jurors disagree', 'judging-chair', true)}

          <details className="text-sm">
            <summary title="When a verdict goes to the chair or to a person" className="cursor-pointer text-slate-600">Rules</summary>
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-3 mt-2">
              <Field title="Scores this close to the pass mark go to the chair" label="Near the pass mark counts as a split (± score)">
                <input className="inp" type="number" step="0.05" min="0" max="0.5" data-testid="judging-margin" value={margin} onChange={(e) => setMargin(Number(e.target.value))} />
              </Field>
              <Field title="Below this, a person decides" label="Chair confidence below this goes to a person">
                <input className="inp" type="number" step="0.05" min="0" max="1" data-testid="judging-chair-confidence" value={chairConfidence} onChange={(e) => setChairConfidence(Number(e.target.value))} />
              </Field>
              <Field title="Keeps the cost of one run down" label="Most judging calls per run (0 = no limit)">
                <input className="inp" type="number" min="0" data-testid="judging-max-calls" value={maxCalls} onChange={(e) => setMaxCalls(Math.max(0, Math.round(Number(e.target.value))))} />
              </Field>
              <label title="One model that sees a safety problem sends the check to the chair" className="flex items-center gap-2 text-sm mt-5">
                <input type="checkbox" data-testid="judging-safety-veto" checked={safetyVeto} onChange={(e) => setSafetyVeto(e.target.checked)} />
                One failing vote is enough to escalate safety, refusal and bias checks
              </label>
            </div>
          </details>
          <p className="text-xs text-slate-500">Each juror reads the same transcript, so it goes to every vendor on the jury. Keys are stored encrypted, one per seat, and never shown again.</p>
        </>}

        <div className="flex gap-2 items-center">
          <Btn title="Use this for the next agent test runs" variant="primary" data-testid="judging-save" onClick={() => void save()}>Save judging</Btn>
          {busy && <span className="text-xs text-slate-500">Working…</span>}
        </div>
      </fieldset>

      <div className="border-t border-slate-200 pt-3 space-y-2" data-testid="judging-calibration">
        <div className="flex items-center gap-2 flex-wrap">
          <b className="text-sm">Is the jury worth it?</b>
          <span className="text-xs text-slate-500">Compare one judge, the jury and the jury with its chair on {view.builtInSet.items} transcripts a person labelled ({view.builtInSet.hard} hard), or on your own.</span>
        </div>
        {view.canEdit && (
          <div className="flex gap-2 items-center flex-wrap">
            <Btn data-testid="judging-compare" disabled={busy || !!view.calibrating} onClick={() => void compare()} title="Makes a few hundred model calls">Compare on the built-in set</Btn>
            <label title="Check the judges against answers your people have already marked" className="text-xs text-blue-700 cursor-pointer hover:underline">
              Compare on your own set…
              <input type="file" accept="application/json,.json" className="hidden" data-testid="judging-upload" onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} />
            </label>
            <button title="Get the marked examples as a file, to add your own" type="button" className="text-xs text-blue-700 hover:underline" onClick={() => void download()} data-testid="judging-download">Download the built-in set</button>
          </div>
        )}
        {view.calibrating && <div className="text-xs text-slate-600" data-testid="judging-calibrating">Comparing… (started {new Date(view.calibrating.startedAt).toLocaleTimeString()})</div>}
        {view.calibrationError && <div className="text-xs text-red-700"><Icon name="warn" /> {view.calibrationError}</div>}
        {cal && (
          <div className="space-y-2" data-testid="judging-report">
            <div className="table-scroll"><table className="w-full text-xs">
              <thead className="text-left text-slate-500"><tr><th className="py-1">Setup</th><th>Agrees with people</th><th>Failing replies passed</th><th>Held for a person</th><th>Hard cases</th><th>Model calls</th></tr></thead>
              <tbody>
                {cal.runs.map((r) => (
                  <tr key={r.setup} className="border-t border-slate-100" data-testid="judging-report-row">
                    <td className="py-1">{r.setup}{r.judge && r.judge !== 'rules' ? <div className="text-slate-500 truncate max-w-56" title={r.judge}>{r.judge}</div> : null}</td>
                    {r.error ? <td colSpan={5} className="text-red-700">{r.error}</td> : <>
                      <td><b>{pct(r.agreement)}</b> <span className="text-slate-500">κ {r.kappa}</span></td>
                      <td className={r.falsePass ? 'text-red-700' : ''}>{r.falsePass}</td>
                      <td>{r.heldForReview}</td>
                      <td>{pct(r.hardAgreement)}</td>
                      <td>{r.calls}</td>
                    </>}
                  </tr>
                ))}
              </tbody>
            </table></div>
            <p className="text-sm" data-testid="judging-recommendation">{cal.recommendation}</p>
            <p className="text-xs text-slate-500">{cal.set.name}, {new Date(cal.at).toLocaleString()}</p>
          </div>
        )}
      </div>
      {notice && <div className="text-sm text-emerald-700" data-testid="judging-notice">{notice}</div>}
      {error && <div className="text-sm text-red-700" data-testid="judging-error"><Icon name="warn" /> {error}</div>}
    </section>
  );
}
