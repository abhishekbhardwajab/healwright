import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TestListItem } from '@model/testList';
import { api, connectWs, monitorsApi, siteCheckApi, teamApi, type Me, type Monitor, type SiteCheck, type SiteWatch } from '../api';
import { useWorkspaceFeatures } from '../features';
import { Icon, Logo } from '../icons';
import { ThemeMenu } from '../nav';
import { SIMPLE_STOPS } from '@features/tour';
import { Tour, useTour } from '../tour';
import { Btn } from '../panels';
import { UserMenu } from '../team';
import { CheckPage } from './CheckPage';
import { Home } from './Home';
import { RecordPage } from './RecordPage';
import { SitePage } from './SitePage';
import { setView, simpleRoute } from './view';

export type Listener = (m: any) => void;
/** What every screen of the simple view needs. */
export interface Shared {
  ws: string;
  canEdit: boolean;
  me: Me;
  on: ReturnType<typeof useWorkspaceFeatures>['on'];
  features: ReturnType<typeof useWorkspaceFeatures>['view'];
  setFeatures: ReturnType<typeof useWorkspaceFeatures>['setView'];
  tests: TestListItem[] | null;
  checks: SiteCheck[];
  watches: SiteWatch[];
  monitors: Monitor[];
  reload: () => Promise<void>;
  send: (m: unknown) => void;
  /** Live messages from the studio; returns how to stop listening. */
  listen: (fn: Listener) => () => void;
}

/**
 * healwright for people who are not testers: three things to do, in everyday
 * words. It uses the same workspace, tests and runs as all tools, so nothing
 * made here is lost when somebody switches.
 */
export function SimpleApp({ me, refreshMe }: { me: Me; refreshMe: () => Promise<unknown> }) {
  const [route, setRoute] = useState(simpleRoute);
  useEffect(() => {
    const go = () => { setRoute(simpleRoute()); document.querySelector('[data-simple-scroll]')?.scrollTo(0, 0); };
    window.addEventListener('hashchange', go);
    return () => window.removeEventListener('hashchange', go);
  }, []);
  const [picked, setPicked] = useState(() => new URLSearchParams(location.search).get('workspace') ?? localStorage.getItem('workspace') ?? 'default');
  const current = me.workspaces.find((w) => w.id === picked) ?? me.workspaces[0];
  const ws = current?.id;
  useEffect(() => { if (ws) localStorage.setItem('workspace', ws); }, [ws]);
  const canEdit = current?.role === 'editor' || current?.role === 'owner';
  const [version, setVersion] = useState(0);
  const { on, view: features, setView: setFeatures, loaded } = useWorkspaceFeatures(ws, version);

  const [tests, setTests] = useState<TestListItem[] | null>(null);
  const [checks, setChecks] = useState<SiteCheck[]>([]);
  const [watches, setWatches] = useState<SiteWatch[]>([]);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Read when it runs, not when it was made: switching a feature on and using it happen in one click.
  const now = useRef({ ws, loaded, on });
  now.current = { ws, loaded, on };
  const reload = useCallback(async () => {
    const { ws, loaded, on } = now.current;
    if (!ws || !loaded) return;
    try {
      const [t, c, m] = await Promise.all([api.tests(ws), on('sitecheck') ? siteCheckApi.list(ws) : { checks: [], watches: [] }, on('monitors') ? monitorsApi.list(ws).catch(() => []) : []]);
      if (now.current.ws !== ws) return; // switched workspace meanwhile
      setTests(t); setChecks(c.checks); setWatches(c.watches); setMonitors(m); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { setTests(null); setChecks([]); setWatches([]); setMonitors([]); }, [ws]);
  useEffect(() => { void reload(); }, [ws, loaded, features]);

  const listeners = useRef(new Set<Listener>());
  const socket = useMemo(() => connectWs((m) => {
    if (m.t === 'siteCheck' && m.check.workspaceId === now.current.ws) setChecks((all) => [m.check as SiteCheck, ...all.filter((c) => c.id !== m.check.id)].sort((a, b) => b.startedAt - a.startedAt));
    if (m.t === 'monitorRun' || m.t === 'testRemoved' || m.t === 'siteWatches') void reload();
    if (m.t === 'featuresChanged') setVersion((n) => n + 1);
    for (const fn of listeners.current) fn(m);
  }), []);
  useEffect(() => () => socket.close(), [socket]);
  const listen = useCallback((fn: Listener) => { listeners.current.add(fn); return () => { listeners.current.delete(fn); }; }, []);

  const shared: Shared | null = ws ? { ws, canEdit, me, on, features, setFeatures, tests, checks, watches, monitors, reload, send: socket.send, listen } : null;
  const tour = useTour(me.user!.id, 'simple');
  const [welcome, setWelcome] = useState(false);
  useEffect(() => { api.status().then((s) => setWelcome(!!s.welcome), () => {}); }, []);
  const tourOn = !!shared && loaded && on('simple') && on('tour');
  const startTour = () => tour.start(SIMPLE_STOPS.filter((s) => on(s.feature) && (canEdit || !s.edit)));
  const wide = route?.at === 'new' || route?.at === 'again';
  return (
    <div className="flex h-full flex-col text-slate-800" data-testid="simple-view">
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-200 px-4 py-1.5">
        <a title="Back to the first page" href="#/simple" className="flex items-center gap-2 text-sm font-semibold tracking-tight text-slate-900" aria-label="healwright, start"><Logo /> healwright</a>
        {me.workspaces.length > 1 && (
          <select title="Switch to another team's checks" className="inp !w-44" aria-label="Workspace" data-testid="simple-workspace" value={ws} disabled={wide} onChange={(e) => { setPicked(e.target.value); location.hash = '/simple'; }}>
            {me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        )}
        <div className="flex-1" />
        {tourOn && !wide && <Btn title="A short tour of this page" data-testid="simple-tour" onClick={startTour}>Show me around</Btn>}
        <Btn data-testid="show-all-tools" onClick={() => setView('full')} title="The full studio, for people who build and maintain tests">Show all tools</Btn>
        <ThemeMenu />
        {me.mode !== 'none' && <UserMenu me={me} onSignOut={() => void teamApi.logout().then(refreshMe)} />}
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto" data-simple-scroll>
        <div className={`mx-auto w-full px-5 py-8 ${wide ? 'max-w-[1400px]' : 'max-w-[800px]'}`}>
          {error && <p role="alert" className="mb-4 flex items-center gap-2 text-sm text-red-700"><Icon name="warn" /> {error}</p>}
          {!shared && <p className="text-sm text-slate-600">You are not in a workspace yet. Ask the person who set up healwright to add you.</p>}
          {shared && !loaded && <p className="text-sm text-slate-500">Loading…</p>}
          {shared && loaded && !on('simple') && (
            <div className="space-y-3"><p className="text-sm text-slate-600">The simple view is switched off in this workspace.</p><Btn title="You can come back with the switch in the top bar" variant="primary" onClick={() => setView('full')}>Show all tools</Btn></div>
          )}
          {shared && loaded && on('simple') && (
            route?.at === 'new' ? <RecordPage key={`${ws}-new`} s={shared} />
              : route?.at === 'again' ? <RecordPage key={`${ws}-${route.id}`} s={shared} testId={route.id} />
                : route?.at === 'check' ? <CheckPage key={route.id} s={shared} id={route.id} />
                  : route?.at === 'site' ? <SitePage key={route.id} s={shared} id={route.id} />
                    : <Home key={ws} s={shared} hello={tourOn && welcome && !tour.asked ? { show: startTour, hide: tour.answered } : undefined} />
          )}
        </div>
      </main>
      <Tour tour={tour} show={() => { if (route?.at !== 'home') location.hash = '/simple'; }} />
    </div>
  );
}

/** Asked once, on the first visit to an empty studio. */
export function Welcome() {
  const card = 'card flex w-full items-start gap-4 p-5 text-left hover:border-slate-400';
  return (
    <div className="flex min-h-full items-center justify-center p-5" data-testid="welcome">
      <div className="w-full max-w-[560px] space-y-5">
        <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-slate-900"><Logo /> healwright</div>
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">What brings you here?</h1>
          <p className="text-sm text-slate-600">We show you the screen that fits. You can switch at any time, and nothing gets lost.</p>
        </div>
        <button className={card} data-testid="welcome-simple" onClick={() => setView('simple')}>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-800"><Icon name="check" size={18} /></span>
          <span className="space-y-0.5"><span className="block text-sm font-semibold text-slate-900">I want to know if a website works</span><span className="block text-sm text-slate-600">Plain words and nothing to set up. No experience needed.</span></span>
        </button>
        <button className={card} data-testid="welcome-full" onClick={() => setView('full')}>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-700"><Icon name="settings" size={18} /></span>
          <span className="space-y-0.5"><span className="block text-sm font-semibold text-slate-900">I build and maintain tests</span><span className="block text-sm text-slate-600">All tools: recorder, test planner, CI, monitoring and more.</span></span>
        </button>
      </div>
    </div>
  );
}
