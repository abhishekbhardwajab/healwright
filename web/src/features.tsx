import { Icon } from './icons';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { AREAS, featureDef, FEATURES, type FeatureId, type FeatureState, type WorkspaceFeaturesView } from '@features/catalog';
import { featuresApi, type Workspace } from './api';
import { PageHeader, type Page } from './nav';
import { Btn } from './panels';

/** Whether a feature is on in the open workspace. */
export type FeatureCheck = (id: FeatureId) => boolean;

const FeatureContext = createContext<FeatureCheck>(() => true);
export const FeatureProvider = FeatureContext.Provider;
export const useFeatures = () => useContext(FeatureContext);

/** The switch behind each page. Pages that are not listed are always there. */
export const PAGE_FEATURE: Partial<Record<Page, FeatureId>> = {
  start: 'start', tour: 'tour', planner: 'planner', scripts: 'scripts', dashboard: 'dashboard', ci: 'ci', bugs: 'bugs', environments: 'environments', flows: 'flows', data: 'data',
  network: 'network', grid: 'grid', exceptions: 'exceptions', defects: 'defects', logs: 'logs', monitors: 'monitors', ai: 'ai', agents: 'agents', readiness: 'readiness', mcp: 'mcp', export: 'export',
};

/**
 * The open workspace's switches. Until they are loaded, optional features
 * count as off, so nothing flashes up and disappears. If they cannot be
 * loaded everything shows: the server still refuses what is off.
 */
export function useWorkspaceFeatures(workspaceId: string | undefined, version: number) {
  const [state, setState] = useState<{ ws: string; view: WorkspaceFeaturesView | 'unknown' } | null>(null);
  useEffect(() => {
    if (!workspaceId) return;
    let alive = true;
    featuresApi.get(workspaceId).then((view) => alive && setState({ ws: workspaceId, view }), () => alive && setState({ ws: workspaceId, view: 'unknown' }));
    return () => { alive = false; };
  }, [workspaceId, version]);
  const current = state && state.ws === workspaceId ? state.view : null;
  const view = current === 'unknown' ? null : current;
  const on = useCallback<FeatureCheck>((id) => {
    if (current === 'unknown') return true;
    if (!current) return !!featureDef(id)?.always;
    return !!current.features.find((f) => f.id === id)?.on;
  }, [current]);
  const setView = useCallback((v: WorkspaceFeaturesView) => { if (workspaceId) setState({ ws: workspaceId, view: v }); }, [workspaceId]);
  return { on, view, loaded: !workspaceId || !!current, setView };
}

/** Shown when a link or bookmark leads to a page whose feature is off. */
export function FeatureOff({ id, view, workspace, onChanged, onFeatures }: {
  id: FeatureId; view: WorkspaceFeaturesView | null; workspace: Workspace; onChanged: (v: WorkspaceFeaturesView) => void; onFeatures: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const f = featureDef(id)!;
  const s = view?.features.find((x) => x.id === id);
  return (
    <div className="page" data-testid="feature-off">
      <div className="max-w-xl mx-auto mt-10 card p-6 space-y-3 text-sm">
        <h1 className="text-lg font-semibold">{f.label} is off</h1>
        <p className="text-slate-600">{f.blurb}</p>
        <p className="text-slate-600">{s?.unavailable ? 'It is turned off for this whole server, by whoever runs it.'
          : view?.canChange ? 'Turn it on for everyone in this workspace, or see all features.' : 'A workspace owner can turn it on.'}</p>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <div className="flex gap-2">
          {view?.canChange && !s?.unavailable && <Btn title="Turn it on for everyone in this workspace" variant="primary" data-testid="feature-off-enable" onClick={() => featuresApi.set(workspace.id, { [id]: true }).then(onChanged, (e) => setError(e.message))}>Turn it on</Btn>}
          <Btn title="See every feature and whether it is on" onClick={onFeatures}>All features</Btn>
        </div>
      </div>
    </div>
  );
}

const names = (ids: FeatureId[]) => ids.map((id) => featureDef(id)!.label).join(' and ');

/** Every feature with its switch. Owners change them for the whole workspace; everyone else can look. */
export function FeaturesPage({ workspace, view, onChanged }: { workspace: Workspace; view: WorkspaceFeaturesView | null; onChanged: (v: WorkspaceFeaturesView) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const save = async (p: Promise<WorkspaceFeaturesView>) => {
    setBusy(true); setError(null);
    try { onChanged(await p); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const byId = new Map(view?.features.map((f) => [f.id, f]));
  const count = view?.features.filter((f) => f.on).length ?? 0;
  const isDefault = !!view?.features.every((f) => f.chosen === f.default || featureDef(f.id)!.server || f.unavailable);
  return (
    <div className="page" data-testid="features-page">
      <div className="page-body">
        <PageHeader page="features">
          {view && <span className="text-xs text-slate-500" data-testid="features-count">{count} of {view.features.length} on</span>}
          {view?.canChange && !isDefault && (confirmReset
            ? <span className="flex items-center gap-2 text-xs">Undo every change?<Btn title="Your choices are replaced by the suggested ones" variant="danger" data-testid="features-reset-confirm" disabled={busy} onClick={() => { setConfirmReset(false); void save(featuresApi.reset(workspace.id)); }}>Use defaults</Btn><Btn onClick={() => setConfirmReset(false)}>Cancel</Btn></span>
            : <Btn title="Undo every change on this page" data-testid="features-reset" disabled={busy} onClick={() => setConfirmReset(true)}>Back to defaults</Btn>)}
        </PageHeader>
        <p className="text-sm text-slate-600">
          {view && !view.canChange ? 'These are the features this workspace uses. Only a workspace owner can change them.'
            : 'Changes apply to everyone in this workspace. Turning a feature off hides it and keeps its data, and tests that already use it still run.'}
        </p>
        {error && <p role="alert" className="text-sm text-red-700" data-testid="features-error"><Icon name="warn" /> {error}</p>}
        {view && AREAS.map((area) => (
          <section key={area.id} aria-labelledby={`area-${area.id}`} className="card">
            <h2 id={`area-${area.id}`} className="px-4 py-2 font-semibold text-sm border-b border-slate-100">{area.label}</h2>
            <ul className="divide-y divide-slate-100">
              {FEATURES.filter((f) => f.area === area.id && byId.has(f.id)).map((f) => (
                <FeatureRow key={f.id} id={f.id} state={byId.get(f.id)!} canChange={view.canChange} busy={busy}
                  onSwitch={(v) => void save(featuresApi.set(workspace.id, { [f.id]: v }))} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

function FeatureRow({ id, state, canChange, busy, onSwitch }: { id: FeatureId; state: FeatureState; canChange: boolean; busy: boolean; onSwitch: (on: boolean) => void }) {
  const f = featureDef(id)!;
  const fixed = f.always ? 'Always on' : f.server ? `${state.on ? 'On' : 'Off'}, set by the server` : state.unavailable ? 'Off on this server' : undefined;
  const checked = state.chosen;
  return (
    <li className="px-4 py-3 flex items-start gap-4" data-testid={`feature-${id}`} data-on={state.on}>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium" id={`feature-${id}-label`}>{f.label}</div>
        <p className="text-xs text-slate-600">{f.blurb}</p>
        {!state.chosen && !fixed && !!f.needs?.length && <p className="text-xs text-slate-500">Turning it on also turns on {names(f.needs)}.</p>}
        {!!state.waitingFor?.length && !fixed && <p className="text-xs text-amber-800" data-testid={`feature-${id}-waiting`}>Not working yet: it needs {names(state.waitingFor)}.</p>}
        {state.setup && <p className="text-xs text-amber-800">{state.setup}</p>}
        {!state.chosen && !fixed && f.whenOff && <p className="text-xs text-slate-500">While off: {f.whenOff}</p>}
      </div>
      {fixed ? <span className="text-xs text-slate-500 text-right @lg:whitespace-nowrap max-w-24 @lg:max-w-none pt-0.5">{fixed}</span> : (
        <button title={`${checked ? 'Turn off' : 'Turn on'} for everyone in this workspace`} role="switch" aria-checked={checked} aria-labelledby={`feature-${id}-label`} data-testid={`switch-${id}`} disabled={!canChange || busy} onClick={() => onSwitch(!checked)}
          className={`relative mt-0.5 w-9 h-5 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed ${canChange ? '' : 'opacity-60'} ${checked ? 'bg-slate-900' : 'bg-slate-300'}`}>
          <span aria-hidden className={`absolute top-0.5 left-0.5 w-4 h-4 shadow-sm rounded-full bg-white transition-transform ${checked ? 'translate-x-4' : ''}`} />
        </button>
      )}
    </li>
  );
}
