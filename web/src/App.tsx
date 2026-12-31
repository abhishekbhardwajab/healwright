import type { TestListItem } from '@model/testList';
import { Icon } from './icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Action, Assertion, ElementTarget, Execution, ExecutionOptions, HealProposal, TestCase } from '@model/actions';
import { aiApi, api, connectWs, teamApi, type ActivityEvent, type CodegenResult, type ExportFormat, type BrowserInfo, type ChannelInfo, type Comment, type EditProposal, type Me } from './api';
import { BrowserView } from './BrowserView';
import { StepPlayback, type PlaybackFrame } from './StepPlayback';
import { describeAction } from '@model/actions';
import { A11ySettings } from './a11y';
import { AiPanel, AssertionFields, Btn, CodePanel, Field, Modal, ResultsPanel, StepEditor, StepsPanel } from './panels';
import { Dashboard } from './dashboard';
import { columnsOf, parseCsv, rowLabel, toCsv } from '@data/csv';
import { GENERATORS } from '@data/generators';
import { DoctorPanel, useDoctor } from './doctor';
import { IntegrationsModal } from './integrations';
import { EnvRunPicker, EnvironmentsPage } from './environments';
import { AiModelPage } from './ai';
import { McpServersPage, McpToolsProvider, newMcpStep } from './mcp';
import { mcpApi, type McpToolChoice } from './api';
import { FlowsPage } from './flows';
import { NetworkPage } from './network';
import { ExceptionsPage } from './exceptions';
import { LogsPage } from './logs';
import { BugsPage } from './bugs';
import { DefectStylePage } from './defects';
import { AppSettingsModal, RunDeviceField, TargetPicker, type DeviceInfo, type Target } from './mobile';
import { ActivityPanel, AuthScreen, CommentsPanel, PeopleModal, ShareModal, TeamModal, TokensModal, UserMenu, WorkspaceSwitcher } from './team';
import { FileChooserDialog, SelectOptions, toBase64 } from './pageDialogs';
import { SimpleApp, Welcome } from './simple/SimpleApp';
import { setView, simpleRoute, viewChoice } from './simple/view';
import { MenuButton, MenuItem, PAGE_INFO, Sidebar, ThemeMenu, useRoute, type Page } from './nav';
import { FeatureOff, FeatureProvider, FeaturesPage, PAGE_FEATURE, useFeatures, type FeatureCheck, useWorkspaceFeatures } from './features';
import { TestsPage } from './pages/tests';
import { RunsPage } from './pages/runs';
import { GetStartedPage, setupSteps, useSetupProgress } from './pages/start';
import { CiPage } from './pages/ci';
import { GridPage } from './pages/grid';
import { ScriptsPage } from './pages/scripts';
import { MonitorsPage } from './pages/monitors';
import { AgentsPage } from './pages/agents';
import { ReadinessPage } from './pages/readiness';
import { PlannerPage } from './pages/planner';
import { ExportPage } from './pages/export';
import { DataPage } from './pages/data';
import { useRowRuns } from './rowRuns';
import { Tour, TourIntro, TourPage, useTour } from './tour';
import { stopsFor } from '@features/tour';

type Draft = Pick<TestCase, 'name' | 'actions' | 'variables'> & Partial<Pick<TestCase, 'platform' | 'app' | 'device' | 'viewport' | 'dataRows' | 'dataSetId' | 'network' | 'exceptions' | 'updatedAt'>> & { id?: string };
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
  return <ViewSwitch key={me.user.id} me={me} refreshMe={refreshMe} />;
}

/** The simple view, all tools, or (once, on the first visit to an empty studio) the question which one. */
function ViewSwitch({ me, refreshMe }: { me: Me; refreshMe: () => Promise<unknown> }) {
  const [simple, setSimple] = useState(() => !!simpleRoute());
  const [ask, setAsk] = useState<boolean | null>(() => (viewChoice() || simple || location.hash || location.search.replace(/[?&]token=[^&]*/, '') ? false : null));
  useEffect(() => {
    const on = () => { setSimple(!!simpleRoute()); if (location.hash) setAsk(false); };
    window.addEventListener('hashchange', on);
    window.addEventListener('hw-view', on);
    return () => { window.removeEventListener('hashchange', on); window.removeEventListener('hw-view', on); };
  }, []);
  useEffect(() => {
    if (ask !== null) return;
    const ws = me.workspaces.find((w) => w.id === localStorage.getItem('workspace')) ?? me.workspaces[0];
    api.status().then(async (st) => !!st.welcome && !!ws && (ws.role === 'viewer' || !(await api.tests(ws.id)).length)).then(setAsk, () => setAsk(false));
  }, []);
  if (ask === null) return <div className="p-6 text-sm text-slate-500">Loading…</div>;
  if (ask) return <Welcome />;
  return simple ? <SimpleApp me={me} refreshMe={refreshMe} /> : <Studio me={me} refreshMe={refreshMe} />;
}

/**
 * Adds a run that came with an API reply. A reply sent while the run was going
 * can arrive after the live update that finished it; the finished run stays, or
 * the studio would show it as running (and block Run test) for good.
 */
function withReply(all: Record<string, Execution>, x: Execution): Record<string, Execution> {
  const known = all[x.id];
  return known && known.status !== 'running' && known.status !== 'queued' && (x.status === 'running' || x.status === 'queued') ? all : { ...all, [x.id]: x };
}

function Studio({ me, refreshMe }: { me: Me; refreshMe: () => Promise<unknown> }) {
  // --- team: workspace, role, comments, activity ---
  const params = new URLSearchParams(location.search);
  const dashParam = params.get('dashboard');
  // Deep link from the Chrome extension: ?workspace=<id>&test=<id> opens a saved recording.
  const linkedTest = useRef(params.get('test'));
  const [workspaceId, setWorkspaceId] = useState<string>(() => dashParam || params.get('workspace') || localStorage.getItem('workspace') || 'default');
  // The tour is offered to somebody who opens the studio itself, not to somebody who followed a link into it.
  const [plainVisit] = useState(() => /^(#\/?(start)?)?$/.test(location.hash) && !location.search.replace(/[?&]token=[^&]*/, ''));
  const [welcome, setWelcome] = useState(false);
  const tour = useTour(me.user!.id);
  const [page, go] = useRoute();
  const [phoneSlot, setPhoneSlot] = useState<HTMLElement | null>(null);
  const [envVersion, setEnvVersion] = useState(0);
  const [dataVersion, setDataVersion] = useState(0);
  // Environment for runs: undefined = workspace default, '' = recorded site.
  const [runEnv, setRunEnv] = useState<{ id?: string; confirmed: boolean }>({ confirmed: false });
  // Run to open on the Bug reports page (?run=<id> in links from alerts and the API).
  const [bugRun, setBugRun] = useState<string | null>(params.get('run'));
  const [runsVersion, setRunsVersion] = useState(0);
  const [featuresVersion, setFeaturesVersion] = useState(0);
  const current = me.workspaces.find((w) => w.id === workspaceId) ?? me.workspaces[0];
  const role = current?.role;
  const canEdit = role === 'editor' || role === 'owner';
  // Which features this workspace uses (Features page).
  const { on, view: featureView, loaded: featuresLoaded, setView: setFeatureView } = useWorkspaceFeatures(current?.id, featuresVersion);
  const pageFeature = PAGE_FEATURE[page];
  const pageOn = !pageFeature || on(pageFeature);
  const [comments, setComments] = useState<Comment[]>([]);
  const [commentStep, setCommentStep] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [activityScope, setActivityScope] = useState<'test' | 'workspace'>('workspace');
  const [dialog, setDialog] = useState<'team' | 'people' | 'tokens' | 'share' | 'alerts' | 'app' | null>(null);
  // Mobile: device profiles for emulation and the Appium servers native app tests may use.
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [appiumServers, setAppiumServers] = useState<string[]>([]);
  const [sessionTouch, setSessionTouch] = useState<string | undefined>(undefined);
  const teamRef = useRef({ workspaceId: current?.id, draftId: undefined as string | undefined, scope: activityScope });

  const [tests, setTests] = useState<TestListItem[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const doctor = useDoctor(draft);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [viewport, setViewport] = useState({ width: 1280, height: 800 });
  const [mode, setMode] = useState('off');
  // Live browser mode: record in a real, visible browser window instead of the streamed view.
  const [liveAvailable, setLiveAvailable] = useState(false);
  const [browsers, setBrowsers] = useState<BrowserInfo[]>([]);
  const [channels, setChannels] = useState<ChannelInfo[]>([]);
  const [liveWanted, setLiveWanted] = useState(() => localStorage.getItem('liveBrowser') === '1');
  const [sessionLive, setSessionLive] = useState(false);
  const [windowClosed, setWindowClosed] = useState(false);
  const [url, setUrl] = useState(`${location.origin}/fixtures/login.html`);
  /** Native app tests: optional deep link (myapp://screen) instead of a web URL. */
  const [deepLink, setDeepLink] = useState('');
  const [tabs, setTabs] = useState<{ alias: string; url: string }[]>([]);
  const [activeTab, setActiveTab] = useState('page');
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [panel, setPanel] = useState<'steps' | 'code' | 'results' | 'ai' | 'comments' | 'activity' | 'doctor'>('steps');
  const [aiStatus, setAiStatus] = useState<{ enabled: boolean; model: string | null }>({ enabled: false, model: null });
  const [aiVersion, setAiVersion] = useState(0);
  const [mcpVersion, setMcpVersion] = useState(0);
  const [mcpTools, setMcpTools] = useState<McpToolChoice[]>([]);
  const [aiBusy, setAiBusy] = useState(false);
  const [proposal, setProposal] = useState<EditProposal | null>(null);
  const [code, setCode] = useState<CodegenResult>({ code: '', language: 'playwright' });
  // Export format for the Code tab (web tests): kept per browser.
  const [codeFormat, setCodeFormat] = useState(() => localStorage.getItem('hw.codeFormat') ?? 'playwright-ts');
  /** Tests to preselect on the Export as code page; none = all. */
  const [exportPick, setExportPick] = useState<string[]>([]);
  const [formats, setFormats] = useState<ExportFormat[]>([]);
  useEffect(() => { api.exportFormats().then(setFormats).catch(() => {}); }, []);
  const [executions, setExecutions] = useState<Record<string, Execution>>({});
  const [currentExec, setCurrentExec] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [pick, setPick] = useState<{ target: ElementTarget; snapshot: any; pageAlias: string; url: string; insertAt?: number } | null>(null);
  const [pageAssert, setPageAssert] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [selectOpen, setSelectOpen] = useState<{ target: ElementTarget; options: { value: string; label: string; selected: boolean; disabled: boolean }[]; multiple: boolean; pageAlias: string } | null>(null);
  const [chooser, setChooser] = useState<{ id: string; multiple: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runOpts, setRunOpts] = useState<ExecutionOptions>({ stepTimeoutMs: 10000, stepRetries: 1, continueOnFailure: false, screenshots: 'every-step' });
  const [log, setLog] = useState<string[]>([]);
  const frameSink = useRef<(d: string) => void>(() => {});
  const sessionRef = useRef<string | null>(null);
  sessionRef.current = sessionId;
  const currentExecRef = useRef<string | null>(null);
  currentExecRef.current = currentExec;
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
    else if (m.t === 'execution') {
      setExecutions((e) => ({ ...e, [m.execution.id]: m.execution }));
      // Whole-test retry: the results follow the new attempt.
      if (m.execution.retryOf && m.execution.retryOf === currentExecRef.current) { currentExecRef.current = m.execution.id; setCurrentExec(m.execution.id); }
    }
    // team events
    else if (m.t === 'comment' && m.comment.testId === teamRef.current.draftId) setComments((cs) => [...cs.filter((c) => c.id !== m.comment.id), m.comment].sort((a, b) => a.createdAt - b.createdAt));
    else if (m.t === 'commentDeleted') setComments((cs) => cs.filter((c) => c.id !== m.id));
    else if (m.t === 'activity') {
      const e = m.event as ActivityEvent;
      const { workspaceId: ws, draftId, scope } = teamRef.current;
      if (e.workspaceId === ws && (scope === 'workspace' || e.testId === draftId)) setActivity((a) => [e, ...a.filter((x) => x.id !== e.id)].slice(0, 200));
      if (e.workspaceId === ws && /^test\.(created|deleted|renamed|cloned|moved_in|moved_out|quarantined|released)$/.test(e.action)) refreshTestsRef.current();
    }
    else if (m.t === 'testRemoved') { if (teamRef.current.draftId === m.testId && !sessionRef.current) setDraft(EMPTY); refreshTestsRef.current(); }
    else if (m.t === 'members') void refreshMe();
    else if ((m.t === 'runsChanged' || m.t === 'scriptRun' || m.t === 'monitorRun' || m.t === 'monitorLocation') && m.workspaceId === teamRef.current.workspaceId) setRunsVersion((v) => v + 1);
    else if (m.t === 'aiChanged' && m.workspaceId === teamRef.current.workspaceId) setAiVersion((v) => v + 1);
    else if (m.t === 'featuresChanged' && m.workspaceId === teamRef.current.workspaceId) { setFeaturesVersion((v) => v + 1); setAiVersion((v) => v + 1); }
    else if (m.t === 'dataSetsChanged' && m.workspaceId === teamRef.current.workspaceId) { setDataVersion((v) => v + 1); refreshTestsRef.current(); }
    else if (m.t === 'environmentsChanged' && m.workspaceId === teamRef.current.workspaceId) setEnvVersion((v) => v + 1);
  }), []);
  useEffect(() => () => ws.close(), [ws]);

  const refreshTests = useCallback(() => (current ? api.tests(current.id).then(setTests).catch((e) => setError(e.message)) : Promise.resolve(setTests([]))), [current?.id]);
  refreshTestsRef.current = () => void refreshTests();
  useEffect(() => { if (current) localStorage.setItem('workspace', current.id); }, [current?.id]);
  // Each workspace may use its own AI provider and model.
  useEffect(() => { if (current) aiApi.status(current.id).then(setAiStatus).catch(() => {}); }, [current?.id, aiVersion]);
  // MCP tools steps may call (the step editor's pick list).
  const mcpOn = on('mcp');
  useEffect(() => { if (current && mcpOn) mcpApi.tools(current.id).then(setMcpTools).catch(() => setMcpTools([])); else setMcpTools([]); }, [current?.id, mcpVersion, mcpOn]);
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
    api.status().then((s) => { setLiveAvailable(s.liveBrowser); setBrowsers(s.browsers ?? []); setChannels(s.channels ?? []); setWelcome(!!s.welcome); }).catch(() => {});
    api.devices().then((d) => { setDevices(d.devices); setAppiumServers(d.appium.servers); }).catch(() => {});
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
  const exportFormat = on('export') ? codeFormat : 'playwright-ts';
  useEffect(() => {
    const h = setTimeout(() => api.codegen(draft, exportFormat).then(setCode).catch(() => {}), 150);
    return () => clearTimeout(h);
  }, [draft, exportFormat]);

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
    if (draft.id) { await api.updateTest(draft.id, { name: draft.name, actions: draft.actions, variables: draft.variables, dataRows: draft.dataRows ?? [], ...(draft.platform === 'windows' ? { platform: draft.platform, app: draft.app } : {}) }); await refreshTests(); return draft.id; }
    const t = await api.createTest({ name: draft.name, actions: draft.actions, variables: draft.variables, dataRows: draft.dataRows, workspaceId: current?.id, ...targetOf(draft) });
    setDraft({ ...t }); await refreshTests(); return t.id;
  };

  // ----- recording controls -----
  const startRecording = guard(async () => {
    const native = draft.platform === 'android' || draft.platform === 'ios';
    const s = await api.startSession(native ? deepLink : url, draft.id, liveWanted && liveAvailable && !native && !draft.device, current?.id, targetOf(draft));
    setSessionTouch(native ? `${draft.platform === 'ios' ? 'iOS' : 'Android'} app` : draft.device?.name);
    setViewport(s.viewport); setSessionId(s.id); setSessionLive(s.live); setWindowClosed(false); setMode('record'); setPanel('steps');
  });
  const stopRecording = guard(async () => {
    if (!sessionId) return;
    const t = await api.saveSession(sessionId, draft.name, draft.id);
    await api.stopSession(sessionId);
    setDraft({ ...t }); setSessionId(null); setSessionLive(false); setMode('off'); await refreshTests();
  });
  /** Device / native app choice. Saved tests keep it; a new draft carries it to its first save. */
  const changeTarget = (t: Target) => {
    setDraft((d) => ({ ...d, platform: t.platform, app: t.app, device: t.device }));
    if (draft.id && canEdit) void api.updateTest(draft.id, { platform: t.platform ?? null, app: t.app ?? null, device: t.device ?? null } as unknown as Partial<TestCase>).then(refreshTests).catch((e) => setError(e.message));
  };
  const setRecMode = (m: string) => guard(async () => { if (sessionId) await api.mode(sessionId, m); })();

  const addAssertion = (assertion: Assertion, target?: ElementTarget, insertAt?: number, pageAlias = activeTab) =>
    addStep({ id: newStepId(), type: 'assert', assertion, target, timestamp: Date.now(), pageAlias, metadata: { url } } as Action, insertAt);
  /** Visual snapshot of the page (no target) or of a picked element. */
  const addSnapshot = (target?: ElementTarget, insertAt?: number, pageAlias = activeTab) =>
    addStep({ id: newStepId(), type: 'snapshot', target, timestamp: Date.now(), pageAlias, metadata: { url } } as Action, insertAt);
  const addStep = async (a: Action, insertAt?: number) => {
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
    // A single step replays inside the recording session, which is always Chromium and the site it is on.
    const env = live ? {} : { ...(runEnv.id !== undefined ? { environment: runEnv.id } : {}), ...(runEnv.confirmed ? { confirmProtected: true } : {}) };
    const { executionId } = await api.run(id, { ...allowedRunOptions(runOpts, on), ...env, ...extra, ...(live ? { browser: undefined } : {}) }, live);
    setCurrentExec(executionId);
    if (extra.onlyStep === undefined) setPanel('results');
  })();
  const exec = currentExec ? executions[currentExec] : undefined;
  // Every row of a test's data, one run after the other. Kept here so it goes on while you look at other pages.
  const rowRuns = useRowRuns(executions, (testId, dataRow) => api.run(testId, {
    ...allowedRunOptions(runOpts, on), seed: undefined, dataRow,
    ...(runEnv.id !== undefined ? { environment: runEnv.id } : {}), ...(runEnv.confirmed ? { confirmProtected: true } : {}),
  }).then((r) => r.executionId));
  const runRows = (t: Pick<TestCase, 'id' | 'name' | 'dataRows'>) => { rowRuns.start(t); go('data'); };
  // Step-by-step playback in the browser area when no browser is open: the last
  // run's screenshots (following along while it runs), else the recording's.
  const [shot, setShot] = useState<number | null>(null);
  const [playbackHidden, setPlaybackHidden] = useState(false);
  const runOfDraft = exec && exec.testId === draft.id ? exec : undefined;
  const playback = useMemo((): { source: 'run' | 'recording'; frames: PlaybackFrame[] } => {
    const title = (i: number, id?: string) => { const a = (id && draft.actions.find((x) => x.id === id)) || draft.actions[i]; return a ? a.name || describeAction(a) : `Step ${i + 1}`; };
    const run = (runOfDraft?.steps ?? []).filter((r) => r.screenshot).map((r) => ({ index: r.index, shot: r.screenshot!, title: title(r.index, r.actionId), status: r.status }));
    if (run.length) return { source: 'run', frames: run };
    return { source: 'recording', frames: draft.actions.flatMap((a, i) => (a.metadata.screenshot ? [{ index: i, shot: a.metadata.screenshot, title: title(i) }] : [])) };
  }, [runOfDraft, draft.actions]);
  // A new run, or another test: follow the newest step again and show the playback.
  useEffect(() => { setShot(null); setPlaybackHidden(false); }, [runOfDraft?.id, draft.id]);

  // ----- AI -----
  const decideHeal = (p: HealProposal, accept: boolean) => guard(async () => {
    if (!exec) return;
    const r = await api.decideHeal(exec.id, p.id, accept);
    setExecutions((e) => withReply(e, r.execution));
    if (accept && !sessionId) setDraft({ ...r.test });
    await refreshTests();
  })();
  const explainA11y = async (ruleId: string) => {
    if (!exec) return;
    try {
      const v = await api.explainA11y(exec.id, ruleId);
      setExecutions((e) => {
        const cur = e[exec.id];
        if (!cur?.accessibility) return e;
        return { ...e, [exec.id]: { ...cur, accessibility: { ...cur.accessibility, violations: cur.accessibility.violations.map((x) => (x.id === v.id ? v : x)) } } };
      });
    } catch (err) { setError((err as Error).message); }
  };
  const acceptAllHeals = guard(async () => {
    if (!exec) return;
    const r = await api.acceptAllHeals(exec.id);
    setExecutions((e) => withReply(e, r.execution));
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
    if (ex[0]) { setExecutions((e) => withReply(e, ex[0])); setCurrentExec(ex[0].id); }
    const firstNav = t.actions.find((a) => a.type === 'navigate') as Extract<Action, { type: 'navigate' }> | undefined;
    if (firstNav) setUrl(firstNav.url);
  })();

  const importJson = (file: File) => guard(async () => {
    const t = await api.createTest({ ...JSON.parse(await file.text()), workspaceId: current?.id });
    await refreshTests(); setDraft(t);
  })();

  const switchWorkspace = (id: string) => guard(async () => {
    if (sessionId) throw new Error('Stop the current recording first');
    setWorkspaceId(id); setDraft(EMPTY); setCurrentExec(null); setProposal(null); setRunEnv({ confirmed: false });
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
  const tabOn = (p: typeof panel) => (p === 'ai' ? on('aiEdit') : p === 'doctor' ? on('doctor') : true);
  // A tab whose feature was just switched off falls back to the steps.
  const shownPanel = tabOn(panel) ? panel : 'steps';
  const registerFrameSink = useCallback((fn: (data: string) => void) => { frameSink.current = fn; }, []);
  const isNative = draft.platform === 'android' || draft.platform === 'ios';
  const isFlow = tests.some((t) => t.id === draft.id && t.kind === 'flow');
  const exportAsCode = (id: string) => { setExportPick([id]); go('export'); };
  const openTest = (id: string) => { go('studio'); loadTest(id); };
  const newTest = () => {
    if (sessionId) { go('studio'); setError('Stop the current recording first'); return; }
    setDraft(EMPTY); setCurrentExec(null); setProposal(null); go('studio');
    setTimeout(() => document.querySelector<HTMLInputElement>('[data-testid="url"]')?.select(), 50);
  };
  // Re-checked whenever Get started is opened, so finished steps are ticked off.
  const [startVisits, setStartVisits] = useState(0);
  useEffect(() => { if (page === 'start') setStartVisits((v) => v + 1); }, [page]);
  const progress = useSetupProgress(me, current, tests, `${runsVersion}:${startVisits}`);
  const steps = setupSteps(progress, me, current, go, setDialog, aiStatus.enabled, on);
  const required = steps.filter((s) => !s.optional);
  const setupLeft = required.filter((s) => !s.done).length;

  const tourStops = stopsFor(on, canEdit);

  return (
    <FeatureProvider value={on}>
    <McpToolsProvider tools={mcpTools}>
    <div className="flex h-full overflow-hidden text-slate-800">
      <Sidebar page={page} go={go} recording={recording} phoneSlot={phoneSlot}
        workspaceSlot={<WorkspaceSwitcher workspaces={me.workspaces} current={current} onChange={switchWorkspace} onCreate={createWorkspace} />}
        items={{
          start: { hidden: !!current && !on('start'), badge: setupLeft ? `${required.length - setupLeft}/${required.length}` : undefined },
          tests: { badge: current ? String(tests.length) : undefined, hidden: !current },
          runs: { hidden: !current }, features: { hidden: !current },
          ...Object.fromEntries(Object.entries(PAGE_FEATURE).filter(([p]) => p !== 'start').map(([p, id]) => [p, { hidden: !current || !on(id) }])),
        }}
        extra={[
          ...(current && canEdit && on('alerts') ? [{ onClick: () => setDialog('alerts'), testid: 'alerts-btn', label: 'Alerts', icon: 'alerts' as const, hint: 'Send failures, flaky tests and AI fixes to Slack, Teams or Jira' }] : []),
          ...(me.mode !== 'none' && current ? [{ onClick: () => setDialog('team'), testid: 'members-btn', label: 'Members', icon: 'members' as const, hint: 'Workspace members' }] : []),
        ]} />

      <div className="flex-1 min-w-0 flex flex-col">
        {/* slim top bar: where you are, errors, the account menu */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-slate-200 px-4">
          <div ref={setPhoneSlot} className="contents" />
          <span className="truncate text-xs text-slate-500" data-testid="breadcrumb"><span className="max-sm:hidden">{current?.name}<span className="mx-1.5 text-slate-300">/</span></span><span className="text-slate-800 font-medium">{PAGE_INFO[page].label}</span></span>
          <div className="flex-1" />
          <ThemeMenu />
          <UserMenu me={me} onOpen={setDialog} onSimple={!current || on('simple') ? () => { if (recording) setError('Stop the current recording first'); else setView('simple'); } : undefined} onSignOut={() => void teamApi.logout().then(refreshMe)} />
        </header>
        {/* A bar of its own, so a long message can be read in full on any window. */}
        {error && <div role="alert" className="flex max-h-32 shrink-0 items-start gap-2 overflow-auto border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800 [overflow-wrap:anywhere]"><Icon name="warn" className="mt-0.5 shrink-0" /><span className="min-w-0 flex-1">{error}</span><button title="Hide this message" aria-label="Dismiss error" className="shrink-0 rounded p-0.5 hover:bg-red-100" onClick={() => setError(null)}><Icon name="close" size={16} /></button></div>}
        {!current && <div className="px-4 py-2 text-sm bg-amber-50 border-b border-amber-200" data-testid="no-workspace">You are not in any workspace yet. Create one from the workspace menu, or ask an owner to add you.</div>}
        {current && !canEdit && <div className="px-4 py-1.5 text-xs bg-slate-100 border-b border-slate-200" data-testid="view-only">View only: you are a viewer in {current.name}. You can read tests and runs, and comment.</div>}

        {page === 'features' && current && <FeaturesPage workspace={current} view={featureView} onChanged={setFeatureView} />}
        {current && featuresLoaded && !pageOn && <FeatureOff id={pageFeature!} view={featureView} workspace={current} onChanged={setFeatureView} onFeatures={() => go('features')} />}
        {page === 'start' && (pageOn || !current) && <GetStartedPage steps={steps} ai={aiStatus.enabled} go={go} onTour={current && on('tour') ? () => tour.start(tourStops, 'start') : undefined} />}
        {page === 'tour' && current && pageOn && <TourPage stops={tourStops} tour={tour} onFeatures={() => go('features')} />}
        {page === 'tests' && current && (
          <TestsPage workspace={current} tests={tests} canEdit={canEdit} refreshKey={runsVersion} onOpen={openTest} onNew={newTest}
            onExport={exportAsCode}
            onImport={(f) => { importJson(f); go('studio'); }} onError={setError}
            onClone={async (id) => { await api.cloneTest(id); await refreshTests(); }}
            onDelete={async (id) => { if (draft.id === id) { if (sessionId) throw new Error('Stop the current recording first'); setDraft(EMPTY); } await api.deleteTest(id); await refreshTests(); }} />
        )}
        {page === 'planner' && current && pageOn && <PlannerPage workspace={current} canEdit={canEdit} onError={setError} onTestsChanged={() => void refreshTests()}
          onOpenTest={(id) => { void refreshTests().then(() => openTest(id)); }} />}
        {page === 'bugs' && current && pageOn && <BugsPage workspace={current} refreshKey={runsVersion} initialRun={bugRun} onOpenTest={(rid) => { const id = rid.replace(/#\d+$/, ''); return tests.some((t) => t.id === id) ? openTest(id) : setError('That test is not in this workspace (it may have run in CI from a file)'); }} />}
        {page === 'runs' && current && <RunsPage workspace={current} refreshKey={runsVersion} onOpenTest={(rid) => { const id = rid.replace(/#\d+$/, ''); return tests.some((t) => t.id === id) ? openTest(id) : setError('That test is not in this workspace (it may have been deleted, or it ran in CI from a file)'); }} />}
        {page === 'ci' && current && pageOn && <CiPage me={me} workspace={current} onTokens={() => setDialog('tokens')} onExportAll={() => go('tests')} />}
        {page === 'scripts' && current && pageOn && <ScriptsPage workspace={current} refreshKey={runsVersion} onAlerts={() => setDialog('alerts')} />}
        {page === 'agents' && current && pageOn && <AgentsPage workspace={current} />}
        {page === 'readiness' && current && pageOn && <ReadinessPage workspace={current} />}
        {page === 'monitors' && current && pageOn && <MonitorsPage workspace={current} tests={tests} refreshKey={runsVersion} onAlerts={() => setDialog('alerts')} />}
        {page === 'grid' && current && pageOn && <GridPage me={me} workspace={current} canEdit={canEdit} onTokens={() => setDialog('tokens')} />}
        {page === 'environments' && current && pageOn && <EnvironmentsPage workspace={current} tests={tests} />}
        {page === 'ai' && current && pageOn && <AiModelPage workspace={current} onChanged={() => setAiVersion((v) => v + 1)} />}
        {page === 'mcp' && current && pageOn && <McpServersPage workspace={current} onChanged={() => setMcpVersion((v) => v + 1)} />}
        {page === 'data' && current && pageOn && (
          <DataPage key={current.id} workspace={current} tests={tests} refreshKey={dataVersion} rowRuns={rowRuns} recordingTestId={sessionId ? draft.id : undefined} openTestId={draft.id}
            onRunRows={runRows} onOpenTest={openTest}
            onOpenRun={(testId, e) => { if (sessionId) { setError('Stop the current recording first'); return; } go('studio'); guard(async () => { setDraft(await api.test(testId)); setProposal(null); setExecutions((all) => withReply(all, e)); setCurrentExec(e.id); setPanel('results'); })(); }}
            onTestSaved={(t) => { void refreshTests(); if (t.id === draft.id && !sessionId) setDraft({ ...draft, actions: t.actions, dataRows: t.dataRows, dataSetId: t.dataSetId, updatedAt: t.updatedAt }); }} />
        )}
        {page === 'flows' && current && pageOn && (
          <FlowsPage workspace={current} tests={tests} draft={draft} refreshKey={tests.length} onChanged={() => void refreshTests().then(() => { if (draft.id && !sessionId) void api.test(draft.id).then(setDraft).catch(() => {}); })}
            onOpenTest={openTest}
            onUse={(f, params) => { go('studio'); updateActions([...draft.actions, { id: newStepId(), type: 'useFlow', flowId: f.id, flowName: f.name, ...(Object.keys(params).length ? { params } : {}), timestamp: Date.now(), pageAlias: 'page', metadata: { url } } as Action]); }} />
        )}
        {page === 'export' && current && pageOn && <ExportPage key={current.id} workspace={current} tests={tests} picked={exportPick} />}
        {page === 'network' && current && pageOn && (
          <NetworkPage workspace={current} tests={tests} currentTestId={draft.id}
            onSaved={(t) => { void refreshTests(); if (t.id === draft.id && !sessionId) setDraft({ ...draft, network: t.network, updatedAt: t.updatedAt }); }}
            onOpenTest={openTest} />
        )}
        {page === 'defects' && current && pageOn && <DefectStylePage workspace={current} onGoBugs={() => go('bugs')} />}
        {page === 'exceptions' && current && pageOn && (
          <ExceptionsPage workspace={current} tests={tests} currentTestId={draft.id}
            onSaved={(t) => { void refreshTests(); if (t.id === draft.id && !sessionId) setDraft({ ...draft, exceptions: t.exceptions, actions: t.actions, updatedAt: t.updatedAt }); }}
            onOpenTest={openTest} />
        )}
        {page === 'logs' && current && pageOn && <LogsPage workspace={current} refreshKey={runsVersion} />}
        {page === 'dashboard' && current && pageOn && (
          <Dashboard workspace={current} refreshKey={runsVersion} onClose={() => go('studio')}
            onOpenTest={(rid) => { const id = rid.replace(/#\d+$/, ''); if (tests.some((t) => t.id === id)) openTest(id); else setError('That test is not in this workspace (it may have been deleted, or it ran in CI from a file)'); }} />
        )}

      {/* The recorder stays mounted on other pages, so a recording or a run keeps going while you look around. */}
      <div className={page === 'studio' || !current ? '@container flex-1 min-h-0 flex flex-col overflow-y-auto' : 'hidden'} data-testid="studio-page">
        {/* test toolbar: which test, its name, and what you can do with it */}
        <div className="flex flex-wrap items-center gap-2 px-3 pt-3">
          <select title="Open one of your tests, or start a new one" data-testid="test-select" className="inp max-w-56 flex-1 basis-36" value={draft.id ?? ''} onChange={(e) => loadTest(e.target.value)} aria-label="Open a test">
            <option value="">{canEdit ? '+ New test' : '(choose a test)'}</option>
            {tests.filter((t) => t.kind !== 'flow').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            {tests.some((t) => t.kind === 'flow') && <optgroup label="Shared steps">{tests.filter((t) => t.kind === 'flow').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>}
          </select>
          <input title="What this test is called everywhere in the studio" data-testid="test-name" className="inp max-w-72 flex-1 basis-40 font-medium" value={draft.name} readOnly={!canEdit} onChange={(e) => setDraft({ ...draft, name: e.target.value })} aria-label="Test name" />
          <Btn disabled={!canEdit} onClick={guard(async () => { await saveDraft(); })} title="Save the test">Save</Btn>
          <Btn data-testid="share" disabled={!draft.id || recording || !canEdit} onClick={() => setDialog('share')} title="Copy or move this test to another workspace">Share</Btn>
          <MenuButton label="More" title="Copy, export, import or delete" icon="more" testid="test-more">{(close) => <>
            <MenuItem title="Make a copy of this test" disabled={!draft.id || !canEdit} onClick={() => { close(); guard(async () => { const c = await api.cloneTest(draft.id!); await refreshTests(); setDraft(c); })(); }}>Clone</MenuItem>
            <MenuItem title="Save the test as a file for CI or another studio" disabled={!draft.id} onClick={() => { close(); window.open(`/api/tests/${draft.id}/export?format=json`); }}>Export JSON</MenuItem>
            {on('export') && !isFlow && draft.platform !== 'windows' && <MenuItem title="Java, TypeScript or Python that runs without healwright" testid="test-export-project" disabled={!draft.id} onClick={() => { close(); exportAsCode(draft.id!); }}>Export as a code project…</MenuItem>}
            {canEdit && <label role="menuitem" title="Load a test from a file" className="block w-full text-left px-3 py-1.5 text-sm hover:bg-slate-100 cursor-pointer">Import JSON…<input type="file" accept=".json" className="hidden" onChange={(e) => { close(); if (e.target.files?.[0]) importJson(e.target.files[0]); }} /></label>}
            <MenuItem testid="test-delete" danger disabled={!draft.id || recording || !canEdit} onClick={() => { close(); setConfirmDelete(true); }}>Delete test…</MenuItem>
          </>}</MenuButton>
          <div className="hidden flex-1 @4xl:block" />
          <span className="hidden text-xs text-slate-500 @5xl:inline">{draft.id ? `${draft.actions.length} steps` : 'Not saved yet'}</span>
          {current && on('environments') && <EnvRunPicker workspaceId={current.id} refreshKey={envVersion + (page === 'studio' ? 1 : 0)} value={runEnv.id} confirmed={runEnv.confirmed} onChange={(id, confirmed) => setRunEnv({ id, confirmed })} />}
          <Btn data-testid="run" variant="primary" disabled={!canEdit || !draft.actions.length || exec?.status === 'running'} onClick={() => run()} title="Save and replay the whole test"><Icon name="play" /> Run test</Btn>
        </div>
      {/* side by side when there is room for both, one above the other when there is not */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-3 @max-4xl:flex-none @4xl:flex-row">
        {/* browser preview */}
        <section className="card flex min-h-0 min-w-0 flex-[3] flex-col gap-2 p-2 @max-4xl:h-[26rem] @max-4xl:flex-none">
          <div className="flex flex-wrap items-center gap-1.5">
            <Btn disabled={!recording} onClick={() => sessionId && api.history(sessionId, 'goBack')} title="Back" aria-label="Back" className="btn-icon"><Icon name="back" /></Btn>
            <Btn disabled={!recording} onClick={() => sessionId && api.history(sessionId, 'goForward')} title="Forward" aria-label="Forward" className="btn-icon"><Icon name="forward" /></Btn>
            <Btn disabled={!recording} onClick={() => sessionId && api.history(sessionId, 'reload')} title="Reload" aria-label="Reload" className="btn-icon"><Icon name="reload" /></Btn>
            <form className="flex min-w-0 flex-1 basis-44" onSubmit={(e) => { e.preventDefault(); if (sessionId) void api.navigate(sessionId, isNative ? deepLink : url).catch((er) => setError(er.message)); else startRecording(); }}>
              {isNative
                ? <input title="The screen of the app to open first" data-testid="url" className="inp font-mono" value={deepLink} placeholder="Optional deep link, e.g. myapp://cart (press Enter to open)" onChange={(e) => setDeepLink(e.target.value)} aria-label="Deep link" />
                : <input title="The page to record. Press Enter to open it" data-testid="url" className="inp font-mono" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="URL" />}
            </form>
            {!recording && <TargetPicker value={targetOf(draft)} devices={devices} disabled={!canEdit} onChange={changeTarget} onAppSettings={() => setDialog('app')} />}
            {!recording && !draft.device && draft.platform !== 'android' && draft.platform !== 'ios' && (
              <label className={`flex items-center gap-1 text-xs whitespace-nowrap px-1 ${liveAvailable ? '' : 'text-slate-500'}`}
                title={liveAvailable ? 'Record in a real browser window on this computer. Use it like a normal browser: address bar, tabs and back/forward are recorded too.' : 'Needs a display: run the studio on your desktop, or with xvfb-run on a server.'}>
                <input data-testid="live-toggle" type="checkbox" disabled={!liveAvailable} checked={liveWanted && liveAvailable} onChange={(e) => setLiveWanted(e.target.checked)} /> Live window
              </label>
            )}
            {!recording && <Btn data-testid="record" variant="danger" disabled={!canEdit || draft.platform === 'windows'} title={draft.platform === 'windows' ? 'Windows apps are recorded on Windows with: healwright desktop record --app <exe>' : 'Open the page and turn what you do into steps'} onClick={startRecording}><Icon name="record" /> Record</Btn>}
            {!recording && canEdit && on('windows') && !draft.id && draft.platform !== 'windows' && !draft.actions.length && <Btn data-testid="new-windows-test" onClick={() => setDraft({ ...EMPTY, name: 'Untitled Windows test', platform: 'windows', app: { capabilities: { app: '' } } })} title="Test a Windows desktop app through WinAppDriver or Appium"><Icon name="windows" /> Windows app</Btn>}
            {recording && mode === 'record' && <Btn title="Stop adding steps for a moment. The browser stays open" onClick={() => setRecMode('paused')}><Icon name="pause" /> Pause</Btn>}
            {recording && mode === 'paused' && <Btn title="Carry on adding steps" onClick={() => setRecMode('record')}><Icon name="record" /> Resume</Btn>}
            {recording && on('visual') && <Btn data-testid="snapshot-page" title="Compare the page with an approved screenshot when the test runs" onClick={() => guard(() => addSnapshot())()}><Icon name="camera" /> Snapshot</Btn>}
            {recording && <Btn title={mode === 'assert' ? 'Go back to recording without adding a check' : 'Click something on the page to check that it is there and says the right thing'} data-testid="assert-mode" onClick={() => setRecMode(mode === 'assert' ? 'record' : 'assert')}>{mode === 'assert' ? 'Cancel pick' : <><Icon name="target" /> Add assertion</>}</Btn>}
            {recording && <Btn title="Finish recording and save the test" data-testid="stop" variant="primary" onClick={stopRecording}><Icon name="stop" /> Stop</Btn>}
          </div>
          {tabs.length > 1 && (
            <div className="flex flex-wrap gap-1">
              {tabs.map((t) => (
                <button title={`Show the browser tab ${t.url}`} key={t.alias} onClick={() => sessionId && api.tab(sessionId, t.alias)} className={`text-xs px-2 py-1 rounded-t border ${t.alias === activeTab ? 'bg-indigo-50 border-indigo-300' : 'bg-white border-slate-200'}`}>{t.alias}: {t.url.slice(-30)}</button>
              ))}
            </div>
          )}
          {draft.platform === 'windows' && !recording ? (
            <DesktopAppCard draft={draft} canEdit={canEdit} onChange={(app) => setDraft({ ...draft, app })} />
          ) : !sessionId && !playbackHidden && playback.frames.length > 0 ? (
            <StepPlayback frames={playback.frames} source={playback.source} live={playback.source === 'run' && runOfDraft?.status === 'running'}
              selected={shot} onSelect={setShot} onClose={() => setPlaybackHidden(true)} />
          ) : <BrowserView sessionId={sessionId} viewport={viewport} send={ws.send} mode={mode} live={sessionLive} windowClosed={windowClosed} touch={sessionTouch} registerFrameSink={registerFrameSink} />}
          <div className="flex shrink-0 gap-3 px-1 text-2xs text-slate-500">
            <span>Status: <b data-testid="rec-status">{recording ? (mode === 'record' ? 'Recording' : mode === 'paused' ? 'Paused' : mode === 'assert' ? 'Picking element' : mode) : 'Idle'}</b>{recording && sessionLive ? ' in live window' : ''}</span>
            {log.length > 0 && <span className="truncate">{log[log.length - 1]}</span>}
          </div>
        </section>

        {/* side panel */}
        <section className="card flex min-h-0 min-w-0 flex-[2] flex-col overflow-hidden @max-4xl:h-[32rem] @max-4xl:flex-none @4xl:min-w-[400px]">
          <div className="tabs shrink-0 px-1 [--tabs-bg:var(--color-white)]" role="tablist" aria-label="Test details">
            {(['steps', 'results', 'code', 'ai', 'doctor', 'comments', 'activity'] as const).filter(tabOn).map((p) => (
              <button key={p} data-testid={`tab-${p}`} onClick={() => setPanel(p)} title={TAB_HINT[p]} aria-label={p === 'comments' ? 'Comments' : undefined}
                role="tab" aria-selected={shownPanel === p} className="tab !px-2 capitalize">
                {p === 'ai' ? <><Icon name="sparkle" /> AI</> : p === 'comments' ? <Icon name="comment" size={15} /> : p === 'activity' ? 'Activity' : p === 'doctor' ? <span className={`contents ${doctor.score >= 85 ? '' : doctor.score >= 60 ? 'text-amber-600' : 'text-red-600'}`}><span className="inline-flex items-center gap-1"><Icon name="doctor" size={15} /> {draft.actions.length ? doctor.score : ''}</span></span> : p}{p === 'steps' ? ` (${draft.actions.length})` : ''}{p === 'comments' && openComments_ ? ` ${openComments_}` : ''}
                {p === 'results' && exec?.testId === draft.id && exec?.status && exec.status !== 'running' && <span aria-hidden className={`inline-block size-1.5 rounded-full ${exec.status === 'passed' ? 'bg-emerald-500' : 'bg-red-500'}`} />}
              </button>
            ))}
          </div>
          <div className="@container flex-1 min-h-0 overflow-auto">
            {shownPanel === 'steps' && (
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
                  onShowShot={(i) => { setShot(i); setPlaybackHidden(false); }}
                  shownShot={!sessionId && !playbackHidden && playback.frames.length ? (shot ?? playback.frames[playback.frames.length - 1].index) : null}
                  onAssertOn={(i) => { const a = draft.actions[i]; setPick({ target: a.target!, snapshot: {}, pageAlias: a.pageAlias, url: a.metadata.url, insertAt: i + 1 }); }}
                />
                {draft.actions.length === 0 && <EmptySteps canEdit={canEdit} recording={recording} />}
                {canEdit && <div className="p-3 border-t border-slate-100 flex flex-wrap gap-2 items-center">
                  <MenuButton label="Add step" title="Add a check, an API call or a wait by hand" testid="add-step">{(close) => <>
                    {!isNative && <MenuItem onClick={() => { close(); setPageAssert(true); }}>Check the URL or page title</MenuItem>}
                    {!isNative && on('api') && <MenuItem testid="add-api" onClick={() => {
                      close();
                      const base = (() => { try { return new URL(draft.actions.at(-1)?.metadata.url || url).origin; } catch { return 'https://example.com'; } })();
                      updateActions([...draft.actions, { id: newStepId(), type: 'api', request: { method: 'GET', url: `${base}/api/` }, asserts: [{ kind: 'status', op: 'equals', expected: '200' }], timestamp: Date.now(), pageAlias: 'page', metadata: { url: draft.actions.at(-1)?.metadata.url ?? url } } as Action]);
                      setEditing(draft.actions.length);
                    }}>Call an HTTP API and check the response</MenuItem>}
                    {on('mcp') && <MenuItem testid="add-mcp" onClick={() => {
                      close();
                      updateActions([...draft.actions, newMcpStep(mcpTools, newStepId(), draft.actions.at(-1)?.metadata.url ?? url)]);
                      setEditing(draft.actions.length);
                    }}>Call a tool on a company MCP server{mcpTools.length ? '' : ' (none connected yet)'}</MenuItem>}
                    {!isNative && on('visual') && <MenuItem testid="add-snapshot" onClick={() => { close(); updateActions([...draft.actions, { id: newStepId(), type: 'snapshot', timestamp: Date.now(), pageAlias: activeTab, metadata: { url: draft.actions.at(-1)?.metadata.url ?? url } } as Action]); }}>Compare with an approved screenshot</MenuItem>}
                    {!isNative && <MenuItem onClick={() => { close(); updateActions([...draft.actions, { id: newStepId(), type: 'wait', wait: 'loadState', loadState: 'networkidle', timestamp: Date.now(), pageAlias: activeTab, metadata: { url } } as Action]); }}>Wait for the network to go quiet</MenuItem>}
                    {!isNative && <MenuItem onClick={() => { close(); updateActions([...draft.actions, { id: newStepId(), type: 'navigate', url, timestamp: Date.now(), pageAlias: 'page', metadata: { url } } as Action]); }}>Open the address in the URL bar</MenuItem>}
                    {isNative && <MenuItem onClick={() => { close(); updateActions([...draft.actions, { id: newStepId(), type: 'press', key: 'Back', timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } } as Action]); }}>Press the Back button</MenuItem>}
                    {(isNative || draft.device) && <MenuItem onClick={() => { close(); updateActions([...draft.actions, { id: newStepId(), type: 'swipe', direction: 'up', distance: 400, timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } } as Action]); }}>Swipe up</MenuItem>}
                    {isNative && <MenuItem onClick={() => { close(); updateActions([...draft.actions, { id: newStepId(), type: 'wait', wait: 'timeout', ms: 1000, timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } } as Action]); }}>Wait 1 second</MenuItem>}
                  </>}</MenuButton>
                  <span className="text-2xs text-slate-500">Point at a step, or tap it, to edit, replay, add a check after it or comment.</span>
                </div>}
                <VariablesEditor value={draft.variables} onChange={(variables) => { setDraft({ ...draft, variables }); if (draft.id) void api.updateTest(draft.id, { variables }); }} />
                {(on('data') || !!draft.dataRows?.length) && <DataRowsEditor value={draft.dataRows ?? []} readOnly={!canEdit} linked={!!draft.dataSetId && on('data')} onError={setError} onOpenPage={on('data') ? () => go('data') : undefined}
                  onRunAll={canEdit && !recording && !rowRuns.busy ? guard(async () => { const id = await saveDraft(); runRows(await api.test(id)); }) : undefined}
                  onChange={(dataRows) => { setDraft({ ...draft, dataRows }); if (draft.id) void api.updateTest(draft.id, { dataRows }); }} />}
                <RunOptions value={runOpts} onChange={setRunOpts} liveAvailable={liveAvailable} rows={draft.dataRows ?? []} browsers={browsers} channels={channels} devices={draft.platform === 'android' || draft.platform === 'ios' || draft.platform === 'windows' ? undefined : devices} />
              </>
            )}
            {shownPanel === 'doctor' && <DoctorPanel findings={doctor.findings} score={doctor.score} actions={draft.actions} canEdit={canEdit && !sessionId} busy={doctorBusy}
              onFocusStep={() => setPanel('steps')}
              onFix={(ids) => guard(async () => {
                setDoctorBusy(true);
                try {
                  const id = await saveDraft();
                  const r = await api.lintFix(id, ids);
                  setDraft({ ...r.test });
                  await refreshTests();
                  if (r.secrets?.length) setError(`Passwords moved to secrets ${r.secrets.join(', ')}. In CI, set them as environment variables.`);
                  else if (r.variables?.length) setError(`Removed tokens from URLs. Provide ${r.variables.map((v) => '${' + v + '}').join(', ')} as test variables per environment.`);
                } finally { setDoctorBusy(false); }
              })()} />}
            {panel === 'code' && <CodePanel result={code} fallbackName={`${draft.name.replace(/\W+/g, '-').toLowerCase()}.spec.ts`}
              formats={on('export') && (!draft.platform || draft.platform === 'web') ? formats : []} format={exportFormat}
              onProject={on('export') && draft.id && !isFlow && draft.platform !== 'windows' ? () => exportAsCode(draft.id!) : undefined}
              onFormat={(f) => { setCodeFormat(f); localStorage.setItem('hw.codeFormat', f); }} />}
            {panel === 'results' && <ResultsPanel execution={exec} actions={draft.actions} onStop={() => currentExec && api.stopRun(currentExec)} onHeal={decideHeal} onAcceptAll={acceptAllHeals} aiEnabled={aiStatus.enabled} onExplainA11y={canEdit ? explainA11y : undefined}
              onRerunSameData={canEdit && exec?.data ? () => run({ seed: exec.data!.seed, dataRow: exec.data!.row }) : undefined}
              onBugReport={exec?.status === 'failed' && on('bugs') ? () => { setBugRun(exec.id); go('bugs'); } : undefined}
              onApproveSnapshot={canEdit && exec ? (i) => guard(async () => { await api.approveSnapshot(exec.id, i); })() : undefined} />}
            {panel === 'comments' && <CommentsPanel testId={draft.id} actions={draft.actions} comments={comments} me={me} role={role} focusStep={commentStep} onFocusStep={setCommentStep} onError={setError} />}
            {panel === 'activity' && <ActivityPanel events={activity} scope={activityScope} onScope={setActivityScope} hasTest={!!draft.id} />}
            {shownPanel === 'ai' && <AiPanel enabled={aiStatus.enabled} model={aiStatus.model} busy={aiBusy} proposal={proposal} onAsk={askAi} onAccept={acceptAi} onReject={rejectAi} />}
          </div>
        </section>
      </div>
      </div>
      </div>

      {dialog === 'team' && current && <TeamModal workspace={current} me={me} onClose={() => setDialog(null)} onChanged={() => void refreshMe()} />}
      {dialog === 'alerts' && current && <IntegrationsModal workspace={current} onClose={() => setDialog(null)} />}
      {dialog === 'app' && (draft.platform === 'android' || draft.platform === 'ios') && (
        <AppSettingsModal platform={draft.platform} app={draft.app} servers={appiumServers} onClose={() => setDialog(null)} onSave={(app) => { changeTarget({ ...targetOf(draft), app }); setDialog(null); }} />
      )}
      {dialog === 'people' && <PeopleModal me={me} onClose={() => setDialog(null)} />}
      {dialog === 'tokens' && <TokensModal onClose={() => setDialog(null)} />}
      {dialog === 'share' && draft.id && current && <ShareModal testName={draft.name} workspaces={me.workspaces} currentId={current.id} onShare={shareTest} onClose={() => setDialog(null)} />}
      {editing !== null && draft.actions[editing] && (
        <StepEditor action={draft.actions[editing]} onClose={() => setEditing(null)} onSave={(a) => { updateActions(draft.actions.map((x, i) => (i === editing ? a : x))); setEditing(null); }} />
      )}
      {pick && <PickAssertion pick={pick} onClose={() => { setPick(null); if (sessionId) void api.mode(sessionId, 'record'); }} onAdd={(as) => { void addAssertion(as, pick.target, pick.insertAt, pick.pageAlias); setPick(null); }}
        onSnapshot={on('visual') ? () => { void addSnapshot(pick.target, pick.insertAt, pick.pageAlias); setPick(null); } : undefined} />}
      {confirmDelete && draft.id && (
        <Modal title={`Delete "${draft.name}"?`} onClose={() => setConfirmDelete(false)}>
          <p className="text-sm text-slate-600">The test and its comments are removed for everyone in this workspace. Run history stays on the dashboard.</p>
          <div className="flex justify-end gap-2"><Btn onClick={() => setConfirmDelete(false)}>Keep it</Btn>
            <Btn title="Remove the test for everyone in this workspace" variant="danger" data-testid="confirm-delete" onClick={() => { setConfirmDelete(false); guard(async () => { await api.deleteTest(draft.id!); setDraft(EMPTY); await refreshTests(); })(); }}>Delete test</Btn></div>
        </Modal>
      )}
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
      {welcome && plainVisit && current && featuresLoaded && on('tour') && !tour.asked && !recording && (
        <TourIntro full={tourStops} short={tourStops.filter((s) => s.short)} onClose={tour.answered} onStart={(stops) => tour.start(stops, on('start') ? 'start' : 'studio')} />
      )}
      <Tour tour={tour} show={(s) => { go(s.page as Page, true); if (s.panel) setPanel(s.panel); }} onFinish={(then) => { if (then) go(then, true); }} />
    </div>
    </McpToolsProvider>
    </FeatureProvider>
  );
}

const TAB_HINT: Record<string, string> = {
  steps: 'The recorded steps: edit, reorder, replay one step or add checks',
  results: 'The last run: each step with its screenshot, and fixes to review',
  code: 'The same test as code (Playwright, Selenium, WebdriverIO, Cypress…), to copy or download',
  ai: 'Change the test by describing what you want',
  doctor: 'Test health: flaky habits and risky steps, with one-click fixes',
  comments: 'Comments on this test and its steps',
  activity: 'Who changed what',
};

function EmptySteps({ canEdit, recording }: { canEdit: boolean; recording: boolean }) {
  if (!canEdit) return <p className="p-4 text-sm text-slate-500">Choose a test above to see its steps.</p>;
  return (
    <div className="p-4 text-sm text-slate-600 space-y-2" data-testid="steps-empty">
      {recording
        ? <p>Recording. Use the page on the left like a user would: each click and keystroke appears here as a step.</p>
        : <>
          <p className="font-medium text-slate-800">Record a test in three steps</p>
          <ol className="list-decimal pl-5 space-y-1 text-xs">
            <li>Type the address of the page you want to test in the URL bar.</li>
            <li>Press <b>Record</b> and use the page like a user would.</li>
            <li>Press <b>Add assertion</b> and click what should be on screen, then <b>Stop</b>. The test is saved.</li>
          </ol>
          <p className="text-xs text-slate-500">Or open an existing test from the list above, or from the Tests page.</p>
        </>}
    </div>
  );
}

function PickAssertion({ pick, onAdd, onClose, onSnapshot }: { pick: { target: ElementTarget; snapshot: any }; onAdd: (a: Assertion) => void; onClose: () => void; onSnapshot?: () => void }) {
  const s = pick.snapshot ?? {};
  const initial: Assertion = s.value !== undefined && s.value !== '' ? { kind: 'value', expected: s.value } : s.text ? { kind: 'containsText', expected: s.text.slice(0, 80) } : { kind: 'visible' };
  const [as, setAs] = useState<Assertion>(initial);
  return (
    <Modal title={`Add assertion on ${pick.target.role ?? pick.target.tagName.toLowerCase()} "${pick.target.accessibleName ?? pick.target.text ?? ''}"`} onClose={onClose}>
      <AssertionFields value={as} hasTarget onChange={setAs} />
      <div className="flex justify-end gap-2">
        {onSnapshot && <Btn data-testid="snapshot-element" title="Compare this element with an approved screenshot instead" onClick={onSnapshot}><Icon name="camera" /> Visual snapshot instead</Btn>}
        <div className="flex-1" />
        <Btn onClick={onClose}>Cancel</Btn><Btn title="Add this check to the test" data-testid="assert-add" variant="primary" onClick={() => onAdd(as)}>Add assertion</Btn>
      </div>
    </Modal>
  );
}

function PageAssertion({ url, onAdd, onClose }: { url: string; onAdd: (a: Assertion) => void; onClose: () => void }) {
  const [as, setAs] = useState<Assertion>({ kind: 'url', expected: url });
  return (
    <Modal title="Add page assertion" onClose={onClose}>
      <AssertionFields value={as} hasTarget={false} onChange={setAs} />
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Add this check to the test" variant="primary" onClick={() => onAdd(as)}>Add assertion</Btn></div>
    </Modal>
  );
}

function VariablesEditor({ value, onChange }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const on = useFeatures();
  const [text, setText] = useState(Object.entries(value).map(([k, v]) => `${k}=${v}`).join('\n'));
  useEffect(() => { setText(Object.entries(value).map(([k, v]) => `${k}=${v}`).join('\n')); }, [JSON.stringify(value)]);
  return (
    <details className="px-3 py-2 border-t border-slate-100">
      <summary title={"Values you can use in many steps, as ${name}"} className="text-xs text-slate-600 cursor-pointer">Test data variables ({Object.keys(value).length})</summary>
      <p className="text-2xs text-slate-500 my-1">One <code>name=value</code> per line. Use <code>{'${name}'}</code> inside typed values. Exported code reads <code>process.env.NAME</code> first.</p>
      {on('data') && <GeneratorHelp />}
      <textarea title="One name=value per line" className="inp font-mono text-xs h-20" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(Object.fromEntries(text.split('\n').map((l) => l.split('=')).filter((p) => p[0]?.trim()).map(([k, ...v]) => [k.trim(), v.join('=')])))} />
    </details>
  );
}

/** Fresh values on every run, so tests do not clash with data an earlier run created. */
function GeneratorHelp() {
  return (
    <details className="text-2xs text-slate-600 mb-1" data-testid="generator-help">
      <summary title="Values that are new on every run, such as an email address nobody has used" className="cursor-pointer">Generated data: <code>{'${fake.email}'}</code>, <code>{'${unique}'}</code>, <code>{'${date:+3d}'}</code>…</summary>
      <p className="text-slate-500 my-1">Type these into any value or expected text. Each run gets new values; the same expression gives the same value within a run, so a later check can match what was typed. Add <code>#name</code> for a second one: <code>{'${fake.email#manager}'}</code>.</p>
      <div className="table-scroll"><table className="w-full"><tbody>
        {GENERATORS.map((g) => <tr key={g.name}><td className="pr-2 font-mono whitespace-nowrap align-top">{g.example}</td><td className="text-slate-500">{g.description}</td></tr>)}
      </tbody></table></div>
    </details>
  );
}

/** The rows of the open test: a table from the Test data page, or a few lines pasted here. */
function DataRowsEditor({ value, onChange, readOnly, linked, onError, onOpenPage, onRunAll }: {
  value: Array<Record<string, string>>; onChange: (v: Array<Record<string, string>>) => void; readOnly: boolean;
  /** The rows come from a table on the Test data page and are changed there. */
  linked: boolean;
  onError: (e: string) => void; onOpenPage?: () => void; onRunAll?: () => void;
}) {
  const [text, setText] = useState(toCsv(value));
  useEffect(() => { setText(toCsv(value)); }, [JSON.stringify(value)]);
  const fixed = readOnly || linked;
  return (
    <details className="px-3 py-2 border-t border-slate-100" data-testid="data-rows">
      <summary title="Run this test once for each row of a table" className="text-xs text-slate-600 cursor-pointer">Data rows ({value.length ? `${value.length} run${value.length > 1 ? 's' : ''}` : 'off'})</summary>
      <p className="text-2xs text-slate-500 my-1">{linked ? 'These rows come from a table on the Test data page. Change them there.' : <>Run this test once per row. First line: column names; use them as <code>{'${column}'}</code>. For files, open the Test data page.</>}</p>
      <div className="my-1.5 flex flex-wrap gap-2">
        {onOpenPage && <Btn className="btn-sm" title="Upload CSV, Excel, XML, JSON or text files and connect them to steps" data-testid="open-data-page" onClick={onOpenPage}><Icon name="data" /> {linked ? 'Open Test data' : 'Use a file'}</Btn>}
        {onRunAll && value.length > 1 && <Btn className="btn-sm" title="Save the test and run it once for each row, one after the other" data-testid="run-all-rows" onClick={onRunAll}><Icon name="play" /> Run all {value.length} rows</Btn>}
      </div>
      <textarea title="One line per run, values separated by commas" data-testid="data-rows-csv" readOnly={fixed} className="inp font-mono text-xs h-24" placeholder={'role,email\nadmin,admin@example.com\nviewer,${fake.email}'} value={text} onChange={(e) => setText(e.target.value)}
        onBlur={() => { if (fixed) return; try { onChange(text.trim() ? parseCsv(text) : []); } catch (e) { onError((e as Error).message); } }} />
      {value.length > 0 && <div className="text-2xs text-slate-500">Columns: {columnsOf(value).map((c) => <code key={c} className="mr-1">{'${' + c + '}'}</code>)}</div>}
    </details>
  );
}

function targetOf(d: Draft): Target {
  return { platform: d.platform, app: d.app, device: d.device };
}

/** Run settings without those of features that are off (they may have been picked before, or in another workspace). */
function allowedRunOptions(o: ExecutionOptions, on: FeatureCheck): ExecutionOptions {
  const out = { ...o };
  if (!on('browsers')) { delete out.browser; delete out.channel; }
  if (!on('retries')) { delete out.testRetries; delete out.retryOn; delete out.retryDelayMs; }
  if (!on('phones')) delete out.device;
  if (!on('a11y')) delete out.accessibility;
  if (!on('heal')) delete out.aiHealing;
  return out;
}

function RunOptions({ value, onChange, liveAvailable, rows, browsers, channels, devices }: { value: ExecutionOptions; onChange: (v: ExecutionOptions) => void; liveAvailable: boolean; rows: Array<Record<string, string>>; browsers: BrowserInfo[]; channels: ChannelInfo[]; devices?: DeviceInfo[] }) {
  const on = useFeatures();
  const installedChannels = channels.filter((c) => c.installed);
  return (
    <details className="px-3 py-2 border-t border-slate-100" data-testid="run-settings">
      <summary title="Browser, retries, timeouts and screenshots for the next run" className="text-xs text-slate-600 cursor-pointer">Run settings</summary>
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-2 mt-2">
        {on('browsers') && <Field title="The browser the test replays in" label="Browser">
          <select data-testid="run-browser" className="inp" value={value.browser ?? 'chromium'} onChange={(e) => onChange({ ...value, browser: e.target.value === 'chromium' ? undefined : e.target.value as ExecutionOptions['browser'], ...(e.target.value === 'chromium' ? {} : { channel: undefined }) })}>
            {(browsers.length ? browsers : [{ name: 'chromium', label: 'Chromium', installed: true }]).map((b) => (
              <option key={b.name} value={b.name} disabled={!b.installed}>{b.label}{b.installed ? '' : ' (not installed)'}</option>
            ))}
          </select>
        </Field>}
        {on('browsers') && (value.browser ?? 'chromium') === 'chromium' && installedChannels.length > 0 && (
          <Field label="Chromium build">
            <select data-testid="run-channel" className="inp" value={value.channel ?? ''} onChange={(e) => onChange({ ...value, channel: (e.target.value || undefined) as ExecutionOptions['channel'] })}
              title="Replay in a browser installed on the studio's machine (Chrome, Edge, beta/dev/canary) instead of Playwright's bundled Chromium">
              <option value="">Playwright's Chromium</option>
              {installedChannels.map((c) => <option key={c.channel} value={c.channel}>{c.label}</option>)}
            </select>
          </Field>
        )}
        <Field title="How long a step may wait for its element before it fails" label="Step timeout (ms)"><input className="inp" type="number" value={value.stepTimeoutMs} onChange={(e) => onChange({ ...value, stepTimeoutMs: Number(e.target.value) })} /></Field>
        <Field title="How often a failed step is tried again before it counts as failed" label="Retries per step"><input className="inp" type="number" min={0} max={5} value={value.stepRetries} onChange={(e) => onChange({ ...value, stepRetries: Number(e.target.value) })} /></Field>
        {on('retries') && <Field label="Re-run failed test (times)"><input data-testid="test-retries" className="inp" type="number" min={0} max={5} value={value.testRetries ?? 0} title="Run the whole test again after a failure. A pass on a re-run is reported as flaky." onChange={(e) => onChange({ ...value, testRetries: Math.min(5, Math.max(0, Number(e.target.value) || 0)) })} /></Field>}
        {on('retries') && !!value.testRetries && <Field title="Only failures a second try can fix, or every failure" label="Re-run which failures"><select data-testid="retry-on" className="inp" value={value.retryOn ?? 'transient'} onChange={(e) => onChange({ ...value, retryOn: e.target.value as ExecutionOptions['retryOn'] })}><option value="transient">only ones a re-run can fix</option><option value="any">every failure</option></select></Field>}
        {on('retries') && !!value.testRetries && <Field title="Gives a slow or restarting server time to recover" label="Wait before re-run (s)"><input data-testid="retry-delay" className="inp" type="number" min={0} max={60} value={(value.retryDelayMs ?? 0) / 1000} onChange={(e) => onChange({ ...value, retryDelayMs: Math.min(60, Math.max(0, Number(e.target.value) || 0)) * 1000 })} /></Field>}
        <Field title="When to take a picture of the page during the run" label="Screenshots"><select className="inp" value={value.screenshots} onChange={(e) => onChange({ ...value, screenshots: e.target.value as ExecutionOptions['screenshots'] })}><option>every-step</option><option>on-failure</option><option>off</option></select></Field>
        <Field title="What to wait for after a page opens, before the next step" label="Sync after navigation"><select className="inp" value={value.settle ?? 'domcontentloaded'} onChange={(e) => onChange({ ...value, settle: e.target.value as ExecutionOptions['settle'] })}><option>none</option><option>domcontentloaded</option><option>load</option><option>networkidle</option></select></Field>
        {on('heal') && <Field title="What AI may do when a step cannot find its element" label="AI self-healing"><select data-testid="ai-healing" className="inp" value={value.aiHealing ?? 'suggest'} onChange={(e) => onChange({ ...value, aiHealing: e.target.value as ExecutionOptions['aiHealing'] })}><option value="suggest">suggest fixes for review</option><option value="auto">apply fixes automatically</option><option value="off">off</option></select></Field>}
        {rows.length > 0 && <Field title="Which row of the table this run uses" label="Data row"><select data-testid="run-data-row" className="inp" value={value.dataRow ?? 0} onChange={(e) => onChange({ ...value, dataRow: Number(e.target.value) })}>{rows.map((r, i) => <option key={i} value={i}>{rowLabel(r, i)}</option>)}</select></Field>}
        {devices && on('phones') && <RunDeviceField value={value.device} devices={devices} onChange={(device) => onChange({ ...value, device })} />}
        <Field title="Slows the run down so you can follow it" label="Pause between steps (ms)"><input data-testid="step-delay" className="inp" type="number" min={0} step={100} value={value.stepDelayMs ?? 0} onChange={(e) => onChange({ ...value, stepDelayMs: Math.max(0, Number(e.target.value)) })} /></Field>
        <label className={`flex items-center gap-1 text-xs ${liveAvailable ? '' : 'text-slate-500'}`} title={liveAvailable ? 'Watch the replay in a real browser window' : 'Needs a display'}>
          <input data-testid="run-live" type="checkbox" disabled={!liveAvailable} checked={value.headless === false && liveAvailable} onChange={(e) => onChange({ ...value, headless: e.target.checked ? false : undefined })} /> Run in a live browser window
        </label>
        <label title="Run the remaining steps even after one fails" className="flex items-center gap-1 text-xs"><input type="checkbox" checked={!!value.continueOnFailure} onChange={(e) => onChange({ ...value, continueOnFailure: e.target.checked })} /> Continue on failure</label>
        {on('a11y') && <A11ySettings value={value.accessibility} onChange={(a) => { const { accessibility: _old, ...rest } = value; onChange(a ? { ...rest, accessibility: a } : rest); }} />}
      </div>
    </details>
  );
}

/** Stands in for the browser preview on Windows desktop tests: which app runs, and how to record it. */
function DesktopAppCard({ draft, canEdit, onChange }: { draft: Draft; canEdit: boolean; onChange: (app: NonNullable<Draft['app']>) => void }) {
  const caps = draft.app?.capabilities ?? {};
  const set = (k: string, v: string) => {
    const next: Record<string, unknown> = { ...caps };
    if (v) next[k] = v; else delete next[k];
    onChange({ ...draft.app, capabilities: next });
  };
  const str = (k: string) => (typeof caps[k] === 'string' ? (caps[k] as string) : '');
  return (
    <div data-testid="desktop-app" className="flex-1 rounded-md border border-slate-200 bg-slate-50 p-4 text-sm space-y-3 overflow-auto">
      <div className="font-medium"><Icon name="windows" /> Windows desktop test</div>
      <p className="text-xs text-slate-600">Runs through a Windows driver (WinAppDriver, or Appium with the Windows or NovaWindows driver) that the studio reaches at its WINDOWS_DRIVER_URL. The studio only launches apps listed in WINDOWS_APPS.</p>
      <label title="The program to start on the Windows computer" className="block text-xs">App (exe path or UWP app id)
        <input data-testid="desktop-app-path" className="inp font-mono mt-1" readOnly={!canEdit} placeholder="C:\\Windows\\System32\\notepad.exe" value={str('app')} onChange={(e) => set('app', e.target.value)} />
      </label>
      <label title="What to add to the start command, if anything" className="block text-xs">Arguments
        <input className="inp font-mono mt-1" readOnly={!canEdit} value={str('appArguments')} onChange={(e) => set('appArguments', e.target.value)} />
      </label>
      <label title="Join a window that is already open, found by its title" className="block text-xs">Or attach to an open window whose title contains
        <input className="inp mt-1" readOnly={!canEdit} value={str('healwright:attachWindow')} onChange={(e) => set('healwright:attachWindow', e.target.value)} />
      </label>
      <div className="text-xs text-slate-600 space-y-1">
        <div>Record on a Windows machine, then import the JSON here:</div>
        <code className="block card px-2 py-1">npx healwright desktop record --app {str('app') || 'C:\\path\\to\\app.exe'} --out test.json</code>
        <div>Locators are UI Automation ones (AutomationId, control type + Name, Name, ClassName, XPath), and self-healing works the same as for web tests.</div>
      </div>
    </div>
  );
}
