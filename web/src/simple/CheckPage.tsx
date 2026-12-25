import { useEffect, useState } from 'react';
import type { Execution, TestCase } from '@model/actions';
import { messageForFixer, plainAction, plainFailure, plainSeconds } from '@model/plain';
import { api, featuresApi, integrationsApi, monitorsApi, type Integration, type Monitor } from '../api';
import { Icon } from '../icons';
import { Btn, Modal } from '../panels';
import type { Shared } from './SimpleApp';
import { artifact, BackLink, MessageBox, Problem, ToneIcon, Verdict, when } from './parts';
import { openSimple } from './view';

const isLive = (e?: Execution) => e?.status === 'running' || e?.status === 'queued';

/** One check: does it work, and if not, what to do. */
export function CheckPage({ s, id }: { s: Shared; id: string }) {
  const [test, setTest] = useState<TestCase | null>(null);
  const [runs, setRuns] = useState<Execution[]>([]);
  const [pw, setPw] = useState<Awaited<ReturnType<typeof api.passwords>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  useEffect(() => {
    api.test(id).then(setTest).catch((e) => setError(/not found/i.test((e as Error).message) ? 'This check was deleted.' : (e as Error).message));
    api.passwords(id).then(setPw).catch(() => {});
    const load = () => api.executions(id).then((all) => setRuns((cur) => merge(cur, all))).catch(() => {});
    void load();
    return s.listen((m) => {
      if (m.t === 'execution' && m.execution?.testId === id) setRuns((cur) => merge(cur, [m.execution], true));
      if (m.t === 'testUpdated' && m.test?.id === id) setTest(m.test);
      if (m.t === 'runsChanged') void load();
    });
  }, [id]);
  if (!test) return <div className="space-y-4"><BackLink />{error ? <Problem>{error}</Problem> : <p className="text-sm text-slate-500">Loading…</p>}</div>;

  const act = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); } catch (e) { setError((e as Error).message); } };
  const e = runs[0];
  const live = isLive(e);
  const daily = s.monitors.find((m) => m.target.kind === 'test' && m.target.testId === id && m.schedules.length);
  const auto = daily?.lastRun;
  const autoNewer = !!auto && auto.at > (e?.startedAt ?? 0);
  const failure = e && !live && e.status !== 'passed' ? plainFailure(e, test.actions, e.triage) : undefined;
  const failedStep = failure?.step !== undefined ? e?.steps.find((x) => x.index === failure.step) : undefined;
  const lastDone = e?.steps.filter((x) => x.screenshot).at(-1);
  const shot = failedStep?.screenshot ?? lastDone?.screenshot;
  const doneSteps = e?.steps.filter((x) => ['passed', 'failed', 'skipped'].includes(x.status)).length ?? 0;
  const nav = test.actions.find((a) => a.type === 'navigate');

  return (
    <div className="space-y-6" data-testid="check-page" data-status={e?.status ?? 'never'}>
      <BackLink />
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 flex-1 basis-60 text-lg font-semibold text-slate-900 [overflow-wrap:anywhere]">{test.name}</h1>
        {s.canEdit && <Btn onClick={() => setDialog('rename')}>Rename</Btn>}
      </div>
      {error && <Problem>{error}</Problem>}

      <section className="card space-y-5 p-5">
        {!e ? <Verdict tone="unknown" title="Not checked yet" />
          : live ? <Verdict tone="busy" title="Checking now…"><p>Step {Math.min(doneSteps + 1, test.actions.length)} of {test.actions.length}</p></Verdict>
            : e.status === 'passed' ? <Verdict tone="good" title="It works"><p>Checked {when(e.startedAt)}, took {plainSeconds((e.finishedAt ?? e.startedAt) - e.startedAt)}.{e.steps.some((x) => x.healed) ? ' The page changed a little since you showed us, but we still found our way.' : ''}</p></Verdict>
              : <Verdict tone="bad" title={failure!.what}><div className="space-y-2">{failure!.saw && <p>Instead we saw: {failure!.saw}</p>}<p><b className="font-semibold text-slate-900">What to do:</b> {failure!.next}</p><p className="text-xs">Checked {when(e.startedAt)}.</p></div></Verdict>}
        {autoNewer && !live && (
          <p className="flex items-center gap-2 text-sm text-slate-700"><Icon name="calendar" /> The check that runs by itself {auto!.status === 'passed' ? 'worked' : 'did not work'} {when(auto!.at)}.{auto!.status === 'passed' ? '' : ' Press Check now to see why.'}</p>
        )}
        {s.canEdit && (
          <div className="flex flex-wrap gap-2">
            {live ? <Btn onClick={() => void act(() => api.stopRun(e!.id))}>Stop</Btn> : <Btn variant="primary" className="!h-10 !px-5 !text-sm" data-testid="check-now" onClick={() => void act(async () => { await api.run(id, {}); })}>Check now</Btn>}
            {!live && <Btn className="!h-10 !text-sm" data-testid="record-again" onClick={() => openSimple(`again/${id}`)}>Record it again</Btn>}
          </div>
        )}
        {shot && (
          <figure className="space-y-1.5">
            <a href={artifact(shot)} target="_blank" rel="noreferrer"><img src={artifact(shot)} alt={failure ? 'The page when it stopped working' : 'The page at the last step'} className="w-full rounded-md border border-slate-200" /></a>
            <figcaption className="text-xs text-slate-600">{failure ? 'The page when it stopped working' : live ? 'The page right now' : 'The page at the end'}. Click to enlarge.</figcaption>
          </figure>
        )}
      </section>

      {failure && failure.blame !== 'check' && (
        <MessageBox title="Send this to whoever looks after the website" text={messageForFixer({ name: test.name, url: nav?.type === 'navigate' ? nav.url : test.startUrl, at: e!.startedAt, actions: test.actions, failure, error: failedStep?.error })} />
      )}

      <Daily s={s} test={test} daily={daily} needsPassword={!!pw?.needed.length && !pw.remembered} />

      {pw && (pw.remembered || pw.needed.length > 0) && (
        <section className="card flex flex-wrap items-center gap-3 p-5" data-testid="password-card">
          <Icon name="lock" size={18} className="text-slate-600" />
          <p className="min-w-0 flex-1 basis-60 text-sm text-slate-700">{pw.remembered ? `The password for this check is remembered. It is only typed into ${pw.remembered.origins.map((o) => o.replace(/^https?:\/\//, '')).join(' and ')}.` : 'This check types a password that is only kept until healwright restarts. To keep it, record the check again and tick “Remember the password”.'}</p>
          {pw.remembered && s.canEdit && <Btn onClick={() => void act(async () => { await api.forgetPasswords(id); setPw(await api.passwords(id)); })}>Forget it</Btn>}
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-slate-900">What we do each time</h2>
        <ol className="card divide-y divide-slate-200" data-testid="plain-steps">
          {test.actions.map((a, i) => {
            const r = e?.steps.find((x) => x.index === i);
            const st = r?.status;
            return (
              <li key={a.id} className="flex items-center gap-3 px-4 py-2.5 text-sm text-slate-800">
                <span className="w-5 shrink-0 text-right text-xs text-slate-500 tabular-nums">{i + 1}</span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{plainAction(a)}</span>
                {st === 'passed' ? <span className="text-emerald-700"><Icon name="check" /><span className="sr-only">worked</span></span> : st === 'failed' ? <span className="flex items-center gap-1 text-xs font-medium text-red-700"><Icon name="close" /> did not work</span> : null}
              </li>
            );
          })}
        </ol>
      </section>

      {runs.length > 1 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-slate-900">Earlier</h2>
          <ul className="space-y-1.5 text-sm text-slate-700">
            {runs.slice(1, 8).map((r) => <li key={r.id} className="flex items-center gap-2"><ToneIcon tone={r.status === 'passed' ? 'good' : r.status === 'failed' ? 'bad' : 'unknown'} /> {r.status === 'passed' ? 'Worked' : r.status === 'failed' ? 'Did not work' : 'Stopped'} {when(r.startedAt)}</li>)}
          </ul>
        </section>
      )}
      {s.canEdit && <Btn variant="remove" data-testid="check-delete" onClick={() => setDialog('delete')}>Delete this check</Btn>}

      {dialog === 'rename' && <Rename name={test.name} onClose={() => setDialog(null)} onSave={(n) => void act(async () => { setTest(await api.updateTest(id, { name: n })); await s.reload(); setDialog(null); })} />}
      {dialog === 'delete' && (
        <Modal title={`Delete “${test.name}”?`} onClose={() => setDialog(null)}>
          <p className="text-sm text-slate-600">The check, its results and a remembered password are removed for everyone in this workspace. This cannot be undone.</p>
          <div className="flex justify-end gap-2"><Btn onClick={() => setDialog(null)}>Keep it</Btn><Btn variant="danger" data-testid="check-delete-yes" onClick={() => void act(async () => { if (daily) await monitorsApi.remove(s.ws, daily.id); await api.deleteTest(id); await s.reload(); openSimple(); })}>Delete</Btn></div>
        </Modal>
      )}
    </div>
  );
}

/** Newest first. A reply can be older than the live message that came before it: a finished run stays finished. */
function merge(cur: Execution[], next: Execution[], fresh = false): Execution[] {
  const m = new Map(cur.map((e) => [e.id, e]));
  for (const e of next) { const k = m.get(e.id); if (!k || fresh || isLive(k)) m.set(e.id, e); }
  return [...m.values()].sort((a, b) => b.startedAt - a.startedAt);
}

function Rename({ name, onSave, onClose }: { name: string; onSave: (n: string) => void; onClose: () => void }) {
  const [v, setV] = useState(name);
  return (
    <Modal title="Rename this check" onClose={onClose}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSave(v.trim()); }}>
        <input className="inp !h-9 !text-sm" autoFocus aria-label="Name" maxLength={200} value={v} onChange={(e) => setV(e.target.value)} />
        <div className="flex justify-end gap-2"><Btn type="button" onClick={onClose}>Cancel</Btn><Btn variant="primary" type="submit" disabled={!v.trim()}>Save</Btn></div>
      </form>
    </Modal>
  );
}

/** "Check it every day": a monitor underneath, with nothing to configure but the time. */
function Daily({ s, test, daily, needsPassword }: { s: Shared; test: TestCase; daily?: Monitor; needsPassword: boolean }) {
  const [time, setTime] = useState('08:00');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [possible, setPossible] = useState<boolean | null>(null);
  const [places, setPlaces] = useState<Integration[]>([]);
  const [tell, setTell] = useState<string[]>([]);
  useEffect(() => {
    api.status().then((st) => setPossible(!!st.monitors?.enabled && st.monitors.local !== false)).catch(() => setPossible(false));
    if (s.on('alerts') && s.canEdit) integrationsApi.list(s.ws).then((l) => setPlaces(l.filter((x) => x.enabled))).catch(() => {});
  }, [s.ws]);
  if (!possible) return null;
  const on = s.on('monitors');
  const mayTurnOn = !!s.features?.canChange;
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(null); try { await fn(); await s.reload(); setOpen(false); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const start = () => act(async () => {
    if (!on) s.setFeatures(await featuresApi.set(s.ws, { monitors: true }));
    const [h, m] = time.split(':').map(Number);
    await monitorsApi.create(s.ws, {
      name: `Every day: ${test.name}`.slice(0, 100), target: { kind: 'test', testId: test.id }, load: { iterations: 1, concurrency: 1, intervalMs: 0, timeoutMs: 120_000 }, locations: ['local'],
      schedules: [{ cron: `${m} ${h} * * *`, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }], notify: tell.map((integrationId) => ({ integrationId, when: 'change' as const })), enabled: true,
    });
  });
  if (daily && on) {
    const [m, h] = daily.schedules[0].cron.split(' ');
    const simple = /^\d+$/.test(m) && /^\d+$/.test(h);
    return (
      <section className="card flex flex-wrap items-center gap-3 p-5" data-testid="daily-on">
        <Icon name="calendar" size={18} className="text-slate-600" />
        <div className="min-w-0 flex-1 basis-60 text-sm text-slate-700">
          <p className="font-medium text-slate-900">{simple ? `Checked every day at ${h.padStart(2, '0')}:${m.padStart(2, '0')}` : 'Checked by itself'}</p>
          <p>{daily.notify.length ? 'We send a message when it stops working, and when it works again.' : 'You see the result here and on the start page.'} healwright has to be running at that time.</p>
          {error && <p role="alert" className="text-red-700">{error}</p>}
        </div>
        {s.canEdit && <Btn disabled={busy} data-testid="daily-stop" onClick={() => void act(() => monitorsApi.remove(s.ws, daily.id))}>Stop this</Btn>}
      </section>
    );
  }
  if (!s.canEdit) return null;
  return (
    <section className="card space-y-3 p-5" data-testid="daily-off">
      <div className="flex flex-wrap items-center gap-3">
        <Icon name="calendar" size={18} className="text-slate-600" />
        <div className="min-w-0 flex-1 basis-60 text-sm"><p className="font-medium text-slate-900">Check this every day</p><p className="text-slate-600">{on || mayTurnOn ? 'We do it by ourselves at the time you choose.' : 'Ask an owner of this workspace to switch on “Synthetic monitors” under Features first.'}</p></div>
        {(on || mayTurnOn) && !open && <Btn data-testid="daily-open" onClick={() => setOpen(true)}>Choose a time</Btn>}
      </div>
      {open && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void start(); }}>
          {needsPassword && <Problem>This check types a password we do not remember, so it would fail by itself. Record it again and tick “Remember the password” first.</Problem>}
          <label className="flex items-center gap-2 text-sm text-slate-800">Every day at <input type="time" required className="inp !h-9 !w-32 !text-sm" data-testid="daily-time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
          {places.length > 0 ? (
            <fieldset className="space-y-1.5"><legend className="mb-1 text-sm text-slate-800">Tell us when it stops working:</legend>
              {places.map((p) => <label key={p.id} className="flex items-center gap-2 text-sm text-slate-800"><input type="checkbox" checked={tell.includes(p.id)} onChange={(e) => setTell(e.target.checked ? [...tell, p.id] : tell.filter((x) => x !== p.id))} /> {p.name}</label>)}
            </fieldset>
          ) : <p className="text-xs text-slate-600">You see the result on the start page. To also get a message, set up email, Slack or Teams once: Show all tools, then Alerts.</p>}
          <p className="text-xs text-slate-600">healwright has to be running at that time.{on ? '' : ' This also switches on “Synthetic monitors” for this workspace.'}</p>
          {error && <Problem>{error}</Problem>}
          <div className="flex gap-2"><Btn variant="primary" type="submit" data-testid="daily-start" disabled={busy || needsPassword || !time}>Check it every day</Btn><Btn type="button" onClick={() => setOpen(false)}>Cancel</Btn></div>
        </form>
      )}
    </section>
  );
}
