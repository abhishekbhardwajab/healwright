import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Action, Assertion, ElementTarget, Execution, ExecutionOptions, HealProposal, TestCase } from '@model/actions';
import { api, connectWs, teamApi, type ActivityEvent, type Comment, type EditProposal, type Me } from './api';
import { BrowserView } from './BrowserView';
import { AiPanel, AssertionFields, Btn, CodePanel, Field, Modal, ResultsPanel, StepEditor, StepsPanel } from './panels';
import { Dashboard } from './dashboard';
import { parseCsv, rowLabel } from '@data/csv';
import { GENERATORS } from '@data/generators';
import { IntegrationsModal } from './integrations';
import { ActivityPanel, AuthScreen, CommentsPanel, PeopleModal, ShareModal, TeamModal, TokensModal, UserMenu, WorkspaceSwitcher } from './team';

type Draft = Pick<TestCase, 'name' | 'actions' | 'variables' | 'dataRows'> & { id?: string };
const EMPTY: Draft = { name: 'Untitled test', actions: [], variables: {} };
const newStepId = () => `step-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** Works out who is signed in (or shows sign-in), then renders the studio. */
export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refreshMe = useCallback(() => teamApi.me().then((m) => { setMe(m); setError(null); }).catch((e) => setError(e.message)), []);
  useEffect(() => {
    void refreshMe();
    const onSignedOut = () => void refreshMe();
    window.addEventListener('hw-signed-out', onSignedOut);
    return () => window.removeEventListener('hw-signed-out', onSignedOut);
  }, [refreshMe]);
  if (!me) return <div className="p-6 text-sm text-slate-500">{error ? `Cannot reach the studio: ${error}` : 'Loading…'}</div>;
  if (!me.user && me.mode === 'none') {
    return <div className="p-6 text-sm text-slate-700">This studio is protected by an access token. Open it with the link that includes <code>?token=…</code>.</div>;
  }
  if (!me.user) return <AuthScreen me={me} onSignedIn={refreshMe} />;
  return <Studio key={me.user.id} me={me} refreshMe={refreshMe} />;
}

function Studio({ me, refreshMe }: { me: Me; refreshMe: () => Promise<unknown> }) {
  // --- team: workspace, role, comments, activity ---
  const params = new URLSearchParams(location.search);
  const dashParam = params.get('dashboard');
  // Deep link from the Chrome extension: ?workspace=<id>&test=<id> opens a saved recording.
  const linkedTest = useRef(params.get('test'));
  const [workspaceId, setWorkspaceId] = useState<string>(() => dashParam || params.get('workspace') || localStorage.getItem('workspace') || 'default');
  const [view, setView] = useState<'studio' | 'dashboard'>(dashParam !== null ? 'dashboard' : 'studio');
  const [runsVersion, setRunsVersion] = useState(0);
  const current = me.workspaces.find((w) => w.id === workspaceId) ?? me.workspaces[0];
  const role = current?.role;
  const canEdit = role === 'editor' || role === 'owner';
  const [comments, setComments] = useState<Comment[]>([]);
  const [commentStep, setCommentStep] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [activityScope, setActivityScope] = useState<'test' | 'workspace'>('workspace');
  const [dialog, setDialog] = useState<'team' | 'people' | 'tokens' | 'share' | 'alerts' | null>(null);
  const teamRef = useRef({ workspaceId: current?.id, draftId: undefined as string | undefined, scope: activityScope });

  const [tests, setTests] = useState<TestCase[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [viewport, setViewport] = useState({ width: 1280, height: 800 });
  const [mode, setMode] = useState('off');
  // Live browser mode: record in a real, visible browser window instead of the streamed view.
  const [liveAvailable, setLiveAvailable] = useState(false);
  const [liveWanted, setLiveWanted] = useState(() => localStorage.getItem('liveBrowser') === '1');
  const [sessionLive, setSessionLive] = useState(false);
  const [windowClosed, setWindowClosed] = useState(false);
  const [url, setUrl] = useState(`${location.origin}/fixtures/login.html`);
  const [tabs, setTabs] = useState<{ alias: string; url: string }[]>([]);
  const [activeTab, setActiveTab] = useState('page');
  const [panel, setPanel] = useState<'steps' | 'code' | 'results' | 'ai' | 'comments' | 'activity'>('steps');
  const [aiStatus, setAiStatus] = useState<{ enabled: boolean; model: string | null }>({ enabled: false, model: null });
  const [aiBusy, setAiBusy] = useState(false);
  const [proposal, setProposal] = useState<EditProposal | null>(null);
  const [code, setCode] = useState('');
  const [executions, setExecutions] = useState<Record<string, Execution>>({});
  const [currentExec, setCurrentExec] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [pick, setPick] = useState<{ target: ElementTarget; snapshot: any; pageAlias: string; url: string; insertAt?: number } | null>(null);
  const [pageAssert, setPageAssert] = useState(false);
  const [selectOpen, setSelectOpen] = useState<{ target: ElementTarget; options: { value: string; label: string; selected: boolean; disabled: boolean }[]; multiple: boolean; pageAlias: string } | null>(null);
  const [chooser, setChooser] = useState<{ id: string; multiple: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runOpts, setRunOpts] = useState<ExecutionOptions>({ stepTimeoutMs: 10000, stepRetries: 1, continueOnFailure: false, screenshots: 'every-step' });
  const [log, setLog] = useState<string[]>([]);
  const frameSink = useRef<(d: string) => void>(() => {});
  const sessionRef = useRef<string | null>(null);
  sessionRef.current = sessionId;
  teamRef.current = { workspaceId: current?.id, draftId: draft.id, scope: activityScope };
  const refreshTestsRef = useRef<() => void>(() => {});

  const ws = useMemo(() => connectWs((m) => {
    const sid = sessionRef.current;
    if (m.t === 'frame' && m.sessionId === sid) frameSink.current(m.data);
    else if (m.t === 'actions' && m.sessionId === sid) setDraft((d) => ({ ...d, actions: m.actions }));
    else if (m.t === 'url' && m.sessionId === sid) setUrl(m.url);
    else if (m.t === 'tabs' && m.sessionId === sid) { setTabs(m.tabs); setActiveTab(m.active); if (m.tabs.length) setWindowClosed(false); }
    else if (m.t === 'mode' && m.sessionId === sid) setMode(m.mode);
    else if (m.t === 'pick' && m.sessionId === sid) setPick({ target: m.target, snapshot: m.snapshot, pageAlias: m.pageAlias, url: m.url });
    else if (m.t === 'selectOpen' && m.sessionId === sid) setSelectOpen(m);
    else if (m.t === 'fileChooser' && m.sessionId === sid) setChooser({ id: m.id, multiple: m.multiple });
    else if (m.t === 'log' && m.sessionId === sid) setLog((l) => [...l.slice(-200), `${m.level}: ${m.message}`]);
    else if (m.t === 'sessionClosed' && m.sessionId === sid) { setSessionId(null); setMode('off'); setSessionLive(false); }
    else if (m.t === 'windowClosed' && m.sessionId === sid) setWindowClosed(true);
    else if (m.t === 'testUpdated') setDraft((d) => (d.id === m.test.id && !sessionRef.current ? { ...m.test } : d));
    else if (m.t === 'execution') setExecutions((e) => ({ ...e, [m.execution.id]: m.execution }));
    // team events
    else if (m.t === 'comment' && m.comment.testId === teamRef.current.draftId) setComments((cs) => [...cs.filter((c) => c.id !== m.comment.id), m.comment].sort((a, b) => a.createdAt - b.createdAt));
    else if (m.t === 'commentDeleted') setComments((cs) => cs.filter((c) => c.id !== m.id));
    else if (m.t === 'activity') {
      const e = m.event as ActivityEvent;
      const { workspaceId: ws, draftId, scope } = teamRef.current;
      if (e.workspaceId === ws && (scope === 'workspace' || e.testId === draftId)) setActivity((a) => [e, ...a.filter((x) => x.id !== e.id)].slice(0, 200));
      if (e.workspaceId === ws && /^test\.(created|deleted|renamed|cloned|moved_in|moved_out)$/.test(e.action)) refreshTestsRef.current();
    }
    else if (m.t === 'testRemoved') { if (teamRef.current.draftId === m.testId && !sessionRef.current) setDraft(EMPTY); refreshTestsRef.current(); }
    else if (m.t === 'members') void refreshMe();
    else if (m.t === 'runsChanged' && m.workspaceId === teamRef.current.workspaceId) setRunsVersion((v) => v + 1);
  }), []);
  useEffect(() => () => ws.close(), [ws]);

  const refreshTests = useCallback(() => (current ? api.tests(current.id).then(setTests).catch((e) => setError(e.message)) : Promise.resolve(setTests([]))), [current?.id]);
  refreshTestsRef.current = () => void refreshTests();
  useEffect(() => { if (current) localStorage.setItem('workspace', current.id); }, [current?.id]);
  // Comments follow the open test; the activity feed follows the workspace (or the test).
  useEffect(() => {
    setComments([]); setCommentStep(null);
    if (draft.id) teamApi.comments(draft.id).then(setComments).catch(() => {});
  }, [draft.id]);
  useEffect(() => {
    if (!current || panel !== 'activity') return;
    teamApi.activity(current.id, activityScope === 'test' ? draft.id : undefined).then(setActivity).catch(() => {});
  }, [current?.id, panel, activityScope, draft.id]);
  useEffect(() => {
    void refreshTests();
    api.status().then((s) => { setAiStatus(s.ai); setLiveAvailable(s.liveBrowser); }).catch(() => api.aiStatus().then(setAiStatus).catch(() => {}));
  }, [refreshTests]);
  useEffect(() => { localStorage.setItem('liveBrowser', liveWanted ? '1' : '0'); }, [liveWanted]);
  useEffect(() => {
    const id = linkedTest.current;
    if (!id) return;
    linkedTest.current = null;
    history.replaceState(null, '', location.pathname);
    api.test(id).then((t) => setDraft({ ...t })).catch((e) => setError(e.message));
  }, []);

  // live code generation from the action model
  useEffect(() => {
    const h = setTimeout(() => api.codegen(draft).then((r) => setCode(r.code)).catch(() => {}), 150);
    return () => clearTimeout(h);
  }, [draft]);

  const guard = (fn: () => Promise<unknown>) => () => { setError(null); fn().catch((e) => setError(e.message)); };

  // ----- persistence of edits -----
  const persistTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const updateActions = (actions: Action[]) => {
    if (!canEdit) return;
    setDraft((d) => ({ ...d, actions }));
    if (sessionId) void api.setSessionActions(sessionId, actions);
    if (draft.id && !sessionId) {
      clearTimeout(persistTimer.current);
      persistTimer.current = setTimeout(() => void api.updateTest(draft.id!, { actions }).then(refreshTests), 300);
    }
  };
  const saveDraft = async (): Promise<string> => {
    if (!canEdit) throw new Error('You have view-only access to this workspace');
    if (sessionId) { const t = await api.saveSession(sessionId, draft.name, draft.id); setDraft({ ...t }); await refreshTests(); return t.id; }
    if (draft.id) { await api.updateTest(draft.id, { name: draft.name, actions: draft.actions, variables: draft.variables, dataRows: draft.dataRows ?? [] }); await refreshTests(); return draft.id; }
    const t = await api.createTest({ name: draft.name, actions: draft.actions, variables: draft.variables, dataRows: draft.dataRows, workspaceId: current?.id });
    setDraft({ ...t }); await refreshTests(); return t.id;
  };

  // ----- recording controls -----
  const startRecording = guard(async () => {
    const s = await api.startSession(url, draft.id, liveWanted && liveAvailable, current?.id);
    setViewport(s.viewport); setSessionId(s.id); setSessionLive(s.live); setWindowClosed(false); setMode('record'); setPanel('steps');
  });
  const stopRecording = guard(async () => {
    if (!sessionId) return;
    const t = await api.saveSession(sessionId, draft.name, draft.id);
    await api.stopSession(sessionId);
    setDraft({ ...t }); setSessionId(null); setSessionLive(false); setMode('off'); await refreshTests();
  });
  const setRecMode = (m: string) => guard(async () => { if (sessionId) await api.mode(sessionId, m); })();

  const addAssertion = async (assertion: Assertion, target?: ElementTarget, insertAt?: number, pageAlias = activeTab) => {
    const a = { id: newStepId(), type: 'assert', assertion, target, timestamp: Date.now(), pageAlias, metadata: { url } } as Action;
    if (sessionId) {
      if (insertAt !== undefined) { const n = [...draft.actions]; n.splice(insertAt, 0, a); updateActions(n); }
      else await api.addSessionAction(sessionId, a);
      await api.mode(sessionId, 'record');
    } else {
      const n = [...draft.actions]; n.splice(insertAt ?? n.length, 0, a); updateActions(n);
    }
  };

  // ----- execution -----
  const run = (extra: ExecutionOptions = {}) => guard(async () => {
    const id = await saveDraft();
    const live = sessionId && (extra.onlyStep !== undefined) ? sessionId : undefined;
    const { executionId } = await api.run(id, { ...runOpts, ...extra }, live);
    setCurrentExec(executionId);
    if (extra.onlyStep === undefined) setPanel('results');
  })();
  const exec = currentExec ? executions[currentExec] : undefined;

  // ----- AI -----
  const decideHeal = (p: HealProposal, accept: boolean) => guard(async () => {
    if (!exec) return;
    const r = await api.decideHeal(exec.id, p.id, accept);
    setExecutions((e) => ({ ...e, [r.execution.id]: r.execution }));
    if (accept && !sessionId) setDraft({ ...r.test });
    await refreshTests();
  })();
  const acceptAllHeals = guard(async () => {
    if (!exec) return;
    const r = await api.acceptAllHeals(exec.id);
    setExecutions((e) => ({ ...e, [r.execution.id]: r.execution }));
    if (!sessionId) setDraft({ ...r.test });
    await refreshTests();
  });
  const askAi = (instruction: string) => guard(async () => {
    setAiBusy(true); setProposal(null);
    try {
      const id = await saveDraft();
      setProposal(await api.aiEdit(id, instruction, sessionId ?? undefined));
    } finally { setAiBusy(false); }
  })();
  const acceptAi = guard(async () => {
    if (!proposal) return;
    const t = await api.acceptEdit(proposal.id);
    setDraft({ ...t }); setProposal(null); await refreshTests();
  });
  const rejectAi = guard(async () => { if (proposal) await api.rejectEdit(proposal.id); setProposal(null); });

  const loadTest = (id: string) => guard(async () => {
    if (sessionId) throw new Error('Stop the current recording first');
    if (!id) { setDraft(EMPTY); return; }
    const t = await api.test(id);
    setDraft(t); setCurrentExec(null); setProposal(null);
    const ex = await api.executions(id);
    if (ex[0]) { setExecutions((e) => ({ ...e, [ex[0].id]: ex[0] })); setCurrentExec(ex[0].id); }
    const firstNav = t.actions.find((a) => a.type === 'navigate') as Extract<Action, { type: 'navigate' }> | undefined;
    if (firstNav) setUrl(firstNav.url);
  })();

  const importJson = (file: File) => guard(async () => {
    const t = await api.createTest({ ...JSON.parse(await file.text()), workspaceId: current?.id });
    await refreshTests(); setDraft(t);
  })();

  const switchWorkspace = (id: string) => guard(async () => {
    if (sessionId) throw new Error('Stop the current recording first');
    setWorkspaceId(id); setDraft(EMPTY); setCurrentExec(null); setProposal(null);
  })();
  const createWorkspace = (name: string) => guard(async () => {
    const w = await teamApi.createWorkspace(name);
    await refreshMe(); setWorkspaceId(w.id); setDraft(EMPTY);
  })();
  const shareTest = async (ws: string, mode: 'copy' | 'move') => {
    await teamApi.share(draft.id!, ws, mode);
    if (mode === 'move') { setDraft(EMPTY); await refreshTests(); }
  };
  const openComments = (stepId: string | null) => { setCommentStep(stepId); setPanel('comments'); };
  const commentCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const c of comments) if (c.stepId && !c.resolved) out[c.stepId] = (out[c.stepId] ?? 0) + 1;
    return out;
  }, [comments]);
  const openComments_ = comments.filter((c) => !c.resolved).length;

  const recording = !!sessionId;
  return (
    <div className="h-full flex flex-col text-slate-800">
      {/* header */}
      <header className="flex items-center gap-3 px-4 py-2 bg-white border-b border-slate-200">
        <span className="font-semibold text-indigo-700 whitespace-nowrap">● healwright</span>
        <WorkspaceSwitcher workspaces={me.workspaces} current={current} onChange={switchWorkspace} onCreate={createWorkspace} />
        <select data-testid="test-select" className="inp !w-48 min-w-0" value={draft.id ?? ''} onChange={(e) => loadTest(e.target.value)}>
          <option value="">{canEdit ? '+ New test' : '(choose a test)'}</option>
          {tests.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <input data-testid="test-name" className="inp !w-48 min-w-0" value={draft.name} readOnly={!canEdit} onChange={(e) => setDraft({ ...draft, name: e.target.value })} aria-label="Test name" />
        <Btn disabled={!canEdit} onClick={guard(async () => { await saveDraft(); })}>Save</Btn>
        <Btn disabled={!draft.id || !canEdit} onClick={guard(async () => { const c = await api.cloneTest(draft.id!); await refreshTests(); setDraft(c); })}>Clone</Btn>
        <Btn disabled={!draft.id || recording || !canEdit} onClick={guard(async () => { await api.deleteTest(draft.id!); setDraft(EMPTY); await refreshTests(); })}>Delete</Btn>
        <Btn data-testid="share" disabled={!draft.id || recording || !canEdit} onClick={() => setDialog('share')}>Share</Btn>
        <Btn disabled={!draft.id} onClick={() => window.open(`/api/tests/${draft.id}/export?format=json`)}>Export JSON</Btn>
        {canEdit && <label className="text-xs px-2 py-1 rounded border border-slate-300 bg-white cursor-pointer hover:bg-slate-100">Import<input type="file" accept=".json" className="hidden" onChange={(e) => e.target.files?.[0] && importJson(e.target.files[0])} /></label>}
        <div className="flex-1" />
        {error && <span className="text-xs text-red-700 max-w-md truncate" title={error}>⚠ {error}</span>}
        {current && <Btn data-testid="dashboard-btn" variant={view === 'dashboard' ? 'primary' : 'ghost'} onClick={() => setView(view === 'dashboard' ? 'studio' : 'dashboard')} title="Pass rates, flaky tests and self-heal history">📊 Dashboard</Btn>}
        {current && canEdit && <Btn data-testid="alerts-btn" onClick={() => setDialog('alerts')} title="Send failures, flaky tests and AI fixes to Slack, Teams or Jira">🔔 Alerts</Btn>}
        {me.mode !== 'none' && current && <Btn data-testid="members-btn" onClick={() => setDialog('team')} title="Workspace members">👥 Members</Btn>}
        <UserMenu me={me} onOpen={setDialog} onSignOut={() => void teamApi.logout().then(refreshMe)} />
      </header>
      {!current && <div className="px-4 py-2 text-sm bg-amber-50 border-b border-amber-200" data-testid="no-workspace">You are not in any workspace yet. Create one from the workspace menu, or ask an owner to add you.</div>}
      {current && !canEdit && <div className="px-4 py-1.5 text-xs bg-slate-100 border-b border-slate-200" data-testid="view-only">View only: you are a viewer in {current.name}. You can read tests and runs, and comment.</div>}

      {view === 'dashboard' && current && (
        <Dashboard workspace={current} refreshKey={runsVersion} onClose={() => setView('studio')}
          onOpenTest={(rid) => { const id = rid.replace(/#\d+$/, ''); setView('studio'); if (tests.some((t) => t.id === id)) loadTest(id); else setError('That test is not in this workspace (it may have been deleted, or it ran in CI from a file)'); }} />
      )}
      <div className={view === 'dashboard' && current ? 'hidden' : 'flex-1 min-h-0 flex gap-3 p-3'}>
        {/* browser preview */}
        <section className="flex-[3] min-w-0 flex flex-col gap-2 bg-white rounded-lg border border-slate-200 p-2">
          <div className="flex items-center gap-1">
            <Btn disabled={!recording} onClick={() => sessionId && api.history(sessionId, 'goBack')} title="Back">◀</Btn>
            <Btn disabled={!recording} onClick={() => sessionId && api.history(sessionId, 'goForward')} title="Forward">▶</Btn>
            <Btn disabled={!recording} onClick={() => sessionId && api.history(sessionId, 'reload')} title="Reload">⟳</Btn>
            <form className="flex-1 flex" onSubmit={(e) => { e.preventDefault(); if (sessionId) void api.navigate(sessionId, url); else startRecording(); }}>
              <input data-testid="url" className="inp font-mono" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="URL" />
            </form>
            {!recording && (
              <label className={`flex items-center gap-1 text-xs whitespace-nowrap px-1 ${liveAvailable ? '' : 'text-slate-400'}`}
                title={liveAvailable ? 'Record in a real browser window on this computer. Use it like a normal browser: address bar, tabs and back/forward are recorded too.' : 'Needs a display: run the studio on your desktop, or with xvfb-run on a server.'}>
                <input data-testid="live-toggle" type="checkbox" disabled={!liveAvailable} checked={liveWanted && liveAvailable} onChange={(e) => setLiveWanted(e.target.checked)} /> Live window
              </label>
            )}
            {!recording && <Btn data-testid="record" variant="danger" disabled={!canEdit} onClick={startRecording}>● Record</Btn>}
            {recording && mode === 'record' && <Btn onClick={() => setRecMode('paused')}>❚❚ Pause</Btn>}
            {recording && mode === 'paused' && <Btn onClick={() => setRecMode('record')}>● Resume</Btn>}
            {recording && <Btn data-testid="assert-mode" onClick={() => setRecMode(mode === 'assert' ? 'record' : 'assert')}>{mode === 'assert' ? 'Cancel pick' : '✔ Add assertion'}</Btn>}
            {recording && <Btn data-testid="stop" variant="primary" onClick={stopRecording}>■ Stop</Btn>}
          </div>
          {tabs.length > 1 && (
            <div className="flex gap-1">
              {tabs.map((t) => (
                <button key={t.alias} onClick={() => sessionId && api.tab(sessionId, t.alias)} className={`text-xs px-2 py-1 rounded-t border ${t.alias === activeTab ? 'bg-indigo-50 border-indigo-300' : 'bg-white border-slate-200'}`}>{t.alias}: {t.url.slice(-30)}</button>
              ))}
            </div>
          )}
          <BrowserView sessionId={sessionId} viewport={viewport} send={ws.send} mode={mode} live={sessionLive} windowClosed={windowClosed} registerFrameSink={useCallback((fn) => { frameSink.current = fn; }, [])} />
          <div className="text-[11px] text-slate-500 flex gap-3">
            <span>Status: <b data-testid="rec-status">{recording ? (mode === 'record' ? 'Recording' : mode === 'paused' ? 'Paused' : mode === 'assert' ? 'Picking element' : mode) : 'Idle'}</b>{recording && sessionLive ? ' in live window' : ''}</span>
            {log.length > 0 && <span className="truncate">{log[log.length - 1]}</span>}
          </div>
        </section>

        {/* side panel */}
        <section className="flex-[2] min-w-[380px] flex flex-col bg-white rounded-lg border border-slate-200 overflow-hidden">
          <div className="flex items-center border-b border-slate-200">
            {(['steps', 'code', 'results', 'ai', 'comments', 'activity'] as const).map((p) => (
              <button key={p} data-testid={`tab-${p}`} onClick={() => setPanel(p)} className={`px-3 py-2 text-sm capitalize ${panel === p ? 'border-b-2 border-indigo-600 font-medium' : 'text-slate-500'}`}>
                {p === 'ai' ? '✨ AI' : p === 'comments' ? '💬' : p === 'activity' ? 'Activity' : p}{p === 'steps' ? ` (${draft.actions.length})` : ''}{p === 'comments' && openComments_ ? ` ${openComments_}` : ''}
              </button>
            ))}
            <div className="flex-1" />
            <Btn data-testid="run" variant="primary" className="mr-2" disabled={!canEdit || !draft.actions.length || exec?.status === 'running'} onClick={() => run()}>▶ Run test</Btn>
          </div>
          <div className="flex-1 min-h-0 overflow-auto">
            {panel === 'steps' && (
              <>
                <StepsPanel
                  actions={draft.actions}
                  results={exec?.testId === draft.id ? exec?.steps : undefined}
                  onChange={updateActions}
                  onEdit={setEditing}
                  canReplay={draft.actions.length > 0 && canEdit}
                  readOnly={!canEdit}
                  commentCounts={commentCounts}
                  onComment={draft.id ? (id) => openComments(id) : undefined}
                  onReplay={(o) => run(o)}
                  onAssertOn={(i) => { const a = draft.actions[i]; setPick({ target: a.target!, snapshot: {}, pageAlias: a.pageAlias, url: a.metadata.url, insertAt: i + 1 }); }}
                />
                {canEdit && <div className="p-3 border-t border-slate-100 flex flex-wrap gap-2">
                  <Btn onClick={() => setPageAssert(true)}>+ Assert URL / title</Btn>
                  <Btn onClick={() => updateActions([...draft.actions, { id: newStepId(), type: 'wait', wait: 'loadState', loadState: 'networkidle', timestamp: Date.now(), pageAlias: activeTab, metadata: { url } } as Action])}>+ Wait for network idle</Btn>
                  <Btn onClick={() => updateActions([...draft.actions, { id: newStepId(), type: 'navigate', url, timestamp: Date.now(), pageAlias: 'page', metadata: { url } } as Action])}>+ Navigate</Btn>
                </div>}
                <VariablesEditor value={draft.variables} onChange={(variables) => { setDraft({ ...draft, variables }); if (draft.id) void api.updateTest(draft.id, { variables }); }} />
                <DataRowsEditor value={draft.dataRows ?? []} readOnly={!canEdit} onError={setError} onChange={(dataRows) => { setDraft({ ...draft, dataRows }); if (draft.id) void api.updateTest(draft.id, { dataRows }); }} />
                <RunOptions value={runOpts} onChange={setRunOpts} liveAvailable={liveAvailable} rows={draft.dataRows ?? []} />
              </>
            )}
            {panel === 'code' && <CodePanel code={code} fileName={`${draft.name.replace(/\W+/g, '-').toLowerCase()}.spec.ts`} />}
            {panel === 'results' && <ResultsPanel execution={exec} actions={draft.actions} onStop={() => currentExec && api.stopRun(currentExec)} onHeal={decideHeal} onAcceptAll={acceptAllHeals} onRerunSameData={canEdit && exec?.data ? () => run({ seed: exec.data!.seed, dataRow: exec.data!.row }) : undefined} />}
            {panel === 'comments' && <CommentsPanel testId={draft.id} actions={draft.actions} comments={comments} me={me} role={role} focusStep={commentStep} onFocusStep={setCommentStep} onError={setError} />}
            {panel === 'activity' && <ActivityPanel events={activity} scope={activityScope} onScope={setActivityScope} hasTest={!!draft.id} />}
            {panel === 'ai' && <AiPanel enabled={aiStatus.enabled} model={aiStatus.model} busy={aiBusy} proposal={proposal} onAsk={askAi} onAccept={acceptAi} onReject={rejectAi} />}
          </div>
        </section>
      </div>

      {dialog === 'team' && current && <TeamModal workspace={current} me={me} onClose={() => setDialog(null)} onChanged={() => void refreshMe()} />}
      {dialog === 'alerts' && current && <IntegrationsModal workspace={current} onClose={() => setDialog(null)} />}
      {dialog === 'people' && <PeopleModal me={me} onClose={() => setDialog(null)} />}
      {dialog === 'tokens' && <TokensModal onClose={() => setDialog(null)} />}
      {dialog === 'share' && draft.id && current && <ShareModal testName={draft.name} workspaces={me.workspaces} currentId={current.id} onShare={shareTest} onClose={() => setDialog(null)} />}
      {editing !== null && draft.actions[editing] && (
        <StepEditor action={draft.actions[editing]} onClose={() => setEditing(null)} onSave={(a) => { updateActions(draft.actions.map((x, i) => (i === editing ? a : x))); setEditing(null); }} />
      )}
      {pick && <PickAssertion pick={pick} onClose={() => { setPick(null); if (sessionId) void api.mode(sessionId, 'record'); }} onAdd={(as) => { void addAssertion(as, pick.target, pick.insertAt, pick.pageAlias); setPick(null); }} />}
      {pageAssert && <PageAssertion url={url} onClose={() => setPageAssert(false)} onAdd={(as) => { void addAssertion(as); setPageAssert(false); }} />}
      {selectOpen && sessionId && (
        <Modal title={`Choose an option: ${selectOpen.target.accessibleName ?? 'dropdown'}`} onClose={() => setSelectOpen(null)}>
          <SelectOptions sel={selectOpen} onPick={(values) => { void api.select(sessionId, selectOpen.target, values, selectOpen.pageAlias).catch((e) => setError(e.message)); setSelectOpen(null); }} />
        </Modal>
      )}
      {chooser && sessionId && <FileChooserDialog onCancel={() => setChooser(null)} multiple={chooser.multiple} onFiles={async (files) => {
        const payload = await Promise.all(files.map(async (f) => ({ name: f.name, dataBase64: await toBase64(f) })));
        await api.fileChooser(sessionId, chooser.id, payload).catch((e) => setError(e.message));
        setChooser(null);
      }} />}
    </div>
  );
}

function SelectOptions({ sel, onPick }: { sel: { options: { value: string; label: string; selected: boolean; disabled: boolean }[]; multiple: boolean }; onPick: (values: string[]) => void }) {
  const [chosen, setChosen] = useState<string[]>(sel.options.filter((o) => o.selected).map((o) => o.value));
  if (!sel.multiple) {
    return (
      <ul className="divide-y border rounded" data-testid="select-options">
        {sel.options.map((o) => (
          <li key={o.value}><button disabled={o.disabled} className={`w-full text-left px-3 py-1.5 text-sm hover:bg-indigo-50 ${o.selected ? 'font-semibold' : ''}`} onClick={() => onPick([o.value])}>{o.label || '(empty)'}</button></li>
        ))}
      </ul>
    );
  }
  return (
    <div className="space-y-2">
      {sel.options.map((o) => (
        <label key={o.value} className="flex gap-2 text-sm"><input type="checkbox" checked={chosen.includes(o.value)} onChange={(e) => setChosen(e.target.checked ? [...chosen, o.value] : chosen.filter((v) => v !== o.value))} />{o.label}</label>
      ))}
      <Btn variant="primary" onClick={() => onPick(chosen)}>Apply</Btn>
    </div>
  );
}

function PickAssertion({ pick, onAdd, onClose }: { pick: { target: ElementTarget; snapshot: any }; onAdd: (a: Assertion) => void; onClose: () => void }) {
  const s = pick.snapshot ?? {};
  const initial: Assertion = s.value !== undefined && s.value !== '' ? { kind: 'value', expected: s.value } : s.text ? { kind: 'containsText', expected: s.text.slice(0, 80) } : { kind: 'visible' };
  const [as, setAs] = useState<Assertion>(initial);
  return (
    <Modal title={`Add assertion on ${pick.target.role ?? pick.target.tagName.toLowerCase()} "${pick.target.accessibleName ?? pick.target.text ?? ''}"`} onClose={onClose}>
      <AssertionFields value={as} hasTarget onChange={setAs} />
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn data-testid="assert-add" variant="primary" onClick={() => onAdd(as)}>Add assertion</Btn></div>
    </Modal>
  );
}

function PageAssertion({ url, onAdd, onClose }: { url: string; onAdd: (a: Assertion) => void; onClose: () => void }) {
  const [as, setAs] = useState<Assertion>({ kind: 'url', expected: url });
  return (
    <Modal title="Add page assertion" onClose={onClose}>
      <AssertionFields value={as} hasTarget={false} onChange={setAs} />
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn variant="primary" onClick={() => onAdd(as)}>Add assertion</Btn></div>
    </Modal>
  );
}

function FileChooserDialog({ onFiles, onCancel, multiple }: { onFiles: (f: File[]) => void; onCancel: () => void; multiple: boolean }) {
  return (
    <Modal title="The page asked for a file" onClose={onCancel}>
      <p className="text-sm text-slate-600">Choose the file(s) to upload into the remote browser. They are stored in the session's sandboxed upload folder and reused on replay.</p>
      <input type="file" multiple={multiple} onChange={(e) => e.target.files && onFiles([...e.target.files])} />
      <div className="flex justify-end"><Btn onClick={onCancel}>Cancel</Btn></div>
    </Modal>
  );
}

function VariablesEditor({ value, onChange }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const [text, setText] = useState(Object.entries(value).map(([k, v]) => `${k}=${v}`).join('\n'));
  useEffect(() => { setText(Object.entries(value).map(([k, v]) => `${k}=${v}`).join('\n')); }, [JSON.stringify(value)]);
  return (
    <details className="px-3 py-2 border-t border-slate-100">
      <summary className="text-xs text-slate-600 cursor-pointer">Test data variables ({Object.keys(value).length})</summary>
      <p className="text-[11px] text-slate-500 my-1">One <code>name=value</code> per line. Use <code>{'${name}'}</code> inside typed values. Exported code reads <code>process.env.NAME</code> first.</p>
      <GeneratorHelp />
      <textarea className="inp font-mono text-xs h-20" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(Object.fromEntries(text.split('\n').map((l) => l.split('=')).filter((p) => p[0]?.trim()).map(([k, ...v]) => [k.trim(), v.join('=')])))} />
    </details>
  );
}

/** Fresh values on every run, so tests do not clash with data an earlier run created. */
function GeneratorHelp() {
  return (
    <details className="text-[11px] text-slate-600 mb-1" data-testid="generator-help">
      <summary className="cursor-pointer">Generated data: <code>{'${fake.email}'}</code>, <code>{'${unique}'}</code>, <code>{'${date:+3d}'}</code>…</summary>
      <p className="text-slate-500 my-1">Type these into any value or expected text. Each run gets new values; the same expression gives the same value within a run, so a later check can match what was typed. Add <code>#name</code> for a second one: <code>{'${fake.email#manager}'}</code>.</p>
      <table className="w-full"><tbody>
        {GENERATORS.map((g) => <tr key={g.name}><td className="pr-2 font-mono whitespace-nowrap align-top">{g.example}</td><td className="text-slate-500">{g.description}</td></tr>)}
      </tbody></table>
    </details>
  );
}

/** Data-driven runs: paste a CSV (header = column names); each row is one run with its columns as ${variables}. */
function DataRowsEditor({ value, onChange, readOnly, onError }: { value: Array<Record<string, string>>; onChange: (v: Array<Record<string, string>>) => void; readOnly: boolean; onError: (e: string) => void }) {
  const toCsv = (rows: Array<Record<string, string>>) => {
    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    return rows.length ? [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c] ?? '')).join(','))].join('\n') : '';
  };
  const [text, setText] = useState(toCsv(value));
  useEffect(() => { setText(toCsv(value)); }, [JSON.stringify(value)]);
  const cols = [...new Set(value.flatMap((r) => Object.keys(r)))];
  return (
    <details className="px-3 py-2 border-t border-slate-100" data-testid="data-rows">
      <summary className="text-xs text-slate-600 cursor-pointer">Data rows ({value.length ? `${value.length} run${value.length > 1 ? 's' : ''}` : 'off'})</summary>
      <p className="text-[11px] text-slate-500 my-1">Run this test once per row. First line: column names; use them as <code>{'${column}'}</code>. CI runs every row; in the studio, pick one in the run options below.</p>
      <textarea data-testid="data-rows-csv" readOnly={readOnly} className="inp font-mono text-xs h-24" placeholder={'role,email\nadmin,admin@example.com\nviewer,${fake.email}'} value={text} onChange={(e) => setText(e.target.value)}
        onBlur={() => { if (readOnly) return; try { onChange(text.trim() ? parseCsv(text) : []); } catch (e) { onError((e as Error).message); } }} />
      {value.length > 0 && <div className="text-[11px] text-slate-500">Columns: {cols.map((c) => <code key={c} className="mr-1">{'${' + c + '}'}</code>)}</div>}
    </details>
  );
}

function RunOptions({ value, onChange, liveAvailable, rows }: { value: ExecutionOptions; onChange: (v: ExecutionOptions) => void; liveAvailable: boolean; rows: Array<Record<string, string>> }) {
  return (
    <details className="px-3 py-2 border-t border-slate-100">
      <summary className="text-xs text-slate-600 cursor-pointer">Run settings</summary>
      <div className="grid grid-cols-2 gap-2 mt-2">
        <Field label="Step timeout (ms)"><input className="inp" type="number" value={value.stepTimeoutMs} onChange={(e) => onChange({ ...value, stepTimeoutMs: Number(e.target.value) })} /></Field>
        <Field label="Retries per step"><input className="inp" type="number" min={0} max={5} value={value.stepRetries} onChange={(e) => onChange({ ...value, stepRetries: Number(e.target.value) })} /></Field>
        <Field label="Screenshots"><select className="inp" value={value.screenshots} onChange={(e) => onChange({ ...value, screenshots: e.target.value as ExecutionOptions['screenshots'] })}><option>every-step</option><option>on-failure</option><option>off</option></select></Field>
        <Field label="Sync after navigation"><select className="inp" value={value.settle ?? 'domcontentloaded'} onChange={(e) => onChange({ ...value, settle: e.target.value as ExecutionOptions['settle'] })}><option>none</option><option>domcontentloaded</option><option>load</option><option>networkidle</option></select></Field>
        <Field label="AI self-healing"><select data-testid="ai-healing" className="inp" value={value.aiHealing ?? 'suggest'} onChange={(e) => onChange({ ...value, aiHealing: e.target.value as ExecutionOptions['aiHealing'] })}><option value="suggest">suggest fixes for review</option><option value="auto">apply fixes automatically</option><option value="off">off</option></select></Field>
        {rows.length > 0 && <Field label="Data row"><select data-testid="run-data-row" className="inp" value={value.dataRow ?? 0} onChange={(e) => onChange({ ...value, dataRow: Number(e.target.value) })}>{rows.map((r, i) => <option key={i} value={i}>{rowLabel(r, i)}</option>)}</select></Field>}
        <Field label="Pause between steps (ms)"><input data-testid="step-delay" className="inp" type="number" min={0} step={100} value={value.stepDelayMs ?? 0} onChange={(e) => onChange({ ...value, stepDelayMs: Math.max(0, Number(e.target.value)) })} /></Field>
        <label className={`flex items-center gap-1 text-xs ${liveAvailable ? '' : 'text-slate-400'}`} title={liveAvailable ? 'Watch the replay in a real browser window' : 'Needs a display'}>
          <input data-testid="run-live" type="checkbox" disabled={!liveAvailable} checked={value.headless === false && liveAvailable} onChange={(e) => onChange({ ...value, headless: e.target.checked ? false : undefined })} /> Run in a live browser window
        </label>
        <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={!!value.continueOnFailure} onChange={(e) => onChange({ ...value, continueOnFailure: e.target.checked })} /> Continue on failure</label>
      </div>
    </details>
  );
}

function toBase64(f: File): Promise<string> {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(f); });
}
