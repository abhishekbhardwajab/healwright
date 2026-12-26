import { useEffect, useState } from 'react';
import { siteVerdict } from '@sitecheck/types';
import { plainUrl } from '@model/plain';
import { api, insightsApi, siteCheckApi, type SiteCheck, type TestStatus } from '../api';
import { Icon } from '../icons';
import { Btn } from '../panels';
import type { Shared } from './SimpleApp';
import { Problem, ToneIcon, when, type Tone } from './parts';
import { openSimple } from './view';

/** Web tests only: shared steps and app tests are for all tools. */
export const isCheck = (t: { kind?: string; platform?: string }) => t.kind !== 'flow' && (!t.platform || t.platform === 'web');

export function Home({ s, hello }: { s: Shared; /** Offers the tour, on somebody's first visits. */ hello?: { show: () => void; hide: () => void } }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Record<string, TestStatus>>({});
  useEffect(() => {
    const load = () => insightsApi.testStatus(s.ws).then(setStatus).catch(() => {});
    void load();
    void s.reload(); // made or changed by somebody else, or in all tools
    return s.listen((m) => { if (m.t === 'runsChanged' || m.t === 'testUpdated' || (m.t === 'execution' && m.execution?.finishedAt)) { void load(); void s.reload(); } });
  }, [s.ws]);
  const tests = (s.tests ?? []).filter(isCheck);

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { const c = await siteCheckApi.start(s.ws, url); openSimple(`site/${c.id}`); } catch (x) { setError((x as Error).message); setBusy(false); }
  };
  const runNow = async (id: string) => { try { await api.run(id, {}); openSimple(`check/${id}`); } catch (x) { setError((x as Error).message); } };

  return (
    <div className="space-y-8">
      <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{s.canEdit ? 'What would you like to check?' : 'Is everything working?'}</h1>
      {hello && (
        <section className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-slate-100 px-4 py-3" aria-label="New here?" data-testid="simple-hello">
          <p className="min-w-0 flex-1 basis-60 text-sm text-slate-700">New here? We can show you around in under a minute.</p>
          <Btn title="Four short stops" onClick={hello.show} data-testid="simple-hello-show">Show me</Btn>
          <Btn title="You can still press Show me around later" onClick={hello.hide} data-testid="simple-hello-hide">No thanks</Btn>
        </section>
      )}
      {error && <Problem>{error}</Problem>}
      {s.canEdit && s.on('sitecheck') && (
        <section className="card space-y-3 p-5" aria-labelledby="site-title">
          <div>
            <h2 id="site-title" className="text-lg font-semibold text-slate-900">Check a whole website</h2>
            <p className="text-sm text-slate-600">We look for broken links, missing pictures, slow pages and more. Takes about a minute. We only look: nothing is filled in or sent.</p>
          </div>
          <form className="flex flex-wrap gap-2" onSubmit={(e) => void start(e)}>
            <input title="The address you type in your browser" className="inp !h-10 min-w-0 flex-1 basis-60 !text-sm" data-testid="site-url" aria-label="Address of the website" placeholder="example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />
            <Btn title="Look through the website now" variant="primary" type="submit" className="!h-10 !px-5 !text-sm" data-testid="site-start" disabled={busy || !url.trim()}>{busy ? 'Starting…' : 'Check it'}</Btn>
          </form>
        </section>
      )}
      {s.canEdit && (
        <section className="card flex flex-wrap items-center gap-x-6 gap-y-3 p-5" aria-labelledby="show-title">
          <div className="min-w-0 flex-1 basis-72">
            <h2 id="show-title" className="text-lg font-semibold text-slate-900">Check that something still works</h2>
            <p className="text-sm text-slate-600">Show us once how you do it, for example signing in or sending a form. From then on we do it for you and say if it stops working.</p>
          </div>
          <Btn title="Do it once while we watch" className="!h-10 !px-5 !text-sm" data-testid="show-us" onClick={() => openSimple('new')}>Show us</Btn>
        </section>
      )}

      <section className="space-y-2" aria-labelledby="mine-title" data-testid="simple-mine">
        <h2 id="mine-title" className="text-sm font-semibold text-slate-900">Your checks</h2>
        {s.tests === null ? <p className="text-sm text-slate-500">Loading…</p> : !tests.length ? <p className="text-sm text-slate-600">{s.canEdit ? 'None yet. The checks you make appear here, with a green tick or a red cross.' : 'None yet.'}</p> : (
          <ul className="card divide-y divide-slate-200" data-testid="simple-checks">
            {tests.map((t) => {
              const r = status[t.id]?.last;
              const daily = s.monitors.find((m) => m.target.kind === 'test' && m.target.testId === t.id && m.schedules.length);
              const auto = daily?.lastRun && ['passed', 'failed'].includes(daily.lastRun.status) && daily.lastRun.at > (r?.startedAt ?? 0) ? daily.lastRun : undefined;
              const at = auto?.at ?? r?.startedAt;
              const ok = auto ? auto.status === 'passed' : r ? r.outcome === 'passed' || r.outcome === 'flaky' : undefined;
              const tone: Tone = ok === undefined ? 'unknown' : ok ? 'good' : 'bad';
              return (
                <li key={t.id} className="flex items-center gap-3 px-4 py-3">
                  <ToneIcon tone={tone} />
                  <a title="See what happened the last time" href={`#/simple/check/${encodeURIComponent(t.id)}`} className="min-w-0 flex-1 hover:underline">
                    <span className="block truncate text-sm font-medium text-slate-900">{t.name}</span>
                    <span className="block text-xs text-slate-600">{ok === undefined ? 'Not checked yet' : `${ok ? 'Worked' : 'Did not work'} ${when(at!)}`}{daily?.enabled ? ', checked by itself' : ''}</span>
                  </a>
                  {s.canEdit && <Btn title="Try it right away" onClick={() => void runNow(t.id)} aria-label={`Check now: ${t.name}`}>Check now</Btn>}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {s.checks.length > 0 && (
        <section className="space-y-2" aria-labelledby="sites-title">
          <h2 id="sites-title" className="text-sm font-semibold text-slate-900">Websites you checked</h2>
          <ul className="card divide-y divide-slate-200" data-testid="simple-sites">
            {s.checks.slice(0, 5).map((c: SiteCheck) => {
              const v = siteVerdict(c);
              return (
                <li key={c.id} className="flex items-center gap-3 px-4 py-3">
                  <ToneIcon tone={c.status === 'running' ? 'busy' : v.tone} />
                  <a title="See what we found" href={`#/simple/site/${encodeURIComponent(c.id)}`} className="min-w-0 flex-1 hover:underline">
                    <span className="block truncate text-sm font-medium text-slate-900">{plainUrl(c.url)}</span>
                    <span className="block text-xs text-slate-600">{v.text}, {when(c.startedAt)}{s.checks.find((x) => x.url === c.url) === c && s.watches.some((w) => w.url === c.url) ? ', checked every week' : ''}</span>
                  </a>
                  <Icon name="next" className="text-slate-500" />
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
